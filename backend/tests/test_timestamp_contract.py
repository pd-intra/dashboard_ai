"""UTC-``Z`` wire timestamp contract (spec 03 §API, user decision 2026-12-16; M5).

Every datetime the backend puts on the wire — HTTP responses (documents,
conversations, messages, dashboards) AND agent tool payloads — is UTC
ISO-8601 with a ``Z`` suffix (e.g. ``2026-01-15T12:30:00Z``), identical for
freshly created and reloaded rows. Storage stays naive UTC in SQLite
(``app.models.utcnow`` / ``UTCDateTime``); normalization happens once at the
serialization boundary (``app.schemas.ensure_utc`` / ``utc_isoformat``).

This module pins both layers:

- the pure helpers (``ensure_utc``, ``utc_isoformat``) and the Pydantic
  schema boundary (naive vs aware-UTC inputs serialize byte-identically);
- the wire itself: list/detail endpoints for every resource, the stored
  instant (fractional seconds kept exactly, omitted when zero) and the
  ``list_documents`` tool payload.
"""

import json
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path

from app import db, schemas
from app.agent.tools import list_documents
from app.db import init_db
from app.models import Document, Message
from app.schemas import ensure_utc, utc_isoformat
from fastapi.testclient import TestClient
from helpers import make_text_pdf, seed_conversation, seed_document, upload_files

# Two instants used across the module: whole seconds and microseconds.
WHOLE = datetime(2026, 1, 15, 12, 30, 0)
FRACTIONAL = datetime(2026, 1, 15, 12, 30, 0, 123456)
WHOLE_WIRE = "2026-01-15T12:30:00Z"
FRACTIONAL_WIRE = "2026-01-15T12:30:00.123456Z"


def _assert_utc_instant(value: str) -> None:
    """``value`` is a Z-suffixed ISO-8601 string denoting a UTC instant."""
    assert value.endswith("Z"), f"not Z-suffixed UTC: {value!r}"
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    assert parsed.tzinfo is not None, f"lost its timezone: {value!r}"
    assert parsed.utcoffset() == timedelta(0), f"not UTC: {value!r}"


# --- Pure helpers (app.schemas) ------------------------------------------------


def test_ensure_utc_treats_naive_input_as_utc() -> None:
    """Naive values are interpreted as UTC (the SQLite storage convention)."""
    result = ensure_utc(WHOLE)

    assert result.tzinfo is UTC
    assert result == WHOLE.replace(tzinfo=UTC)


def test_ensure_utc_converts_aware_offsets_to_utc() -> None:
    """Aware values are converted to UTC (same instant, UTC zone)."""
    plus_two = datetime(2026, 1, 15, 14, 30, 0, tzinfo=timezone(timedelta(hours=2)))

    assert ensure_utc(plus_two) == datetime(2026, 1, 15, 12, 30, 0, tzinfo=UTC)


def test_utc_isoformat_always_emits_the_z_suffix() -> None:
    """Naive, aware-UTC and offset inputs all serialize to ``...Z``."""
    for value in (
        WHOLE,
        WHOLE.replace(tzinfo=UTC),
        datetime(2026, 1, 15, 14, 30, 0, tzinfo=timezone(timedelta(hours=2))),
    ):
        assert utc_isoformat(value) == WHOLE_WIRE


def test_utc_isoformat_emits_the_fraction_only_when_nonzero() -> None:
    """Microsecond precision is kept exactly; zero microseconds are omitted."""
    assert utc_isoformat(FRACTIONAL) == FRACTIONAL_WIRE
    assert utc_isoformat(WHOLE) == WHOLE_WIRE


def test_schema_serializes_naive_and_aware_utc_identically() -> None:
    """The same instant serializes byte-identically whether the ORM object
    is fresh (naive) or reloaded through ``UTCDateTime`` (aware UTC)."""

    def make_document(created_at: datetime) -> schemas.Document:
        return schemas.Document(
            id="doc-1",
            filename="report.pdf",
            size_bytes=10,
            file_type="pdf",
            status="ready",
            error=None,
            created_at=created_at,
            updated_at=created_at,
        )

    fresh = make_document(WHOLE)
    reloaded = make_document(WHOLE.replace(tzinfo=UTC))

    assert fresh.model_dump_json() == reloaded.model_dump_json()
    assert f'"created_at":"{WHOLE_WIRE}"' in fresh.model_dump_json()


# --- HTTP wire: documents -------------------------------------------------------


def test_document_list_and_detail_carry_z_suffixed_utc(
    client: TestClient, isolated_app: Path
) -> None:
    """List and detail timestamps are Z-suffixed UTC instants; the stored
    instant survives the round trip exactly (fraction kept / omitted)."""
    db_path = isolated_app / "app.db"
    seed_document(db_path, "doc-frac", "ready", created_at="2026-01-15 12:30:00.123456")
    seed_document(db_path, "doc-whole", "ready", created_at="2026-01-15 12:30:00")

    listed = client.get("/api/documents").json()["documents"]
    by_id = {document["id"]: document for document in listed}

    assert by_id["doc-frac"]["created_at"] == FRACTIONAL_WIRE
    assert by_id["doc-whole"]["created_at"] == WHOLE_WIRE
    for document in by_id.values():
        for key in ("created_at", "updated_at"):
            _assert_utc_instant(document[key])

    detail = client.get("/api/documents/doc-frac").json()
    assert detail["created_at"] == FRACTIONAL_WIRE
    assert detail["updated_at"] == FRACTIONAL_WIRE


def test_fresh_and_reloaded_rows_serialize_identically(
    client: TestClient, isolated_app: Path
) -> None:
    """The upload response (fresh ORM state, naive datetime) and the later
    list/detail reads (DB reload through ``UTCDateTime``, aware datetime)
    carry byte-identical Z-suffixed strings for the immutable fields
    (spec 03 §API). ``updated_at`` may legitimately move while the
    background pipeline processes the row — it stays a Z-suffixed UTC
    instant on every read path."""
    response = upload_files(client, [("report.pdf", make_text_pdf("hello"))])
    assert response.status_code == 201
    fresh = response.json()["documents"][0]
    document_id = fresh["id"]

    relisted = client.get("/api/documents").json()["documents"]
    reloaded = next(d for d in relisted if d["id"] == document_id)
    detail = client.get(f"/api/documents/{document_id}").json()

    # created_at never changes: fresh (naive) and reloaded (aware) rows
    # must serialize to the exact same string.
    assert fresh["created_at"] == reloaded["created_at"] == detail["created_at"]
    _assert_utc_instant(fresh["created_at"])
    for value in (fresh["updated_at"], reloaded["updated_at"], detail["updated_at"]):
        _assert_utc_instant(value)


# --- HTTP wire: conversations and messages --------------------------------------


def test_conversation_timestamps_are_z_suffixed_utc(
    client: TestClient, isolated_app: Path
) -> None:
    """``GET /api/conversations`` carries Z-suffixed UTC timestamps."""
    seed_conversation(isolated_app, "conv-ts", "Timestamped chat")

    listed = client.get("/api/conversations").json()["conversations"]
    item = next(c for c in listed if c["id"] == "conv-ts")

    for key in ("created_at", "updated_at"):
        _assert_utc_instant(item[key])


async def test_message_timestamps_are_z_suffixed_utc(
    client: TestClient, isolated_app: Path
) -> None:
    """``GET /api/conversations/{id}`` carries Z-suffixed UTC timestamps on
    the conversation AND every message."""
    seed_conversation(isolated_app, "conv-msgs")
    async with db.session_factory() as session:
        session.add_all(
            [
                Message(conversation_id="conv-msgs", role="user", content="question"),
                Message(
                    conversation_id="conv-msgs", role="assistant", content="answer"
                ),
            ]
        )
        await session.commit()

    detail = client.get("/api/conversations/conv-msgs").json()

    assert [(m["role"], m["content"]) for m in detail["messages"]] == [
        ("user", "question"),
        ("assistant", "answer"),
    ]
    for key in ("created_at", "updated_at"):
        _assert_utc_instant(detail[key])
    for message in detail["messages"]:
        _assert_utc_instant(message["created_at"])


# --- HTTP wire: dashboards -------------------------------------------------------


def test_dashboard_timestamps_are_z_suffixed_utc(
    client: TestClient, isolated_app: Path
) -> None:
    """POST and the scoped GET list carry byte-identical Z-suffixed UTC
    timestamps (fresh view vs reloaded rows)."""
    seed_conversation(isolated_app, "conv-dash")
    payload = {
        "title": "Sales dashboard",
        "conversation_id": "conv-dash",
        "widgets": [
            {
                "type": "bar",
                "title": "Sales per month",
                "data": [{"label": "Jan", "value": 120}],
            }
        ],
    }

    created = client.post("/api/dashboards", json=payload)
    assert created.status_code == 201
    view = created.json()

    listed = client.get(
        "/api/dashboards", params={"conversation_id": "conv-dash"}
    ).json()["dashboards"]
    assert [d["id"] for d in listed] == [view["id"]]
    reloaded = listed[0]

    for key in ("created_at", "updated_at"):
        _assert_utc_instant(view[key])
        assert view[key] == reloaded[key], key


# --- Agent tool payload ----------------------------------------------------------


async def test_list_documents_tool_payload_matches_the_wire_contract() -> None:
    """The ``list_documents`` tool payload uses the same Z-suffixed UTC
    strings as the HTTP endpoints (``utc_isoformat`` reproduces the Pydantic
    output for the same instants — the literals below are pinned on both
    boundaries by this module)."""
    await init_db()
    async with db.session_factory() as session:
        session.add_all(
            [
                Document(
                    id="doc-frac",
                    filename="frac.pdf",
                    size_bytes=1,
                    file_type="pdf",
                    status="ready",
                    created_at=FRACTIONAL,
                ),
                Document(
                    id="doc-whole",
                    filename="whole.pdf",
                    size_bytes=1,
                    file_type="pdf",
                    status="ready",
                    created_at=WHOLE,
                ),
            ]
        )
        await session.commit()

    payload = json.loads(await list_documents.ainvoke({}))
    by_id = {doc["id"]: doc for doc in payload["documents"]}

    assert by_id["doc-frac"]["created_at"] == FRACTIONAL_WIRE
    assert by_id["doc-whole"]["created_at"] == WHOLE_WIRE
    for doc in payload["documents"]:
        _assert_utc_instant(doc["created_at"])
