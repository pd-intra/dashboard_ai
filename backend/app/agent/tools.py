"""Read-only agent tools (spec 02 §Agent, spec 03 §RAG).

Two tools the LangGraph agent can call while answering:

- ``list_documents``: what is ingested (id, filename, status, created_at);
- ``search_documents``: hybrid search — FTS5 BM25 keyword leg + sqlite-vec
  semantic leg, merged by reciprocal rank fusion — plus keyword matches
  from the structured extractions (entities/metrics/tables/facts).

Both tools are read-only, run against the application database through
``app.db.session_factory`` (resolved at call time, never bound at import)
and never raise: failures come back as structured error payloads so the
agent can react instead of the run dying.

While the tool runs inside the graph, it emits ``tool_call`` /
``tool_result`` events through the LangGraph custom stream writer (relayed
as SSE events by ``app/api/chat.py``). Outside a graph run the writer is
unavailable; the emission is then silently skipped.
"""

import json
import logging
import re
from typing import Any

from langchain_core.tools import tool
from langgraph.config import get_stream_writer
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from app import db
from app.ingestion.indexing import (
    CHUNKS_FTS_TABLE,
    CHUNKS_VEC_TABLE,
    EMBEDDING_DIMENSIONS,
)
from app.llm.embeddings import embed_query
from app.models import Chunk, Document, Extraction

logger = logging.getLogger(__name__)

# Result caps: keep the agent context window small.
SEARCH_TOP_K = 8
EXTRACTION_TOP_K = 5

# Plain-text excerpt length for semantic-only hits (no FTS snippet).
EXCERPT_CHARS = 300

# Reciprocal rank fusion constant (standard RRF smoothing).
_RRF_K = 60

# Query tokens: word-like sequences of at least two characters (Unicode
# aware — the user may ask in any language).
_TOKEN_RE = re.compile(r"\w{2,}", re.UNICODE)


def _emit(event: dict[str, Any]) -> None:
    """Emit a tool event into the graph's custom stream, if running in one.

    ``get_stream_writer`` raises ``KeyError`` outside a graph execution
    (e.g. a direct tool call in a unit test); the event is then simply
    not emitted.
    """
    try:
        writer = get_stream_writer()
    except KeyError:
        return
    writer(event)


def _query_tokens(query: str) -> list[str]:
    """Search tokens of a query (word-like runs, original case)."""
    return _TOKEN_RE.findall(query)


def _rrf_merge(ranked_lists: list[list[int]]) -> list[tuple[int, float]]:
    """Reciprocal rank fusion over ranked id lists.

    Each list contributes ``1 / (k + rank)`` per entry (rank starts at 1);
    fused scores are summed per id and returned best-first.
    """
    scores: dict[int, float] = {}
    for ranked in ranked_lists:
        for rank, chunk_id in enumerate(ranked, start=1):
            scores[chunk_id] = scores.get(chunk_id, 0.0) + 1.0 / (_RRF_K + rank)
    return sorted(scores.items(), key=lambda item: item[1], reverse=True)


async def _keyword_search(
    conn: AsyncConnection, query: str, limit: int
) -> list[tuple[int, str]]:
    """FTS5 BM25 keyword leg: ``(chunk_id, snippet)`` pairs, best first.

    The query becomes an OR of quoted tokens (FTS5 phrase syntax); a
    missing/unusable FTS table degrades to no keyword hits.
    """
    tokens = _query_tokens(query)
    if not tokens:
        return []
    fts_query = " OR ".join(f'"{token}"' for token in tokens)
    try:
        result = await conn.exec_driver_sql(
            f"SELECT rowid, snippet({CHUNKS_FTS_TABLE}, 2, '<b>', '</b>', '...', 16) "
            f"FROM {CHUNKS_FTS_TABLE} "
            f"WHERE {CHUNKS_FTS_TABLE} MATCH ? "
            f"ORDER BY bm25({CHUNKS_FTS_TABLE}) LIMIT ?",
            (fts_query, limit),
        )
        # ``tuple(row)`` normalizes the SQLAlchemy 2.1 variadic ``Row``
        # type (a plain tuple) so positional indexing type-checks.
        return [
            (int(values[0]), str(values[1]))
            for values in (tuple(row) for row in result.fetchall())
        ]
    except Exception:
        logger.debug("Keyword search leg failed", exc_info=True)
        return []


async def _semantic_search(conn: AsyncConnection, query: str, limit: int) -> list[int]:
    """sqlite-vec KNN leg: ranked chunk ids, best (closest) first.

    Unavailable embeddings (no provider, provider error, Anthropic, a
    dimension mismatch against the fixed 768-dim table) or a missing
    vec0 table degrade to no semantic hits — keyword search keeps working.
    """
    try:
        vector = await embed_query(query)
    except Exception:
        logger.debug("Semantic search unavailable for this query", exc_info=True)
        return []
    if len(vector) != EMBEDDING_DIMENSIONS:
        logger.debug(
            "Query embedding has %d dimensions (expected %d); "
            "skipping the semantic leg",
            len(vector),
            EMBEDDING_DIMENSIONS,
        )
        return []
    try:
        result = await conn.exec_driver_sql(
            f"SELECT rowid, distance FROM {CHUNKS_VEC_TABLE} "
            "WHERE embedding MATCH ? ORDER BY distance LIMIT ?",
            (json.dumps(vector), limit),
        )
        return [int(row[0]) for row in result.fetchall()]
    except Exception:
        logger.debug("Semantic search leg failed (vec0 unavailable?)", exc_info=True)
        return []


def _excerpt(text: str) -> str:
    """Plain-text excerpt of a chunk for the agent context."""
    collapsed = " ".join(text.split())
    if len(collapsed) <= EXCERPT_CHARS:
        return collapsed
    return collapsed[:EXCERPT_CHARS].rstrip() + "..."


async def _fetch_chunk_results(
    session: AsyncSession,
    ranked: list[tuple[int, float]],
    snippets: dict[int, str],
) -> list[dict[str, Any]]:
    """Resolve fused chunk ids to source-carrying result entries."""
    if not ranked:
        return []
    chunk_ids = [chunk_id for chunk_id, _score in ranked]
    result = await session.execute(
        select(
            Chunk.id,
            Chunk.document_id,
            Chunk.ordinal,
            Chunk.text,
            Document.filename,
        )
        .join(Document, Chunk.document_id == Document.id)
        .where(Chunk.id.in_(chunk_ids))
    )
    rows = {row[0]: row for row in result}
    entries: list[dict[str, Any]] = []
    for chunk_id, score in ranked:
        row = rows.get(chunk_id)
        if row is None:
            continue  # chunk deleted between ranking and fetch
        _id, document_id, ordinal, text, filename = row
        entries.append(
            {
                "document_id": document_id,
                "filename": filename,
                "ordinal": ordinal,
                "excerpt": snippets.get(chunk_id) or _excerpt(text),
                "score": round(score, 6),
            }
        )
    return entries


def _iter_extraction_hits(
    extraction: Extraction, tokens: list[str]
) -> list[tuple[str, str]]:
    """Case-insensitive keyword hits inside one structured extraction.

    Returns ``(kind, detail)`` pairs for matching facts, entities,
    metrics and tables (spec 03 §RAG: structured data stays queryable).
    """
    lowered = [token.lower() for token in tokens]
    hits: list[tuple[str, str]] = []

    def _matches(detail: str) -> bool:
        detail_lower = detail.lower()
        return any(token in detail_lower for token in lowered)

    for fact in extraction.facts or []:
        if isinstance(fact, str) and fact.strip() and _matches(fact):
            hits.append(("fact", fact.strip()))
    for entity in extraction.entities or []:
        if isinstance(entity, dict):
            name = str(entity.get("name", "")).strip()
            entity_type = str(entity.get("type", "")).strip()
            detail = f"{name} ({entity_type})" if entity_type else name
            if detail and _matches(detail):
                hits.append(("entity", detail))
    for metric in extraction.metrics or []:
        if isinstance(metric, dict):
            name = str(metric.get("name", "")).strip()
            value = metric.get("value")
            unit = str(metric.get("unit") or "").strip()
            context = str(metric.get("context") or "").strip()
            detail = f"{name}: {value} {unit}".strip()
            if context:
                detail = f"{detail} ({context})"
            if detail and _matches(detail):
                hits.append(("metric", detail))
    for table in extraction.tables or []:
        if isinstance(table, dict):
            title = str(table.get("title") or "").strip()
            headers = [str(header) for header in (table.get("headers") or [])]
            detail = title or ", ".join(headers)
            if detail and _matches(detail):
                hits.append(("table", detail))
    return hits


async def _extraction_matches(
    session: AsyncSession, query: str
) -> list[dict[str, Any]]:
    """Keyword matches from structured extractions, with source documents."""
    tokens = _query_tokens(query)
    if not tokens:
        return []
    result = await session.execute(
        select(Extraction, Document.filename).join(
            Document, Extraction.document_id == Document.id
        )
    )
    matches: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for extraction, filename in result.all():
        for kind, detail in _iter_extraction_hits(extraction, tokens):
            key = (extraction.document_id, detail)
            if key in seen:
                continue
            seen.add(key)
            matches.append(
                {
                    "document_id": extraction.document_id,
                    "filename": filename,
                    "kind": kind,
                    "detail": detail[:200],
                }
            )
            if len(matches) >= EXTRACTION_TOP_K:
                return matches
    return matches


async def _hybrid_search(query: str) -> dict[str, Any]:
    """Run both search legs, fuse the rankings and fetch the results."""
    async with db.session_factory() as session:
        conn = await session.connection()
        keyword_hits = await _keyword_search(conn, query, SEARCH_TOP_K * 2)
        semantic_hits = await _semantic_search(conn, query, SEARCH_TOP_K * 2)
        keyword_ids = [chunk_id for chunk_id, _snippet in keyword_hits]
        if keyword_ids or semantic_hits:
            fused = _rrf_merge([keyword_ids, semantic_hits])[:SEARCH_TOP_K]
        else:
            fused = []
        snippets = {chunk_id: snippet for chunk_id, snippet in keyword_hits}
        results = await _fetch_chunk_results(session, fused, snippets)
        extraction_matches = await _extraction_matches(session, query)
    return {
        "query": query,
        "semantic_search": bool(semantic_hits),
        "results": results,
        "extraction_matches": extraction_matches,
    }


@tool
async def list_documents() -> str:
    """List all ingested documents with id, filename, status and created_at.

    Call this to discover which documents are available before searching
    them. Returns a JSON object with a ``documents`` array.
    """
    _emit({"type": "tool_call", "name": "list_documents"})
    try:
        async with db.session_factory() as session:
            result = await session.execute(
                select(Document).order_by(Document.created_at, Document.id)
            )
            documents = result.scalars().all()
        payload = {
            "documents": [
                {
                    "id": document.id,
                    "filename": document.filename,
                    "status": document.status,
                    "created_at": document.created_at.isoformat(),
                }
                for document in documents
            ]
        }
    except Exception:
        logger.exception("list_documents tool failed")
        _emit(
            {
                "type": "tool_result",
                "name": "list_documents",
                "ok": False,
                "summary": "database error while listing documents",
            }
        )
        return json.dumps({"error": "could not list documents"})
    _emit(
        {
            "type": "tool_result",
            "name": "list_documents",
            "ok": True,
            "summary": f"{len(payload['documents'])} document(s)",
        }
    )
    return json.dumps(payload, ensure_ascii=False)


@tool
async def search_documents(query: str) -> str:
    """Hybrid search (keyword + semantic) over the ingested documents.

    Args:
        query: natural-language search query about the document content.

    Returns a JSON object with ``results`` (the most relevant chunks with
    their source document, filename, ordinal position and excerpt) and
    ``extraction_matches`` (keyword hits inside the structured
    extractions: entities, metrics, tables, facts).
    """
    _emit({"type": "tool_call", "name": "search_documents"})
    query = query.strip()
    if not query:
        _emit(
            {
                "type": "tool_result",
                "name": "search_documents",
                "ok": False,
                "summary": "empty query",
            }
        )
        return json.dumps({"error": "query must not be empty"})
    try:
        payload = await _hybrid_search(query)
    except Exception:
        logger.exception("search_documents tool failed")
        _emit(
            {
                "type": "tool_result",
                "name": "search_documents",
                "ok": False,
                "summary": "search failed",
            }
        )
        return json.dumps({"error": "search failed"})
    _emit(
        {
            "type": "tool_result",
            "name": "search_documents",
            "ok": True,
            "summary": (
                f"{len(payload['results'])} chunk(s), "
                f"{len(payload['extraction_matches'])} extraction match(es)"
            ),
        }
    )
    return json.dumps(payload, ensure_ascii=False)


# The tool set bound to the agent model (see app/agent/graph.py).
TOOLS = [list_documents, search_documents]
