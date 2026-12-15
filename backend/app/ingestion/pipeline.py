"""Background ingestion runner: pending -> parsing -> extracting ->
ready | extracted_text_only | error (spec 01).

Each accepted upload gets one asyncio task. The CPU-bound parsing/OCR work
runs in a dedicated worker *process* (``ProcessPoolExecutor`` with the
``spawn`` context), never in worker threads: PaddlePaddle holds the GIL for
long stretches during CPU inference, which starves the uvicorn event loop
(observable as multi-second request stalls). A separate process keeps the
API responsive regardless of OCR load. Extraction is serialized (one
worker) to bound the memory footprint of the OCR models. LLM structuring
(spec 01 step 4) then runs in-process as an async call; any failure there is
non-blocking and leaves the document usable as text-only
(``extracted_text_only``). Indexing (M3) hooks in after the ``ready``
transition without changing this flow.
"""

import asyncio
import logging
import multiprocessing
import tempfile
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from app.db import session_factory
from app.ingestion import ocr, parsers, storage
from app.ingestion.structuring import structure_text
from app.models import Document, Extraction
from app.schemas import DocumentStatus

logger = logging.getLogger(__name__)

# Strong references to in-flight tasks so they are not garbage collected.
_background_tasks: set[asyncio.Task[None]] = set()

# Lazily created process pool used for text extraction.
_extractor_pool: ProcessPoolExecutor | None = None

# Upper bound for one LLM structuring call (spec 01 step 4).
STRUCTURE_TIMEOUT_SECONDS = 120.0


def _get_extractor_pool() -> ProcessPoolExecutor:
    """Return the shared extraction process pool, creating it on first use."""
    global _extractor_pool
    if _extractor_pool is None:
        context = multiprocessing.get_context("spawn")
        _extractor_pool = ProcessPoolExecutor(max_workers=1, mp_context=context)
    return _extractor_pool


async def shutdown_extractor_pool() -> None:
    """Shut down the extraction pool during application shutdown."""
    global _extractor_pool
    if _extractor_pool is not None:
        pool, _extractor_pool = _extractor_pool, None
        await asyncio.to_thread(pool.shutdown, wait=True, cancel_futures=True)


def spawn_document_processing(document_id: str) -> None:
    """Start processing one document in the background (fire and forget)."""
    task = asyncio.create_task(process_document(document_id))
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)


def _extract_sync(path: Path, file_type: str) -> str:
    """Extract full text from a stored file (synchronous, CPU-bound)."""
    if file_type == "pdf":
        text = parsers.extract_pdf_text(path)
        if not text.strip():
            # Scanned PDF (no text layer): rasterize pages and OCR them.
            with tempfile.TemporaryDirectory() as tmp_dir:
                page_paths = parsers.rasterize_pdf_pages(path, Path(tmp_dir))
                page_texts = [ocr.ocr_image(page) for page in page_paths]
            text = "\n".join(part for part in page_texts if part.strip())
        return text
    if file_type == "docx":
        return parsers.extract_docx_text(path)
    if file_type == "image":
        return ocr.ocr_image(path)
    raise ValueError(f"unsupported file type: {file_type!r}")


async def _mark_text_only(document_id: str, reason: str) -> None:
    """Mark a document ``extracted_text_only`` after a structuring failure.

    Non-blocking by spec (01): the extracted text stays queryable. The
    failure reason is logged only — ``document.error`` is reserved for
    retryable processing errors (frozen retry semantics).
    """
    async with session_factory() as session:
        document = await session.get(Document, document_id)
        if document is None:
            return
        document.status = DocumentStatus.EXTRACTED_TEXT_ONLY.value
        await session.commit()
    logger.warning(
        "Document %s finished as extracted_text_only: %s", document_id, reason
    )


async def process_document(document_id: str) -> None:
    """Run the ingestion pipeline for one document (spec 01)."""
    async with session_factory() as session:
        document = await session.get(Document, document_id)
        if document is None or document.status != DocumentStatus.PENDING.value:
            return
        document.status = DocumentStatus.PARSING.value
        await session.commit()
        file_type = document.file_type
        path = storage.upload_path(document.id, document.filename)

    try:
        loop = asyncio.get_running_loop()
        text = await loop.run_in_executor(
            _get_extractor_pool(), _extract_sync, path, file_type
        )
    except Exception as exc:
        logger.exception("Ingestion failed for document %s", document_id)
        async with session_factory() as session:
            document = await session.get(Document, document_id)
            if document is not None:
                document.status = DocumentStatus.ERROR.value
                document.error = f"{type(exc).__name__}: {exc}"
                await session.commit()
        return

    async with session_factory() as session:
        document = await session.get(Document, document_id)
        if document is None:
            return
        document.text = text
        document.status = DocumentStatus.EXTRACTING.value
        await session.commit()

    # Step 4: LLM structuring (spec 01). In-process async call with a
    # bounded timeout; failures are non-blocking (text-only fallback).
    try:
        result = await asyncio.wait_for(
            structure_text(text), timeout=STRUCTURE_TIMEOUT_SECONDS
        )
    except TimeoutError:
        await _mark_text_only(
            document_id,
            f"LLM structuring timed out after {STRUCTURE_TIMEOUT_SECONDS:.0f}s",
        )
        return
    except Exception as exc:
        await _mark_text_only(document_id, f"{type(exc).__name__}: {exc}")
        return

    async with session_factory() as session:
        document = await session.get(Document, document_id)
        if document is None:
            return
        payload = {
            "entities": [entity.model_dump() for entity in result.entities],
            "metrics": [metric.model_dump() for metric in result.metrics],
            "tables": [table.model_dump() for table in result.tables],
            "facts": result.facts,
        }
        existing = document.extraction  # loaded via selectin
        if existing is None:
            document.extraction = Extraction(document_id=document_id, **payload)
        else:
            for column, value in payload.items():
                setattr(existing, column, value)
        document.status = DocumentStatus.READY.value
        document.error = None
        await session.commit()
    logger.info(
        "Document %s ready (%d chars extracted, structured)", document_id, len(text)
    )
