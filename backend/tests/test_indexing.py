"""RAG indexing tests (spec 03 §RAG, M3 acceptance criteria).

Covers: the chunker semantics (~800 tokens per chunk, ~100 tokens of
overlap, sentence-boundary aware, oversized-sentence hard split),
indexing of ``ready`` and ``extracted_text_only`` documents into the
``chunks`` / ``chunks_fts`` / ``chunks_vec`` tables (real FTS5 and
sqlite-vec — nothing stubbed: the test engine carries the production
connect listener), replace-not-duplicate re-index semantics, graceful
degradation when embeddings fail or mismatch dimensions, search-row
purge on document delete, the startup backfill (direct and via the
application lifespan), the re-index endpoint (202 + background run) and
``index_document_if_not_indexed``.

Embedding providers are replaced by deterministic fake vectors
(``helpers.fake_embeddings``); no network, no real embedding model.
"""

import json
import time
from typing import Any

import pytest
from app import db
from app.db import init_db
from app.ingestion import indexing
from app.main import app
from app.models import Document
from app.schemas import DocumentStatus
from app.services import documents as document_service
from fastapi.testclient import TestClient
from helpers import fake_embeddings

TEXT = (
    "The quarterly revenue grew strongly. "
    "Management expects continued growth. "
    "Operating margins improved this quarter."
)


class WrongDimEmbeddings:
    """Embeddings fake returning vectors of the wrong dimension (8 != 768):
    the indexing code must degrade to keyword-only search."""

    async def aembed_documents(self, texts: list[str]) -> list[list[float]]:
        return [[0.0] * 8 for _ in texts]


def _use_fake_embeddings(monkeypatch: pytest.MonkeyPatch) -> None:
    """Point ``indexing.build_embeddings`` at deterministic fake vectors."""
    fake = fake_embeddings()
    monkeypatch.setattr(indexing, "build_embeddings", lambda config: fake)


def _use_broken_embeddings(monkeypatch: pytest.MonkeyPatch) -> None:
    """Make every embedding round-trip fail (provider error path)."""

    def boom(config: Any) -> Any:
        raise RuntimeError("embedding provider unavailable")

    monkeypatch.setattr(indexing, "build_embeddings", boom)


async def _seed_document(
    document_id: str = "doc-1",
    text: str = TEXT,
    status: str = DocumentStatus.READY.value,
) -> str:
    """Insert one document row directly (bypassing the upload pipeline)."""
    async with db.session_factory() as session:
        session.add(
            Document(
                id=document_id,
                filename=f"{document_id}.txt",
                size_bytes=len(text.encode()),
                file_type="pdf",
                status=status,
                text=text,
            )
        )
        await session.commit()
    return document_id


async def _search_row_counts() -> dict[str, int]:
    """Row counts of the three search tables (via the engine connection,
    which carries the sqlite-vec extension like production)."""
    async with db.session_factory() as session:
        conn = await session.connection()
        counts = {}
        for table, statement in (
            ("chunks", "SELECT COUNT(*) FROM chunks"),
            ("fts", f"SELECT COUNT(*) FROM {indexing.CHUNKS_FTS_TABLE}"),
            ("vec", f"SELECT COUNT(*) FROM {indexing.CHUNKS_VEC_TABLE}"),
        ):
            counts[table] = (await conn.exec_driver_sql(statement)).fetchone()[0]
        return counts


# --- Chunker semantics (pure function) ---------------------------------------


def test_chunk_text_empty_inputs_produce_no_chunks() -> None:
    """Empty/whitespace-only text indexes nothing."""
    assert indexing.chunk_text("") == []
    assert indexing.chunk_text("   \n  ") == []


def test_chunk_text_short_text_is_one_chunk() -> None:
    """Text below the target size stays a single chunk."""
    chunks = indexing.chunk_text("One small sentence.")
    assert chunks == ["One small sentence."]


def test_chunk_text_respects_target_size_and_overlap() -> None:
    """Sentences of 100 words: chunks never exceed 800 tokens and
    consecutive chunks share the ~100-token overlap tail (spec 03 §RAG).

    10 sentences x 100 words => first chunk fills to 800 words, the
    remaining 300 go into the second chunk, which starts with the last
    100 words of the first one.
    """
    sentences = [
        f"sentence {index}: " + " ".join(f"w{index}_{i}" for i in range(98))
        for index in range(10)
    ]
    chunks = indexing.chunk_text(" ".join(sentences))

    assert len(chunks) == 2
    first_words = chunks[0].split()
    second_words = chunks[1].split()
    assert len(first_words) == indexing.CHUNK_TOKENS  # 800
    assert len(second_words) == indexing.CHUNK_OVERLAP_TOKENS + 200
    assert (
        first_words[-indexing.CHUNK_OVERLAP_TOKENS :]
        == second_words[: indexing.CHUNK_OVERLAP_TOKENS]
    )


def test_chunk_text_hard_splits_oversized_sentence() -> None:
    """A single sentence longer than the target is hard-split with the
    overlap stride (800 - 100 = 700), never exceeding the size target."""
    words = [f"w{i}" for i in range(1700)]
    chunks = indexing.chunk_text(" ".join(words))

    sizes = [len(chunk.split()) for chunk in chunks]
    assert sizes == [800, 800, 300]
    assert all(size <= indexing.CHUNK_TOKENS for size in sizes)


# --- Indexing rows (real FTS5 + sqlite-vec) ----------------------------------


async def test_search_schema_creates_fts5_and_working_vec0(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``init_db`` creates the FTS5 and vec0 tables on the test engine and
    the sqlite-vec extension actually loads: KNN and BM25 queries run
    against real virtual tables (the M3 no-stub rule)."""
    _use_fake_embeddings(monkeypatch)
    await init_db()

    async with db.session_factory() as session:
        conn = await session.connection()
        master = await conn.exec_driver_sql(
            "SELECT name FROM sqlite_master WHERE type = 'table'"
        )
        names = {row[0] for row in master.fetchall()}
    assert {"chunks_fts", "chunks_vec"} <= names

    # Real vec0 round-trip: two 768-dim vectors, KNN returns the closest.
    async with db.session_factory() as session:
        conn = await session.connection()
        for rowid, vector in ((1, [1.0] + [0.0] * 767), (2, [0.0] + [1.0] * 767)):
            await conn.exec_driver_sql(
                f"INSERT INTO {indexing.CHUNKS_VEC_TABLE} (rowid, embedding) "
                "VALUES (?, ?)",
                (rowid, json.dumps(vector)),
            )
        knn = await conn.exec_driver_sql(
            f"SELECT rowid FROM {indexing.CHUNKS_VEC_TABLE} "
            "WHERE embedding MATCH ? ORDER BY distance LIMIT 2",
            (json.dumps([1.0] + [0.0] * 767),),
        )
        assert [row[0] for row in knn.fetchall()] == [1, 2]

        await conn.exec_driver_sql(
            f"INSERT INTO {indexing.CHUNKS_FTS_TABLE} "
            "(rowid, document_id, ordinal, text) VALUES (1, 'doc-x', 0, ?)",
            ("the quick brown fox",),
        )
        hits = await conn.exec_driver_sql(
            f"SELECT rowid FROM {indexing.CHUNKS_FTS_TABLE} "
            f"WHERE {indexing.CHUNKS_FTS_TABLE} MATCH ?",
            ('"fox" OR "quick"',),
        )
        assert [row[0] for row in hits.fetchall()] == [1]
        await session.commit()


async def test_index_document_writes_all_three_tables(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Indexing a ready document writes one row per chunk into ``chunks``,
    ``chunks_fts`` and ``chunks_vec`` (shared surrogate rowids)."""
    _use_fake_embeddings(monkeypatch)
    await init_db()
    document_id = await _seed_document()

    await indexing.index_document(document_id)

    expected = len(indexing.chunk_text(TEXT))
    counts = await _search_row_counts()
    assert counts == {"chunks": expected, "fts": expected, "vec": expected}


async def test_index_document_replaces_previous_rows(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A full re-run replaces the previous chunks instead of duplicating
    them (spec 03: retry / re-index semantics)."""
    _use_fake_embeddings(monkeypatch)
    await init_db()
    document_id = await _seed_document()

    await indexing.index_document(document_id)
    async with db.session_factory() as session:
        document = await session.get(Document, document_id)
        assert document is not None
        document.text = TEXT * 3
        await session.commit()
    await indexing.index_document(document_id)

    counts = await _search_row_counts()
    expected = len(indexing.chunk_text(TEXT * 3))
    assert counts == {"chunks": expected, "fts": expected, "vec": expected}


async def test_embedding_failure_degrades_to_keyword_only(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An embedding provider error never fails indexing: chunk + FTS rows
    exist, the vec table stays empty, no exception escapes."""
    _use_broken_embeddings(monkeypatch)
    await init_db()
    document_id = await _seed_document()

    await indexing.index_document(document_id)  # must not raise

    counts = await _search_row_counts()
    expected = len(indexing.chunk_text(TEXT))
    assert counts == {"chunks": expected, "fts": expected, "vec": 0}


async def test_embedding_dimension_mismatch_degrades(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Vectors of the wrong dimension (8 != 768) degrade to keyword-only
    search instead of corrupting the fixed-dimension vec0 table."""
    fake = WrongDimEmbeddings()
    monkeypatch.setattr(indexing, "build_embeddings", lambda config: fake)
    await init_db()
    document_id = await _seed_document()

    await indexing.index_document(document_id)  # must not raise

    counts = await _search_row_counts()
    expected = len(indexing.chunk_text(TEXT))
    assert counts == {"chunks": expected, "fts": expected, "vec": 0}


async def test_document_without_text_is_not_chunked(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A document without stored text indexes zero chunks (no error)."""
    _use_fake_embeddings(monkeypatch)
    await init_db()
    document_id = await _seed_document(text="")

    await indexing.index_document(document_id)

    assert await _search_row_counts() == {
        "chunks": 0,
        "fts": 0,
        "vec": 0,
    }


async def test_extracted_text_only_documents_are_indexable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The text-only fallback status is indexable (spec 03 §RAG): the
    backfill picks it up; non-indexable statuses with text are skipped."""
    _use_fake_embeddings(monkeypatch)
    await init_db()
    await _seed_document("doc-ready", status=DocumentStatus.READY.value)
    await _seed_document(
        "doc-text-only", status=DocumentStatus.EXTRACTED_TEXT_ONLY.value
    )
    await _seed_document("doc-pending", status=DocumentStatus.PENDING.value)

    await indexing.backfill_search_index()

    async with db.session_factory() as session:
        conn = await session.connection()
        rows = await conn.exec_driver_sql(
            f"SELECT DISTINCT document_id FROM {indexing.CHUNKS_FTS_TABLE}"
        )
        indexed = {row[0] for row in rows.fetchall()}
    assert indexed == {"doc-ready", "doc-text-only"}


async def test_index_document_if_not_indexed_skips_indexed_documents(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The resume path only embeds documents without chunks yet: an
    already-indexed document is not re-embedded (cheap retries)."""
    _use_fake_embeddings(monkeypatch)
    await init_db()
    document_id = await _seed_document()
    await indexing.index_document(document_id)

    calls: list[int] = []
    fake = fake_embeddings()
    original = fake.embed_documents

    def counting_embed(texts: list[str]) -> list[list[float]]:
        calls.append(len(texts))
        return original(texts)

    fake.embed_documents = counting_embed  # type: ignore[method-assign]
    monkeypatch.setattr(indexing, "build_embeddings", lambda config: fake)

    await indexing.index_document_if_not_indexed(document_id)
    assert calls == []  # skipped: chunks already exist

    await indexing.index_document_if_not_indexed("doc-never-seen")
    assert calls == []  # unknown document: nothing to embed


async def test_delete_document_purges_search_rows(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Deleting a document purges its ``chunks``/FTS5/vec0 rows in the
    same flow (the virtual tables carry no foreign keys)."""
    _use_fake_embeddings(monkeypatch)
    await init_db()
    document_id = await _seed_document()
    await indexing.index_document(document_id)
    assert (await _search_row_counts())["chunks"] > 0

    await document_service.delete_document(document_id)

    counts = await _search_row_counts()
    assert counts == {"chunks": 0, "fts": 0, "vec": 0}


# --- Re-index endpoint & startup backfill ------------------------------------


def test_reindex_endpoint_returns_202_and_spawns_background_run(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """``POST /api/documents/reindex`` answers 202 immediately and hands
    the work to the background re-index task."""
    calls: list[int] = []
    monkeypatch.setattr(indexing, "spawn_reindex_all", lambda: calls.append(1))

    response = client.post("/api/documents/reindex")

    assert response.status_code == 202
    assert calls == [1]


async def test_reindex_all_replaces_every_indexable_document(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``reindex_all_documents`` re-indexes every indexable document and
    returns the count; running it twice keeps the row counts stable
    (replace, never duplicate)."""
    _use_fake_embeddings(monkeypatch)
    await init_db()
    await _seed_document("doc-a")
    await _seed_document("doc-b")

    first = await indexing.reindex_all_documents()
    second = await indexing.reindex_all_documents()

    assert first == 2
    assert second == 2
    counts = await _search_row_counts()
    per_document = len(indexing.chunk_text(TEXT))
    assert counts == {
        "chunks": 2 * per_document,
        "fts": 2 * per_document,
        "vec": 2 * per_document,
    }


async def test_startup_backfill_indexes_legacy_documents(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The application lifespan spawns the search-index backfill: a
    document ingested before M3 (text stored, no chunks) gets indexed
    while the app serves (spec 03 §RAG startup backfill)."""
    _use_fake_embeddings(monkeypatch)
    await init_db()
    await _seed_document("doc-legacy")

    with TestClient(app):
        # Poll the search rows with a deadline: the backfill runs as a
        # non-blocking background task inside the lifespan.
        deadline = time.monotonic() + 10.0
        chunks = 0
        while time.monotonic() < deadline:
            chunks = (await _search_row_counts())["chunks"]
            if chunks:
                break
            time.sleep(0.02)

    assert chunks > 0
