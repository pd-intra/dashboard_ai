"""Agent tools (spec 02 §Tools, spec 03 §RAG).

Five tools the LangGraph agent can call while answering:

- ``list_documents``: what is ingested (id, filename, status, created_at);
- ``search_documents``: hybrid search — FTS5 BM25 keyword leg + sqlite-vec
  semantic leg, merged by reciprocal rank fusion — plus keyword matches
  from the structured extractions (entities/metrics/tables/facts);
- ``create_dashboard``: persist a dashboard from validated widget specs
  (spec 02 §Widget contract);
- ``update_dashboard``: replace an existing dashboard's widget list;
- ``remove_widget``: remove one widget and renumber the rest.

The two document tools are read-only; the three dashboard tools write
through ``app/services/dashboards.py``. All of them run against the
application database through ``app.db.session_factory`` (resolved at
call time, never bound at import) and never raise: failures come back
as structured error payloads so the agent can react instead of the run
dying. Widget inputs are validated against the frozen contract in
``app/schemas.py`` (``validate_widget_inputs``); the per-widget reasons
are returned to the agent so it can correct its call.

While a tool runs inside the graph, it emits ``tool_call`` /
``tool_result`` events — and, for the dashboard tools, ``dashboard``
events (the full frozen view) — through the LangGraph custom stream
writer (relayed as SSE events by ``app/api/chat.py``). Outside a graph
run the writer is unavailable; the emission is then silently skipped.

The dashboard tools are conversation-scoped: inside a graph run the
current conversation id (the ``thread_id`` of the run config) ties a
created dashboard to its conversation, and ``update_dashboard`` /
``remove_widget`` only accept dashboards of that conversation (a
foreign id fails with the same "dashboard not found" payload — no
existence leak). Outside a graph run (direct invocation in tests) no
conversation id is available: creation stays unscoped and the scoped
tools keep their unscoped behavior.
"""

import json
import logging
import re
from typing import Any

from fastapi import HTTPException
from langchain_core.tools import tool
from langgraph.config import get_config, get_stream_writer
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from app import db, schemas
from app.ingestion.indexing import (
    CHUNKS_FTS_TABLE,
    CHUNKS_VEC_TABLE,
    EMBEDDING_DIMENSIONS,
)
from app.llm.embeddings import embed_query
from app.models import Chunk, Document, Extraction
from app.services import dashboards as dashboard_service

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


def _current_conversation_id() -> str | None:
    """The current conversation id (graph ``thread_id``), or ``None``.

    ``get_config`` raises ``RuntimeError`` outside a graph execution (e.g.
    a direct tool call in a unit test); any failure degrades to ``None``
    — same defensive spirit as :func:`_emit`. ``None`` means unscoped:
    ``create_dashboard`` then persists a legacy row and the scoped tools
    keep their unscoped behavior.
    """
    try:
        config = get_config()
    except Exception:
        return None
    thread_id = (config.get("configurable") or {}).get("thread_id")
    return thread_id if isinstance(thread_id, str) and thread_id else None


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
                    "created_at": schemas.utc_isoformat(document.created_at),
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


def _tool_failure(name: str, summary: str) -> str:
    """Emit a failed ``tool_result`` event and return the error JSON payload.

    Shared by the dashboard tools: the same ``summary`` travels in the
    SSE event and in the ``{"error": ...}`` payload the agent reads.
    """
    _emit({"type": "tool_result", "name": name, "ok": False, "summary": summary})
    return json.dumps({"error": summary}, ensure_ascii=False)


def _dashboard_payload(dashboard: Any) -> dict[str, Any]:
    """Frozen ``DashboardView`` as a JSON-serializable dict (SSE + tool result)."""
    return dashboard_service.to_view(dashboard).model_dump(mode="json")


def _emit_dashboard_event(action: str, payload: dict[str, Any]) -> None:
    """Emit the frozen ``dashboard`` SSE event (spec 02, M4).

    ``action`` is ``created`` | ``updated`` | ``widget_removed``;
    ``dashboard`` is the full view. Silently skipped outside a graph run.
    """
    _emit({"type": "dashboard", "action": action, "dashboard": payload})


@tool
async def create_dashboard(title: str, widgets: list[dict[str, Any]]) -> str:
    """Create a dashboard with a list of widgets (spec 02 §Widget contract).

    Gather the numbers with ``search_documents`` first — never invent
    data (the rules of the system prompt apply to widget data too).

    Args:
        title: dashboard title (non-empty, max 200 characters).
        widgets: widget objects ``{type, title, data, config?}`` where
            ``type`` is one of bar|line|pie|area|kpi|table, ``title`` is
            the widget title, ``data`` is a non-empty array of FLAT
            objects with scalar values only, and ``config`` optionally
            carries rendering hints (``xKey``/``yKey``, ``color``,
            ``unit``, ``columns``, ``valueKey``).

    Returns a JSON object ``{"dashboard": <view>}`` on success, or
    ``{"error": "<reasons>"}`` (per-widget reasons joined) on failure.

    The dashboard is tied to the current conversation automatically
    (its view carries the ``conversation_id``).
    """
    _emit({"type": "tool_call", "name": "create_dashboard"})
    try:
        dashboard_title = schemas.validate_dashboard_title(title)
    except ValueError as exc:
        return _tool_failure("create_dashboard", str(exc))
    try:
        specs = schemas.validate_widget_inputs(widgets)
    except ValueError as exc:
        return _tool_failure("create_dashboard", str(exc))
    try:
        dashboard = await dashboard_service.create_dashboard(
            dashboard_title, specs, conversation_id=_current_conversation_id()
        )
    except Exception:
        logger.exception("create_dashboard tool failed")
        return _tool_failure("create_dashboard", "could not create the dashboard")
    payload = _dashboard_payload(dashboard)
    _emit(
        {
            "type": "tool_result",
            "name": "create_dashboard",
            "ok": True,
            "summary": (
                f"dashboard '{dashboard_title}' created with {len(specs)} widget(s)"
            ),
        }
    )
    _emit_dashboard_event("created", payload)
    return json.dumps({"dashboard": payload}, ensure_ascii=False)


@tool
async def update_dashboard(dashboard_id: str, widgets: list[dict[str, Any]]) -> str:
    """Replace the whole widget list of an existing dashboard.

    Args:
        dashboard_id: id of the dashboard to update (from an earlier
            ``create_dashboard`` result in this conversation).
        widgets: the new full widget list, same input spec as
            ``create_dashboard`` (positions follow the input order; the
            previous widgets are replaced).

    Returns a JSON object ``{"dashboard": <view>}`` on success, or
    ``{"error": "<reason>"}`` (invalid widgets, unknown dashboard id).

    Inside a graph run the dashboard must belong to the current
    conversation: a foreign id fails with the same "dashboard not
    found" payload as an unknown one (no existence leak).
    """
    _emit({"type": "tool_call", "name": "update_dashboard"})
    try:
        specs = schemas.validate_widget_inputs(widgets)
    except ValueError as exc:
        return _tool_failure("update_dashboard", str(exc))
    try:
        dashboard = await dashboard_service.update_dashboard(
            dashboard_id, None, specs, conversation_id=_current_conversation_id()
        )
    except HTTPException as exc:
        return _tool_failure("update_dashboard", str(exc.detail))
    except Exception:
        logger.exception("update_dashboard tool failed")
        return _tool_failure("update_dashboard", "could not update the dashboard")
    payload = _dashboard_payload(dashboard)
    _emit(
        {
            "type": "tool_result",
            "name": "update_dashboard",
            "ok": True,
            "summary": (
                f"dashboard '{dashboard.title}' updated with {len(specs)} widget(s)"
            ),
        }
    )
    _emit_dashboard_event("updated", payload)
    return json.dumps({"dashboard": payload}, ensure_ascii=False)


@tool
async def remove_widget(dashboard_id: str, widget_id: str) -> str:
    """Remove one widget from a dashboard and renumber the rest.

    Args:
        dashboard_id: id of the dashboard holding the widget.
        widget_id: id of the widget to remove (from an earlier tool
            result in this conversation).

    Returns a JSON object ``{"dashboard": <view>}`` on success, or
    ``{"error": "<reason>"}`` (unknown dashboard or widget id).

    Inside a graph run the dashboard must belong to the current
    conversation: a foreign id fails with the same "dashboard not
    found" payload as an unknown one (no existence leak).
    """
    _emit({"type": "tool_call", "name": "remove_widget"})
    try:
        dashboard = await dashboard_service.remove_widget(
            dashboard_id, widget_id, conversation_id=_current_conversation_id()
        )
    except HTTPException as exc:
        return _tool_failure("remove_widget", str(exc.detail))
    except Exception:
        logger.exception("remove_widget tool failed")
        return _tool_failure("remove_widget", "could not remove the widget")
    payload = _dashboard_payload(dashboard)
    _emit(
        {
            "type": "tool_result",
            "name": "remove_widget",
            "ok": True,
            "summary": (
                f"widget '{widget_id}' removed from dashboard '{dashboard.title}'"
            ),
        }
    )
    _emit_dashboard_event("widget_removed", payload)
    return json.dumps({"dashboard": payload}, ensure_ascii=False)


# The tool set bound to the agent model (see app/agent/graph.py).
TOOLS = [
    list_documents,
    search_documents,
    create_dashboard,
    update_dashboard,
    remove_widget,
]
