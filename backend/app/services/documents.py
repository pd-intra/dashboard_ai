"""Document service: upload validation, listing, detail, delete and retry."""

import io
import logging
import uuid
import zipfile
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from fastapi import HTTPException, UploadFile
from sqlalchemy import select

from app import schemas
from app.config import settings
from app.db import session_factory
from app.ingestion import indexing, storage
from app.ingestion.pipeline import spawn_document_processing, spawn_restructure
from app.models import Document, Extraction

logger = logging.getLogger(__name__)

_CHUNK_SIZE = 1024 * 1024

# Accepted extensions mapped to the frozen contract's file types.
_EXTENSION_TO_FILE_TYPE = {
    ".pdf": "pdf",
    ".docx": "docx",
    ".png": "image",
    ".jpg": "image",
    ".jpeg": "image",
}

_ALLOWED_EXTENSIONS = ", ".join(sorted(_EXTENSION_TO_FILE_TYPE))


def _sniff_content(data: bytes, extension: str) -> bool:
    """Check that the file content matches its extension (magic bytes)."""
    if extension == ".pdf":
        return data.startswith(b"%PDF")
    if extension == ".png":
        return data.startswith(b"\x89PNG\r\n\x1a\n")
    if extension in (".jpg", ".jpeg"):
        return data.startswith(b"\xff\xd8\xff")
    if extension == ".docx":
        if not data.startswith(b"PK\x03\x04"):
            return False
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                return "word/document.xml" in archive.namelist()
        except zipfile.BadZipFile:
            return False
    return False


async def _read_limited(upload: UploadFile) -> tuple[bytes, str | None]:
    """Read an upload up to the configured size limit.

    Returns ``(data, None)`` on success or ``(b"", reason)`` when the file
    exceeds the limit (reading stops early, reason is an explicit message).
    """
    limit = settings.max_file_size_bytes
    buffer = bytearray()
    while True:
        chunk = await upload.read(_CHUNK_SIZE)
        if not chunk:
            break
        if len(buffer) + len(chunk) > limit:
            return b"", f"file exceeds the {settings.max_file_size_mb} MB size limit"
        buffer.extend(chunk)
    return bytes(buffer), None


async def create_uploads(
    uploads: Sequence[UploadFile],
) -> tuple[list[Document], list[schemas.RejectedFile]]:
    """Validate, store and queue each uploaded file.

    Returns the accepted documents (status ``pending``) and per-file
    rejections with explicit reasons. Processing starts in the background
    for every accepted file.
    """
    accepted: list[Document] = []
    rejected: list[schemas.RejectedFile] = []

    for upload in uploads:
        filename = upload.filename or "document"
        extension = Path(filename).suffix.lower()

        file_type = _EXTENSION_TO_FILE_TYPE.get(extension)
        if file_type is None:
            rejected.append(
                schemas.RejectedFile(
                    filename=filename,
                    reason=(
                        f"unsupported file type {extension or '(no extension)'}; "
                        f"allowed: {_ALLOWED_EXTENSIONS}"
                    ),
                )
            )
            continue

        data, size_reason = await _read_limited(upload)
        if size_reason is not None:
            rejected.append(schemas.RejectedFile(filename=filename, reason=size_reason))
            continue

        if not _sniff_content(data, extension):
            rejected.append(
                schemas.RejectedFile(
                    filename=filename,
                    reason=f"file content does not match its extension ({extension})",
                )
            )
            continue

        document = Document(
            id=str(uuid.uuid4()),
            filename=storage.sanitize_filename(filename),
            size_bytes=len(data),
            file_type=file_type,
            status=schemas.DocumentStatus.PENDING.value,
        )
        async with session_factory() as session:
            session.add(document)
            await session.commit()

        storage.save_upload(document.id, filename, data)
        spawn_document_processing(document.id)
        accepted.append(document)
        logger.info(
            "Accepted upload %s (%s, %d bytes)", document.id, filename, len(data)
        )

    return accepted, rejected


async def list_documents() -> list[Document]:
    """All documents, newest first."""
    async with session_factory() as session:
        result = await session.scalars(
            select(Document).order_by(Document.created_at.desc(), Document.id.desc())
        )
        return list(result)


async def get_document(document_id: str) -> Document | None:
    """One document by id, or ``None`` when unknown."""
    async with session_factory() as session:
        return await session.get(Document, document_id)


async def delete_document(document_id: str) -> None:
    """Delete a document: DB rows (Extraction cascades) + stored files."""
    async with session_factory() as session:
        document = await session.get(Document, document_id)
        if document is None:
            raise HTTPException(status_code=404, detail="document not found")
        # Purge the search rows in the same transaction: the FTS5 and
        # vec0 tables carry no foreign keys, so their rows would be
        # orphaned otherwise (spec 03 §RAG).
        await indexing.purge_document_chunks(session, document_id)
        await session.delete(document)
        await session.commit()
    storage.purge_upload(document_id)


async def retry_document(document_id: str) -> Document:
    """Re-run processing for a document (spec 01 retry).

    From ``error``: full re-run (parsing + structuring). From
    ``extracted_text_only``: structuring-only re-run — the stored text is
    kept, no re-parse. Any other status: 409.
    """
    async with session_factory() as session:
        document = await session.get(Document, document_id)
        if document is None:
            raise HTTPException(status_code=404, detail="document not found")
        if document.status == schemas.DocumentStatus.ERROR.value:
            document.status = schemas.DocumentStatus.PENDING.value
            document.error = None
            document.text = None
            await session.commit()
            restructure_only = False
        elif document.status == schemas.DocumentStatus.EXTRACTED_TEXT_ONLY.value:
            # Commit the new status before spawning the background task so
            # the API response reflects it (the task does not run before
            # the response is serialized). restructure_document expects
            # ``extracting`` and a cleared ``error``.
            document.status = schemas.DocumentStatus.EXTRACTING.value
            document.error = None
            await session.commit()
            restructure_only = True
        else:
            raise HTTPException(
                status_code=409,
                detail=(
                    "only documents in error or extracted_text_only state "
                    f"can be retried (current status: {document.status})"
                ),
            )
        retry = document

    if restructure_only:
        spawn_restructure(retry.id)
    else:
        spawn_document_processing(retry.id)
    return retry


def _extraction_payload(extraction: Extraction | None) -> dict[str, Any] | None:
    """Serialize an ORM extraction row to the frozen contract dict.

    All four keys are always present (arrays may be empty) once structuring
    has succeeded; ``None`` when the document has no extraction row.
    """
    if extraction is None:
        return None
    return {
        "entities": extraction.entities or [],
        "metrics": extraction.metrics or [],
        "tables": extraction.tables or [],
        "facts": extraction.facts or [],
    }


def to_document(document: Document) -> schemas.Document:
    """Convert an ORM document to the API list-item schema."""
    return schemas.Document.model_validate(document)


def to_detail(document: Document) -> schemas.DocumentDetail:
    """Convert an ORM document to the API detail schema.

    ``extraction`` is null until LLM structuring succeeds (spec 01 step 4);
    once written, it carries the frozen extraction payload.
    """
    return schemas.DocumentDetail(
        id=document.id,
        filename=document.filename,
        size_bytes=document.size_bytes,
        file_type=document.file_type,
        status=document.status,
        error=document.error,
        created_at=document.created_at,
        updated_at=document.updated_at,
        text=document.text,
        extraction=_extraction_payload(document.extraction),
    )
