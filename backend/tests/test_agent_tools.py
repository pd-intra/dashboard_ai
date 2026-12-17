"""Agent tool tests (spec 02 §Agent, spec 03 §RAG).

Covers the two read-only tools the agent can call:

- ``list_documents``: the frozen JSON envelope (``documents`` array with
  ``id``/``filename``/``status``/``created_at``) and the structured error
  payload when the database fails;
- ``search_documents``: hybrid search (FTS5 keyword leg + sqlite-vec
  semantic leg merged by reciprocal rank fusion) with source-carrying
  results, keyword matches from structured extractions, the empty-query
  guard and the never-raise contract.

Plus unit coverage of the pure helpers (``_rrf_merge``, ``_query_tokens``,
``_excerpt``). Real FTS5/vec0 tables run through the patched engine
(nothing stubbed); embedding providers are deterministic fakes.
"""

import json
from datetime import datetime
from typing import Any

import pytest
from app import db
from app.agent import tools as agent_tools
from app.agent.tools import list_documents, search_documents
from app.db import init_db
from app.ingestion import indexing
from app.models import Document, Extraction
from helpers import fake_embeddings, fake_query_embedder

SEARCH_KEYS = {"query", "semantic_search", "results", "extraction_matches"}
RESULT_KEYS = {"document_id", "filename", "ordinal", "excerpt", "score"}
EXTRACTION_MATCH_KEYS = {"document_id", "filename", "kind", "detail"}

# Distinctive tokens so keyword hits are unambiguous.
UNIQUE_TOKEN = "zbrfsh"


def _use_fake_providers(monkeypatch: pytest.MonkeyPatch) -> None:
    """Deterministic embeddings for indexing AND the query embedder."""
    monkeypatch.setattr(indexing, "build_embeddings", lambda config: fake_embeddings())
    monkeypatch.setattr(agent_tools, "embed_query", fake_query_embedder())


async def _seed_document(
    document_id: str = "doc-1",
    text: str = "Revenue overview. The zbrfsh division grew strongly.",
    status: str = "ready",
) -> None:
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


# --- list_documents ----------------------------------------------------------


async def test_list_documents_empty_store_returns_empty_array(
    client: Any,
) -> None:
    """The list tool on an empty store answers ``{"documents": []}``."""
    await init_db()

    payload = json.loads(await list_documents.ainvoke({}))

    assert payload == {"documents": []}


async def test_list_documents_reports_id_filename_status_created_at() -> None:
    """Every ingested document appears with exactly the frozen keys,
    ordered by ``created_at`` then id.

    ``created_at`` is provided explicitly (naive UTC, per the project
    convention) so the expected order is deterministic on every platform:
    ``doc-0`` has the earliest timestamp, ``doc-a`` and ``doc-b`` share a
    later one, so their relative order must come from the id tiebreaker.
    The insertion order deliberately differs from the expected order, so
    the assertion cannot pass by insertion-order accident.
    """
    await init_db()
    async with db.session_factory() as session:
        session.add_all(
            [
                Document(
                    id="doc-b",
                    filename="b.pdf",
                    size_bytes=1,
                    file_type="pdf",
                    status="ready",
                    created_at=datetime(2026, 6, 1, 12, 0),
                ),
                Document(
                    id="doc-a",
                    filename="a.pdf",
                    size_bytes=2,
                    file_type="docx",
                    status="extracted_text_only",
                    created_at=datetime(2026, 6, 1, 12, 0),
                ),
                Document(
                    id="doc-0",
                    filename="old.pdf",
                    size_bytes=3,
                    file_type="pdf",
                    status="ready",
                    created_at=datetime(2026, 1, 1, 12, 0),
                ),
            ]
        )
        await session.commit()

    payload = json.loads(await list_documents.ainvoke({}))

    assert [doc["id"] for doc in payload["documents"]] == [
        "doc-0",
        "doc-a",
        "doc-b",
    ]
    for doc in payload["documents"]:
        assert set(doc) == {"id", "filename", "status", "created_at"}
    by_id = {doc["id"]: doc for doc in payload["documents"]}
    assert by_id["doc-0"]["filename"] == "old.pdf"
    assert by_id["doc-0"]["status"] == "ready"
    assert by_id["doc-b"]["filename"] == "b.pdf"
    assert by_id["doc-b"]["status"] == "ready"
    assert by_id["doc-a"]["status"] == "extracted_text_only"


async def test_list_documents_returns_error_payload_on_db_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A database failure comes back as a structured error payload —
    the tool never raises (the agent run must not die)."""

    def boom() -> Any:
        raise RuntimeError("database on fire")

    monkeypatch.setattr(db, "session_factory", boom)

    payload = json.loads(await list_documents.ainvoke({}))

    assert payload == {"error": "could not list documents"}


# --- search_documents ---------------------------------------------------------


async def test_search_documents_keyword_leg_returns_sourced_results(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An indexed document is found by its distinctive token: the result
    carries the source (document id, filename, ordinal) and the FTS
    snippet excerpt (``<b>`` highlight markers)."""
    _use_fake_providers(monkeypatch)
    await init_db()
    await _seed_document()
    await indexing.index_document("doc-1")

    payload = json.loads(await search_documents.ainvoke({"query": UNIQUE_TOKEN}))

    assert set(payload) == SEARCH_KEYS
    assert payload["query"] == UNIQUE_TOKEN
    assert payload["semantic_search"] is True
    assert len(payload["results"]) >= 1
    first = payload["results"][0]
    assert set(first) == RESULT_KEYS
    assert first["document_id"] == "doc-1"
    assert first["filename"] == "doc-1.txt"
    assert isinstance(first["ordinal"], int)
    assert UNIQUE_TOKEN in first["excerpt"]
    assert "<b>" in first["excerpt"]  # FTS snippet highlighting
    assert isinstance(first["score"], float)
    assert first["score"] > 0.0


async def test_search_documents_semantic_only_hit_uses_plain_excerpt(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A query with no keyword match still returns the closest chunks
    from the vec0 leg; their excerpt is plain text (no snippet markers)."""
    _use_fake_providers(monkeypatch)
    await init_db()
    await _seed_document(text="alpha beta gamma delta")
    await indexing.index_document("doc-1")

    payload = json.loads(
        await search_documents.ainvoke({"query": "qzvtok nonexistentword"})
    )

    assert payload["semantic_search"] is True
    assert len(payload["results"]) >= 1
    excerpt = payload["results"][0]["excerpt"]
    assert "<b>" not in excerpt
    assert excerpt.startswith("alpha beta gamma")


async def test_search_documents_returns_extraction_matches(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keyword hits inside the structured extraction (facts, entities)
    come back with their kind, detail and source document."""
    _use_fake_providers(monkeypatch)
    await init_db()
    await _seed_document()
    async with db.session_factory() as session:
        session.add(
            Extraction(
                document_id="doc-1",
                entities=[{"name": "Zbrfsh AG", "type": "company"}],
                metrics=[
                    {"name": "Revenue", "value": 42.5, "unit": "EUR"},
                ],
                tables=[{"title": "Sales", "headers": ["Region"]}],
                facts=["The zbrfsh division grew strongly."],
            )
        )
        await session.commit()

    payload = json.loads(await search_documents.ainvoke({"query": UNIQUE_TOKEN}))

    matches = payload["extraction_matches"]
    assert len(matches) >= 2
    kinds = {match["kind"] for match in matches}
    assert {"fact", "entity"} <= kinds
    for match in matches:
        assert set(match) == EXTRACTION_MATCH_KEYS
        assert match["document_id"] == "doc-1"
        assert match["filename"] == "doc-1.txt"
    facts = [match["detail"] for match in matches if match["kind"] == "fact"]
    assert facts == ["The zbrfsh division grew strongly."]


async def test_search_documents_empty_query_returns_error_payload() -> None:
    """A blank query is rejected with a structured error payload
    (the tool never raises)."""
    await init_db()

    payload = json.loads(await search_documents.ainvoke({"query": "   "}))

    assert payload == {"error": "query must not be empty"}


async def test_search_documents_returns_error_payload_on_db_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A database failure inside the hybrid search becomes a structured
    error payload — the tool never raises."""

    def boom() -> Any:
        raise RuntimeError("database on fire")

    monkeypatch.setattr(db, "session_factory", boom)

    payload = json.loads(await search_documents.ainvoke({"query": "anything"}))

    assert payload == {"error": "search failed"}


# --- Pure helpers --------------------------------------------------------------


def test_rrf_merge_sums_scores_and_sorts_best_first() -> None:
    """Reciprocal rank fusion: each list contributes ``1/(k+rank)``,
    fused scores sum per id, results are ordered best-first."""
    merged = agent_tools._rrf_merge([[1, 2], [2, 3]])

    ids = [chunk_id for chunk_id, _score in merged]
    assert ids == [2, 1, 3]
    scores = dict(merged)
    k = agent_tools._RRF_K
    assert scores[2] == pytest.approx(1 / (k + 1) + 1 / (k + 2))
    assert scores[1] == pytest.approx(1 / (k + 1))
    assert scores[3] == pytest.approx(1 / (k + 2))


def test_rrf_merge_of_no_lists_is_empty() -> None:
    """No ranked lists means no fused results."""
    assert agent_tools._rrf_merge([]) == []


def test_query_tokens_keeps_word_runs_of_two_characters() -> None:
    """Query tokens are word-like Unicode runs of at least two
    characters, original case (single characters are dropped)."""
    assert agent_tools._query_tokens("Hello, world! àéî x") == [
        "Hello",
        "world",
        "àéî",
    ]
    assert agent_tools._query_tokens("!!! ???") == []


def test_excerpt_truncates_long_text_with_ellipsis() -> None:
    """Long chunk text is collapsed to whitespace and truncated to
    ``EXCERPT_CHARS`` with an ellipsis; short text passes through."""
    short = "one  two\tthree"
    assert agent_tools._excerpt(short) == "one two three"

    long_text = "word " * 200
    excerpt = agent_tools._excerpt(long_text)
    assert len(excerpt) <= agent_tools.EXCERPT_CHARS + 3
    assert excerpt.endswith("...")
