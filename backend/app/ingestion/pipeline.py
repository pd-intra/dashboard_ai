"""Background ingestion runner: pending -> parsing -> ready | error (spec 01).

Each accepted upload gets one asyncio task. The CPU-bound parsing/OCR work
runs in a dedicated worker *process* (``ProcessPoolExecutor`` with the
``spawn`` context), never in worker threads: PaddlePaddle holds the GIL for
long stretches during CPU inference, which starves the uvicorn event loop
(observable as multi-second request stalls). A separate process keeps the
API responsive regardless of OCR load. Extraction is serialized (one
worker) to bound the memory footprint of the OCR models. LLM structuring
(M2) and indexing (M3) will hook in after the ``ready`` transition without
changing this flow.
"""

import asyncio
import logging
import multiprocessing
import tempfile
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from app.db import session_factory
from app.ingestion import ocr, parsers, storage
from app.models import Document
from app.schemas import DocumentStatus

logger = logging.getLogger(__name__)

# Strong references to in-flight tasks so they are not garbage collected.
_background_tasks: set[asyncio.Task[None]] = set()

# Lazily created process pool used for text extraction.
_extractor_pool: ProcessPoolExecutor | None = None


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


async def process_document(document_id: str) -> None:
    """Run the M1 ingestion pipeline for one document."""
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
        document.status = DocumentStatus.READY.value
        document.error = None
        await session.commit()
    logger.info("Document %s ready (%d chars extracted)", document_id, len(text))
