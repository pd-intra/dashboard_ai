"""Conversation endpoint tests (spec 02: ``GET /api/conversations``,
``GET /api/conversations/{id}`` — restore after refresh).

Covers: the frozen list envelope (``{"conversations": [...]}``, newest
activity first), the detail envelope with its full message history
(ascending by ``created_at``) and the plain-JSON 404 for unknown ids.

Rows are seeded directly through the patched ``app.db.session_factory``
(no chat machinery involved); tables are created per test with
``init_db`` because these unit-style tests build their own TestClient.
"""

from datetime import timedelta

from app import db
from app.db import init_db
from app.main import app
from app.models import Conversation, Message, utcnow
from fastapi.testclient import TestClient

LIST_KEYS = {"id", "title", "created_at", "updated_at"}
MESSAGE_KEYS = {"id", "role", "content", "created_at"}


async def _seed_conversations() -> None:
    """Create the tables and two conversations with distinct activity.

    ``conv-old`` gets an ``updated_at`` one hour in the past;
    ``conv-recent`` keeps the current timestamp, so the list order is
    deterministic regardless of wall-clock resolution.
    """
    await init_db()
    async with db.session_factory() as session:
        old = Conversation(id="conv-old", title="Old chat")
        old.updated_at = utcnow() - timedelta(hours=1)
        session.add_all([old, Conversation(id="conv-recent", title="Recent chat")])
        await session.commit()


def test_list_empty_returns_envelope(client: TestClient) -> None:
    """GET /api/conversations on an empty store is ``{"conversations": []}``."""
    response = client.get("/api/conversations")

    assert response.status_code == 200
    body = response.json()
    assert set(body) == {"conversations"}
    assert body["conversations"] == []


async def test_list_orders_by_recent_activity_first() -> None:
    """The list is ordered by ``updated_at`` descending: the conversation
    with the newer activity comes first (spec 02)."""
    await _seed_conversations()

    with TestClient(app) as client:
        response = client.get("/api/conversations")

    assert response.status_code == 200
    items = response.json()["conversations"]
    assert [item["id"] for item in items] == ["conv-recent", "conv-old"]
    for item in items:
        assert set(item) == LIST_KEYS


async def test_detail_returns_full_history_ascending() -> None:
    """The detail view carries the frozen envelope plus every message of
    the conversation, ascending by ``created_at`` (spec 02)."""
    await _seed_conversations()
    async with db.session_factory() as session:
        session.add_all(
            [
                Message(
                    conversation_id="conv-old", role="user", content="first question"
                ),
                Message(
                    conversation_id="conv-old",
                    role="assistant",
                    content="first answer",
                ),
                Message(
                    conversation_id="conv-old",
                    role="user",
                    content="second question",
                ),
            ]
        )
        await session.commit()

    with TestClient(app) as client:
        response = client.get("/api/conversations/conv-old")

    assert response.status_code == 200
    body = response.json()
    assert set(body) == {"id", "title", "created_at", "updated_at", "messages"}
    assert body["id"] == "conv-old"
    assert body["title"] == "Old chat"
    assert [(m["role"], m["content"]) for m in body["messages"]] == [
        ("user", "first question"),
        ("assistant", "first answer"),
        ("user", "second question"),
    ]
    for message in body["messages"]:
        assert set(message) == MESSAGE_KEYS


async def test_detail_of_empty_conversation_has_no_messages() -> None:
    """A conversation without messages details with an empty list."""
    await _seed_conversations()

    with TestClient(app) as client:
        response = client.get("/api/conversations/conv-recent")

    assert response.status_code == 200
    assert response.json()["messages"] == []


async def test_detail_unknown_conversation_is_plain_json_404() -> None:
    """An unknown conversation id fails with a plain JSON 404 and the
    frozen detail message."""
    await _seed_conversations()

    with TestClient(app) as client:
        response = client.get("/api/conversations/no-such-id")

    assert response.status_code == 404
    assert response.headers["content-type"].startswith("application/json")
    assert response.json() == {"detail": "conversation not found"}
