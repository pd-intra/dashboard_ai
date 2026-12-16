"""Chunking + hybrid search indexing for RAG (spec 03 §RAG, M3).

Every document that reaches ``ready`` or ``extracted_text_only`` is split
into ~800-token chunks (~100 tokens of overlap, sentence-boundary aware)
and stored three ways:

- ``chunks`` (ORM): the source of truth, cascade-deleted with the document;
- ``chunks_fts`` (FTS5): keyword search with BM25 ranking;
- ``chunks_vec`` (sqlite-vec): KNN semantic search over embedding vectors.

All three share the chunk surrogate key as their rowid, so keyword and
vector hits map back to their chunk row.

Design rules (spec 03):

- Embedding failures are never blocking: any provider error, a dimension
  mismatch or an unavailable sqlite-vec extension degrades the document to
  keyword-only search (logged), and never changes the document status.
  ``index_document`` never raises for the same reason — a broken index is
  a degradation, never an ingestion failure.
- A full re-run (retry, re-index) replaces the previous chunks.
- Whitespace splitting stands in for tokenization (no tokenizer
  dependency): the chunks are fed to an embedding model and to FTS5's own
  tokenizer, both of which handle whitespace-split text fine.

The module reads ``app.db.session_factory`` at call time (never bound at
import) so the test suite's isolation fixture applies.
"""

import asyncio
import json
import logging
import re

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from app import db
from app.llm.embeddings import build_embeddings
from app.llm.registry import llm_registry
from app.models import Chunk, Document
from app.schemas import DocumentStatus

logger = logging.getLogger(__name__)

# Chunking targets (spec 03 §RAG): ~800 tokens per chunk, ~100 tokens of
# overlap between consecutive chunks so context survives chunk boundaries.
CHUNK_TOKENS = 800
CHUNK_OVERLAP_TOKENS = 100

# nomic-embed-text emits 768-dimensional vectors. The vec0 table is fixed
# at this dimension; embeddings of any other length are rejected (logged)
# instead of corrupting the vector index.
EMBEDDING_DIMENSIONS = 768

# Search tables share the chunk surrogate key as their rowid. Public: the
# agent tools (app/agent/tools.py) query the same tables.
CHUNKS_FTS_TABLE = "chunks_fts"
CHUNKS_VEC_TABLE = "chunks_vec"

# Sentence splitter: break after sentence-final punctuation followed by
# whitespace (lookbehind keeps the punctuation on the left side).
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+")

# Statuses whose text is indexed for search (spec 03 §RAG): structured
# success and the text-only fallback both carry usable text.
_INDEXABLE_STATUSES = (
    DocumentStatus.READY.value,
    DocumentStatus.EXTRACTED_TEXT_ONLY.value,
)

# Strong references to in-flight re-index tasks (fire-and-forget pattern,
# same as app.ingestion.pipeline).
_reindex_tasks: set[asyncio.Task[None]] = set()

# Serialises the *write* phase of indexing across concurrent runs (upload
# pipeline, retry resume, re-index endpoint, startup backfill). The
# embedding round-trip runs OUTSIDE the lock; only the short purge+insert
# transaction is serialised, so two overlapping runs replace each other's
# rows instead of interleaving into duplicates. Created lazily and rebound
# when the running event loop changes — the same per-loop pattern as the
# structuring semaphore in app.ingestion.pipeline: asyncio primitives bind
# to the loop that first awaits them, while tests run on fresh loops per
# test.
_index_lock: asyncio.Lock | None = None
_index_lock_loop: asyncio.AbstractEventLoop | None = None


def _get_index_lock() -> asyncio.Lock:
    """Return the shared indexing lock, creating/rebinding it lazily."""
    global _index_lock, _index_lock_loop
    loop = asyncio.get_running_loop()
    if _index_lock is None or _index_lock_loop is not loop:
        _index_lock = asyncio.Lock()
        _index_lock_loop = loop
    return _index_lock


async def ensure_search_schema(conn: AsyncConnection) -> None:
    """Create the FTS5 and sqlite-vec search tables if they are absent.

    The ``chunks`` table itself is created by the ORM metadata (see
    ``app.models.Chunk``); this hook only adds the two virtual tables.
    Called from ``init_db`` right after ``Base.metadata.create_all``.

    A failed vec0 creation is non-fatal (sqlite-vec extension missing or
    incompatible build): the app then degrades to keyword-only search.
    """
    await conn.exec_driver_sql(
        f"CREATE VIRTUAL TABLE IF NOT EXISTS {CHUNKS_FTS_TABLE} USING fts5("
        "document_id UNINDEXED, ordinal UNINDEXED, text)"
    )
    # Cosine distance suits text embeddings; fall back to the module
    # default (L2) if this sqlite-vec build rejects the metric keyword.
    try:
        await conn.exec_driver_sql(
            f"CREATE VIRTUAL TABLE IF NOT EXISTS {CHUNKS_VEC_TABLE} USING vec0("
            f"embedding float[{EMBEDDING_DIMENSIONS}] distance_metric=cosine)"
        )
    except Exception:
        logger.warning(
            "vec0 table with cosine metric could not be created; "
            "falling back to the default distance metric",
            exc_info=True,
        )
        try:
            await conn.exec_driver_sql(
                f"CREATE VIRTUAL TABLE IF NOT EXISTS {CHUNKS_VEC_TABLE} USING vec0("
                f"embedding float[{EMBEDDING_DIMENSIONS}])"
            )
        except Exception:
            logger.warning(
                "sqlite-vec unavailable; semantic search is disabled "
                "(keyword search keeps working)",
                exc_info=True,
            )


def chunk_text(text: str) -> list[str]:
    """Split ``text`` into ~``CHUNK_TOKENS``-token chunks with overlap.

    Sentence-boundary aware: a chunk ends at a sentence boundary when one
    fits the size target; sentences longer than ``CHUNK_TOKENS`` tokens are
    hard-split with an overlap stride. Consecutive chunks share roughly
    ``CHUNK_OVERLAP_TOKENS`` trailing tokens of the previous chunk.

    Tokens are whitespace-separated words (no tokenizer dependency).
    """
    sentences = [
        part
        for part in (piece.strip() for piece in _SENTENCE_SPLIT_RE.split(text))
        if part
    ]
    if not sentences:
        return []
    chunks: list[str] = []
    current: list[str] = []
    for sentence in sentences:
        words = sentence.split()
        if not words:
            continue
        if len(words) > CHUNK_TOKENS:
            # Oversized sentence: flush the buffer, then hard-split with an
            # overlap stride (each piece shares its tail with the next).
            if current:
                chunks.append(" ".join(current))
                current = []
            stride = CHUNK_TOKENS - CHUNK_OVERLAP_TOKENS
            for offset in range(0, len(words), stride):
                piece = words[offset : offset + CHUNK_TOKENS]
                if piece:
                    chunks.append(" ".join(piece))
            continue
        if current and len(current) + len(words) > CHUNK_TOKENS:
            chunks.append(" ".join(current))
            # Carry the overlap forward, capped so the next chunk still
            # respects the size target even for near-max sentences.
            keep = min(CHUNK_OVERLAP_TOKENS, max(CHUNK_TOKENS - len(words), 0))
            current = current[-keep:] if keep else []
        current.extend(words)
    if current:
        chunks.append(" ".join(current))
    return chunks


async def _vec_table_exists(conn: AsyncConnection) -> bool:
    """Whether the vec0 search table exists on this connection.

    Virtual tables appear as ``type = 'table'`` in ``sqlite_master``. When
    sqlite-vec could not be loaded at connect time the table is absent and
    semantic search degrades to keyword-only.
    """
    result = await conn.exec_driver_sql(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (CHUNKS_VEC_TABLE,),
    )
    return bool(result.fetchall())


async def purge_document_chunks(session: AsyncSession, document_id: str) -> None:
    """Delete every search row of one document (chunk replace / document delete).

    The FTS5 and vec0 tables carry no foreign keys, so their rows must be
    removed explicitly; the vec0 rows are keyed by chunk id (rowid), which
    is collected before the chunk rows go away. The ORM chunk rows are
    deleted explicitly here (re-index replace path); on document delete the
    caller invokes this helper first, so the FK cascade has nothing left
    to do for chunks.
    """
    conn = await session.connection()
    result = await conn.exec_driver_sql(
        "SELECT id FROM chunks WHERE document_id = ?", (document_id,)
    )
    chunk_ids = [int(row[0]) for row in result.fetchall()]
    await conn.exec_driver_sql(
        f"DELETE FROM {CHUNKS_FTS_TABLE} WHERE document_id = ?", (document_id,)
    )
    if chunk_ids and await _vec_table_exists(conn):
        # vec0 supports single-row deletes by rowid only.
        for chunk_id in chunk_ids:
            await conn.exec_driver_sql(
                f"DELETE FROM {CHUNKS_VEC_TABLE} WHERE rowid = ?", (chunk_id,)
            )
    await session.execute(delete(Chunk).where(Chunk.document_id == document_id))


async def _embed_chunks(chunks: list[str]) -> list[list[float]] | None:
    """Embed all chunks, or return ``None`` when embeddings are unavailable.

    ``None`` means "keyword-only": any provider error, a response count
    mismatch or a dimension mismatch (the vec0 table is fixed at
    ``EMBEDDING_DIMENSIONS``) degrades the index to keyword search instead
    of failing the whole indexing run. The embedding configuration is read
    from the registry per call (hot reload, like the chat factory).
    """
    try:
        embeddings = build_embeddings(llm_registry.embeddings_config)
        vectors = await embeddings.aembed_documents(chunks)
    except Exception:
        logger.warning(
            "Embedding failed; indexing for keyword search only", exc_info=True
        )
        return None
    if len(vectors) != len(chunks):
        logger.warning(
            "Embedding returned %d vectors for %d chunks; "
            "indexing for keyword search only",
            len(vectors),
            len(chunks),
        )
        return None
    if any(len(vector) != EMBEDDING_DIMENSIONS for vector in vectors):
        logger.warning(
            "Embedding dimension mismatch (expected %d dimensions); "
            "indexing for keyword search only",
            EMBEDDING_DIMENSIONS,
        )
        return None
    return [list(vector) for vector in vectors]


async def index_document(document_id: str) -> None:
    """(Re-)index one document for hybrid search (spec 03 §RAG).

    Full re-run semantics: previous chunk/FTS/vec rows are replaced. The
    document status is never touched here — any failure (embedding or
    storage) degrades the search index (logged) instead of raising: a
    broken index must never fail ingestion.
    """
    try:
        await _index_document(document_id)
    except Exception:
        logger.exception(
            "Indexing failed for document %s; search stays keyword-only",
            document_id,
        )


async def _index_document(document_id: str) -> None:
    """Inner indexing run (may raise; the public wrapper absorbs it).

    Ordering matters for SQLite locking: the embedding round-trip can take
    seconds, so it runs BEFORE the first write statement — holding the
    write lock across the HTTP call would make concurrent statements
    (document delete, retry status update) fail with "database is locked"
    once the busy timeout expires. The short purge+insert transaction is
    serialised through :func:`_get_index_lock`, so overlapping runs for
    the same document replace each other's rows instead of duplicating.
    """
    async with db.session_factory() as session:
        document = await session.get(Document, document_id)
        if document is None:
            return
        chunks = chunk_text(document.text or "")
        vectors: list[list[float]] | None = None
        if chunks:
            # No write transaction is open yet: a plain SELECT holds no
            # SQLite lock, so concurrent readers/writers keep flowing.
            vectors = await _embed_chunks(chunks)

        async with _get_index_lock():
            # Re-check inside the lock: the document can be deleted while
            # the embedding round-trip runs. Indexing its chunks then
            # would orphan rows (or trip the foreign key in production).
            exists = await session.scalar(
                select(Document.id).where(Document.id == document_id)
            )
            if exists is None:
                logger.info(
                    "Document %s was deleted before indexing; skipped",
                    document_id,
                )
                return

            await purge_document_chunks(session, document_id)
            if not chunks:
                await session.commit()
                return

            rows = [
                Chunk(document_id=document_id, ordinal=ordinal, text=chunk)
                for ordinal, chunk in enumerate(chunks)
            ]
            session.add_all(rows)
            await session.flush()  # assigns the surrogate ids shared as rowids

            conn = await session.connection()
            for row in rows:
                await conn.exec_driver_sql(
                    f"INSERT INTO {CHUNKS_FTS_TABLE} "
                    "(rowid, document_id, ordinal, text) VALUES (?, ?, ?, ?)",
                    (row.id, document_id, row.ordinal, row.text),
                )
            if vectors is not None and await _vec_table_exists(conn):
                try:
                    # Lengths match by construction: _embed_chunks returned
                    # None on any mismatch.
                    for row, vector in zip(rows, vectors, strict=True):
                        await conn.exec_driver_sql(
                            f"INSERT INTO {CHUNKS_VEC_TABLE} (rowid, embedding) "
                            "VALUES (?, ?)",
                            (row.id, json.dumps(vector)),
                        )
                except Exception:
                    # Dimension or module failure after the keyword rows are in:
                    # keep the keyword index, drop the vector attempt.
                    logger.warning(
                        "Vector rows for document %s could not be stored; "
                        "keyword search only",
                        document_id,
                        exc_info=True,
                    )
            await session.commit()
            logger.info(
                "Indexed document %s (%d chunks, vectors=%s)",
                document_id,
                len(chunks),
                vectors is not None,
            )


async def index_document_if_not_indexed(document_id: str) -> None:
    """Index a document only when it has no chunks yet (resume path).

    The structuring-only retry keeps the stored text unchanged, so an
    already-indexed document does not need re-chunking/re-embedding; this
    keeps retries cheap. A full re-run (upload pipeline, re-index
    endpoint) always replaces via :func:`index_document`. Never raises
    (same degradation rule as :func:`index_document`).
    """
    try:
        async with db.session_factory() as session:
            existing = await session.scalar(
                select(Chunk.id).where(Chunk.document_id == document_id).limit(1)
            )
        if existing is None:
            await index_document(document_id)
    except Exception:
        logger.exception(
            "Index check failed for document %s; search stays keyword-only",
            document_id,
        )


async def _indexable_document_ids(session: AsyncSession) -> list[str]:
    """Ids of documents with stored text in an indexable status."""
    result = await session.execute(
        select(Document.id)
        .where(
            Document.text.is_not(None),
            Document.status.in_(_INDEXABLE_STATUSES),
        )
        .order_by(Document.created_at, Document.id)
    )
    return [row[0] for row in result]


async def backfill_search_index() -> None:
    """Index documents that have text but no chunks yet (startup backfill).

    Covers documents indexed before M3 and any gap left by a failed run.
    Spawned as a background task from the application lifespan: non-
    blocking, logs progress, never raises into the caller.
    """
    try:
        async with db.session_factory() as session:
            indexed = select(Chunk.document_id).distinct().scalar_subquery()
            result = await session.execute(
                select(Document.id, Document.filename)
                .where(
                    Document.text.is_not(None),
                    Document.status.in_(_INDEXABLE_STATUSES),
                    Document.id.not_in(indexed),
                )
                .order_by(Document.created_at, Document.id)
            )
            pending = result.all()
        if not pending:
            return
        logger.info("Search index backfill: %d document(s) to index", len(pending))
        for position, (document_id, filename) in enumerate(pending, start=1):
            # index_document never raises; the guard keeps one unexpected
            # failure from aborting the whole backfill.
            try:
                await index_document(document_id)
            except Exception:
                logger.exception("Backfill indexing failed for %s", filename)
            if position % 10 == 0 or position == len(pending):
                logger.info("Search index backfill: %d/%d done", position, len(pending))
    except Exception:
        logger.exception("Search index backfill aborted")


async def reindex_all_documents() -> int:
    """Re-chunk + re-embed every indexable document; returns the count.

    Powers ``POST /api/documents/reindex`` (202 + background run). Per-
    document failures are logged and skipped: one bad document must not
    abort the whole re-index.
    """
    async with db.session_factory() as session:
        document_ids = await _indexable_document_ids(session)
    for document_id in document_ids:
        try:
            await index_document(document_id)
        except Exception:
            logger.exception("Re-index failed for document %s", document_id)
    logger.info("Re-indexed %d document(s)", len(document_ids))
    return len(document_ids)


def spawn_reindex_all() -> None:
    """Start a full re-index in the background (fire and forget)."""

    async def _run() -> None:
        # The count is logged inside ``reindex_all_documents``; the
        # wrapper keeps the tracked task set homogeneous (Task[None]).
        await reindex_all_documents()

    task = asyncio.create_task(_run())
    _reindex_tasks.add(task)
    task.add_done_callback(_reindex_tasks.discard)


def take_reindex_tasks() -> set[asyncio.Task[None]]:
    """Remove and return the in-flight re-index tasks (shutdown drain).

    The application lifespan cancels them before the engine is disposed,
    so their database sessions close cleanly instead of stranding
    connections on an event loop that is about to close.
    """
    tasks = set(_reindex_tasks)
    _reindex_tasks.clear()
    return tasks
