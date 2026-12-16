"""Document endpoints: list, upload, detail, delete, retry (spec 01/03)."""

from typing import Annotated

from fastapi import APIRouter, File, HTTPException, UploadFile, status

from app import schemas
from app.ingestion import indexing
from app.services import documents as document_service

router = APIRouter(prefix="/documents", tags=["documents"])


@router.get("", response_model=schemas.DocumentListResponse)
async def list_documents() -> schemas.DocumentListResponse:
    """List all documents, newest first."""
    documents = await document_service.list_documents()
    return schemas.DocumentListResponse(
        documents=[document_service.to_document(document) for document in documents]
    )


@router.post(
    "",
    response_model=schemas.UploadResponse,
    status_code=status.HTTP_201_CREATED,
)
async def upload_documents(
    files: Annotated[list[UploadFile], File(...)],
) -> schemas.UploadResponse:
    """Upload one or more files (multi-file or folder drop).

    Each file is validated individually; accepted files get status
    ``pending`` and are processed in the background, rejected files come
    back with an explicit reason.
    """
    accepted, rejected = await document_service.create_uploads(files)
    return schemas.UploadResponse(
        documents=[document_service.to_document(document) for document in accepted],
        rejected=rejected,
    )


@router.post("/reindex", status_code=status.HTTP_202_ACCEPTED)
async def reindex_documents() -> None:
    """Re-chunk and re-embed every indexable document in the background.

    Returns 202 immediately; the run replaces the search index of each
    ``ready`` / ``extracted_text_only`` document. Per-document failures
    are logged and skipped, never abort the whole run (spec 03 §RAG).
    """
    indexing.spawn_reindex_all()


@router.get("/{document_id}", response_model=schemas.DocumentDetail)
async def get_document(document_id: str) -> schemas.DocumentDetail:
    """Full document detail including extracted text."""
    document = await document_service.get_document(document_id)
    if document is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="document not found"
        )
    return document_service.to_detail(document)


@router.delete("/{document_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_document(document_id: str) -> None:
    """Delete a document and purge all of its stored data."""
    await document_service.delete_document(document_id)


@router.post("/{document_id}/retry", response_model=schemas.Document)
async def retry_document(document_id: str) -> schemas.Document:
    """Re-run processing: full re-run from ``error``, structuring-only from
    ``extracted_text_only`` (spec 01)."""
    document = await document_service.retry_document(document_id)
    return document_service.to_document(document)
