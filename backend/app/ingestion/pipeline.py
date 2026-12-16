"""Background ingestion runner: pending -> parsing -> extracting ->
ready | extracted_text_only | error (spec 01).

Each accepted upload gets one asyncio task. The CPU-bound parsing/OCR work
runs in a dedicated worker *process* (``ProcessPoolExecutor`` with the
``spawn`` context), never in worker threads: PaddlePaddle holds the GIL for
long stretches during CPU inference, which starves the uvicorn event loop
(observable as multi-second request stalls). A separate process keeps the
API responsive regardless of OCR load. Extraction is serialized (one
worker) to bound the memory footprint of the OCR models.

LLM structuring (spec 01 step 4) runs in-process as an async call,
serialized across documents by a ``Semaphore(1)``: simultaneous uploads
must not contend on a single local model (2026-12-15 incident: concurrent
structuring calls blew the per-call timeout). The per-call timeout clock
starts only once the call actually runs, so queueing never eats the budget.
Any failure is non-blocking: the document stays usable as text-only
(``extracted_text_only``) and the failure reason is persisted on the
document (``error``), replaced by the outcome of the next attempt.

Resume path: ``spawn_restructure`` / ``restructure_document`` re-run
structuring only for ``extracted_text_only`` documents (the stored text is
kept, no re-parse); without text it falls back to the full pipeline.

Indexing (M3, spec 03 §RAG) hooks in after both terminal transitions:
``ready`` and ``extracted_text_only`` are indexed for hybrid search once
the text is final. Indexing never changes the document status — embedding
failures degrade to keyword-only search (logged). The resume path only
indexes when the document has no chunks yet (the text is unchanged
between runs, so re-embedding on every retry would be wasted work).
"""

import asyncio
import logging
import multiprocessing
import tempfile
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from app.db import session_factory
from app.ingestion import indexing, ocr, parsers, storage
from app.ingestion.structuring import structure_text
from app.models import Document, Extraction
from app.schemas import DocumentStatus, ExtractionResult

logger = logging.getLogger(__name__)

# Strong references to in-flight tasks so they are not garbage collected.
_background_tasks: set[asyncio.Task[None]] = set()

# Lazily created process pool used for text extraction.
_extractor_pool: ProcessPoolExecutor | None = None

# Upper bound for one LLM structuring call (spec 01 step 4). 300 s: the
# previous 120 s budget had no margin on large real-world documents
# (2026-12-15 incident: the smallest of 7 simultaneous uploads took 107 s
# in isolation). Read as a module attribute at call time so tests can
# monkeypatch it.
STRUCTURE_TIMEOUT_SECONDS = 300.0

# Structuring serialization (spec 01 step 4): one LLM call at a time so
# simultaneous uploads do not contend on a single local model. Created
# lazily on first use and rebound when the running event loop changes:
# asyncio primitives bind to the loop that first awaits them, while tests
# run on fresh loops per test (pytest-asyncio / TestClient) — a single
# module-level instance would otherwise raise "bound to a different event
# loop". Setting the globals back to None resets the semaphore (tests).
_structure_semaphore: asyncio.Semaphore | None = None
_structure_semaphore_loop: asyncio.AbstractEventLoop | None = None


def _get_extractor_pool() -> ProcessPoolExecutor:
    """Return the shared extraction process pool, creating it on first use."""
    global _extractor_pool
    if _extractor_pool is None:
        context = multiprocessing.get_context("spawn")
        _extractor_pool = ProcessPoolExecutor(max_workers=1, mp_context=context)
    return _extractor_pool


def _get_structure_semaphore() -> asyncio.Semaphore:
    """Return the shared structuring semaphore, creating/rebinding it lazily."""
    global _structure_semaphore, _structure_semaphore_loop
    loop = asyncio.get_running_loop()
    if _structure_semaphore is None or _structure_semaphore_loop is not loop:
        _structure_semaphore = asyncio.Semaphore(1)
        _structure_semaphore_loop = loop
    return _structure_semaphore


async def shutdown_extractor_pool() -> None:
    """Shut down the extraction pool during application shutdown."""
    global _extractor_pool
    if _extractor_pool is not None:
        pool, _extractor_pool = _extractor_pool, None
        await asyncio.to_thread(pool.shutdown, wait=True, cancel_futures=True)


async def shutdown_background_tasks() -> None:
    """Cancel in-flight ingestion and re-index tasks during shutdown.

    Fire-and-forget tasks (upload pipeline, structuring retry, re-index
    endpoint) can still hold database sessions when the app shuts down.
    Left running, they would strand aiosqlite connections whose event
    loop is about to close. Cancel and await both task sets BEFORE the
    engine is disposed; a task blocked in the extraction process pool
    finishes its current job (the pool shutdown waits anyway).
    """
    tasks = set(_background_tasks)
    _background_tasks.clear()
    tasks |= indexing.take_reindex_tasks()
    for task in tasks:
        task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


def spawn_document_processing(document_id: str) -> None:
    """Start processing one document in the background (fire and forget)."""
    task = asyncio.create_task(process_document(document_id))
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)


def spawn_restructure(document_id: str) -> None:
    """Start structuring-only processing in the background (fire and forget)."""
    task = asyncio.create_task(restructure_document(document_id))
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
    failure reason is persisted on the document (``error``) so the user can
    see why structuring failed; it is replaced by the outcome of the next
    attempt (spec 01, 2026-12-15 incident decision — the previous
    log-only behavior left failures invisible).
    """
    async with session_factory() as session:
        document = await session.get(Document, document_id)
        if document is None:
            return
        document.status = DocumentStatus.EXTRACTED_TEXT_ONLY.value
        document.error = reason
        await session.commit()
    logger.warning(
        "Document %s finished as extracted_text_only: %s", document_id, reason
    )


async def _structure_with_guard(document_id: str, text: str) -> ExtractionResult | None:
    """Run one structuring call under the serialization semaphore.

    Returns the structured result, or ``None`` when the call timed out or
    failed — in that case the document is marked ``extracted_text_only``
    with the failure reason persisted. The timeout clock starts only after
    the semaphore is acquired: queueing behind other documents must not
    eat the per-call budget.
    """
    async with _get_structure_semaphore():
        try:
            return await asyncio.wait_for(
                structure_text(text), timeout=STRUCTURE_TIMEOUT_SECONDS
            )
        except TimeoutError:
            await _mark_text_only(
                document_id,
                f"LLM structuring timed out after {STRUCTURE_TIMEOUT_SECONDS:.0f}s",
            )
        except Exception as exc:
            await _mark_text_only(document_id, f"{type(exc).__name__}: {exc}")
    return None


async def _apply_structured_result(document_id: str, result: ExtractionResult) -> None:
    """Persist a successful structuring result (shared by both flows).

    Upserts the Extraction row with the frozen contract payload, moves the
    document to ``ready`` and clears any previous ``error``.
    """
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

    # Step 4: LLM structuring (spec 01), serialized across documents by
    # the semaphore in _structure_with_guard. Failures are non-blocking:
    # text-only fallback with the reason persisted.
    result = await _structure_with_guard(document_id, text)
    if result is None:
        # Terminal state extracted_text_only: the text is final, index it
        # for hybrid search (spec 03 §RAG). Full-run semantics: replace.
        await indexing.index_document(document_id)
        return

    await _apply_structured_result(document_id, result)
    await indexing.index_document(document_id)
    logger.info(
        "Document %s ready (%d chars extracted, structured)", document_id, len(text)
    )


async def restructure_document(document_id: str) -> None:
    """Re-run structuring only for a document that already has text.

    Resume path for ``extracted_text_only`` (spec 01 retry): the stored
    text is kept, no re-parse. The caller (retry service) has already set
    ``status = extracting`` and cleared ``error``. If the text is missing
    or empty the document cannot resume: it goes back to ``pending`` and
    the full pipeline is spawned instead.
    """
    async with session_factory() as session:
        document = await session.get(Document, document_id)
        if document is None:
            return
        text = document.text

    if not text:
        async with session_factory() as session:
            document = await session.get(Document, document_id)
            if document is None:
                return
            document.status = DocumentStatus.PENDING.value
            await session.commit()
        spawn_document_processing(document_id)
        return

    result = await _structure_with_guard(document_id, text)
    if result is None:
        # Still extracted_text_only: index only when not indexed yet (the
        # text is unchanged since the previous run).
        await indexing.index_document_if_not_indexed(document_id)
        return

    await _apply_structured_result(document_id, result)
    # Resume path: same rule — the text did not change, so re-embedding on
    # every retry would be wasted work.
    await indexing.index_document_if_not_indexed(document_id)
    logger.info(
        "Document %s ready (%d chars, re-structured without re-parse)",
        document_id,
        len(text),
    )
