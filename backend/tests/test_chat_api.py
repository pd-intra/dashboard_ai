"""Chat SSE endpoint tests (spec 02: ``POST /api/chat``).

Covers the frozen wire contract: ``text/event-stream`` response with
``Cache-Control: no-cache`` / ``X-Accel-Buffering: no`` headers, ``meta``
always first, ``delta`` frames carrying the streamed model text,
``tool_call``/``tool_result`` frames around agent tool calls, ``done``
last on success, ``error`` on failure — plus message persistence (user
message before the run, assistant message only after success), the
conversation title rule and plain-JSON 4xx responses for invalid
requests (raised before the stream starts).

The agent model is a deterministic scripted fake installed at the
``app.agent.graph.build_chat_model`` seam (``scripted_chat`` fixture);
no real LLM is ever contacted. Embedding calls on the tool path are
replaced by deterministic fake vectors (no network).

The former tool-path bug (a ``ToolMessage`` from the tools node leaked as
``delta`` text and into the persisted assistant message) is fixed and
pinned by ``test_tool_result_json_never_leaks_into_deltas_or_persistence``:
only the ``agent`` node's chunks stream as deltas, tool frames keep their
frozen payloads and the persisted assistant message is exactly the answer.
"""

import json
import uuid
from pathlib import Path
from typing import Any

import pytest
from app.agent import tools as agent_tools
from fastapi.testclient import TestClient
from helpers import fake_query_embedder, parse_sse_frames, seed_conversation


def _stream(
    client: TestClient, payload: dict[str, Any]
) -> list[tuple[str, dict[str, Any]]]:
    """POST /api/chat and return the parsed SSE frames of the response."""
    response = client.post("/api/chat", json=payload)
    assert response.status_code == 200
    return parse_sse_frames(response.text)


def test_streams_meta_first_deltas_then_done(
    client: TestClient, scripted_chat: Any
) -> None:
    """A new conversation answers with meta first, one delta per model
    text chunk (concatenation == the full answer) and done last."""
    scripted_chat([[("text", "Hello "), ("text", "world"), ("text", "!")]])
    response = client.post("/api/chat", json={"message": "Say hello"})

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    assert response.headers["cache-control"] == "no-cache"
    assert response.headers["x-accel-buffering"] == "no"

    frames = parse_sse_frames(response.text)
    names = [name for name, _data in frames]
    assert names[0] == "meta"
    assert names[-1] == "done"
    assert frames[-1][1] == {}

    conversation_id = frames[0][1]["conversation_id"]
    assert isinstance(conversation_id, str) and conversation_id

    deltas = [data for name, data in frames if name == "delta"]
    assert deltas == [{"content": "Hello "}, {"content": "world"}, {"content": "!"}]
    assert "".join(delta["content"] for delta in deltas) == "Hello world!"


def test_meta_frame_has_only_conversation_id(
    client: TestClient, scripted_chat: Any
) -> None:
    """The ``meta`` payload is exactly ``{"conversation_id"}`` (frozen)."""
    scripted_chat([[("text", "ok")]])
    frames = _stream(client, {"message": "hi"})
    assert set(frames[0][1]) == {"conversation_id"}


def test_sse_frames_follow_the_wire_format(
    client: TestClient, scripted_chat: Any
) -> None:
    """Every frame is ``event: <name>`` + one JSON ``data:`` line, frames
    separated by blank lines; non-ASCII content is kept verbatim
    (``ensure_ascii=False``)."""
    scripted_chat([[("text", "Grüße aus München")]])
    response = client.post("/api/chat", json={"message": "Hallo"})
    body = response.text

    assert body.startswith("event: meta\ndata: ")
    data_lines = [line for line in body.split("\n") if line.startswith("data: ")]
    assert data_lines, "expected at least one data line"
    for line in data_lines:
        json.loads(line[len("data: ") :])
    assert "Grüße aus München" in body
    frames = parse_sse_frames(body)
    delta_contents = [data["content"] for name, data in frames if name == "delta"]
    assert delta_contents == ["Grüße aus München"]


def test_new_conversation_persists_user_then_assistant_message(
    client: TestClient, scripted_chat: Any
) -> None:
    """The user message is stored before the run and the assistant reply
    after it: the detail view shows both in order (spec 02)."""
    scripted_chat([[("text", "Berlin is the capital of Germany.")]])
    frames = _stream(client, {"message": "What is the capital of Germany?"})
    conversation_id = frames[0][1]["conversation_id"]

    detail = client.get(f"/api/conversations/{conversation_id}").json()
    assert [message["role"] for message in detail["messages"]] == [
        "user",
        "assistant",
    ]
    assert detail["messages"][0]["content"] == "What is the capital of Germany?"
    assert detail["messages"][1]["content"] == "Berlin is the capital of Germany."
    assert set(detail["messages"][0]) == {"id", "role", "content", "created_at"}


def test_conversation_title_is_the_first_message_truncated(
    client: TestClient, scripted_chat: Any
) -> None:
    """A new conversation is titled with its first user message, capped
    at 80 characters (spec 02)."""
    scripted_chat([[("text", "ok")]])
    frames = _stream(client, {"message": "x" * 200})
    assert frames[0][0] == "meta"

    listing = client.get("/api/conversations").json()["conversations"]
    assert len(listing) == 1
    assert listing[0]["title"] == "x" * 80


def test_blank_conversation_id_starts_a_new_conversation(
    client: TestClient, scripted_chat: Any
) -> None:
    """A whitespace-only ``conversation_id`` is normalized to None: the
    request starts a new conversation instead of failing."""
    scripted_chat([[("text", "ok")]])
    frames = _stream(client, {"conversation_id": "   ", "message": "hi"})
    assert frames[0][1]["conversation_id"] not in ("", "   ")


@pytest.mark.parametrize(
    "payload",
    [
        pytest.param({"message": ""}, id="empty-message"),
        pytest.param({"message": "   "}, id="whitespace-message"),
        pytest.param({}, id="missing-message"),
    ],
)
def test_invalid_chat_request_is_plain_json_422(
    client: TestClient, payload: dict[str, Any]
) -> None:
    """Validation errors are raised before the stream starts: a plain
    JSON 422, not an SSE error frame (spec 02)."""
    response = client.post("/api/chat", json=payload)
    assert response.status_code == 422
    assert response.headers["content-type"].startswith("application/json")


def test_unknown_conversation_is_plain_json_404(client: TestClient) -> None:
    """An unknown ``conversation_id`` fails with a plain JSON 404 before
    the stream starts."""
    response = client.post(
        "/api/chat", json={"conversation_id": "no-such-id", "message": "hi"}
    )
    assert response.status_code == 404
    assert response.json() == {"detail": "conversation not found"}
    assert not response.headers["content-type"].startswith("text/event-stream")


def test_tool_call_and_tool_result_frames(
    client: TestClient,
    scripted_chat: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The agent may call a tool: the run emits a ``tool_call`` frame,
    then a ``tool_result`` frame (``type``/``name``/``ok``/``summary``)
    and ends with ``done``. The model is bound with the full five-tool
    set (spec 02 §Tools) on every run."""
    model = scripted_chat(
        [
            [("tool", "list_documents", {})],
            [("text", "There is "), ("text", "nothing ingested.")],
        ]
    )
    monkeypatch.setattr(agent_tools, "embed_query", fake_query_embedder())

    response = client.post("/api/chat", json={"message": "What documents do we have?"})
    assert response.status_code == 200
    frames = parse_sse_frames(response.text)
    names = [name for name, _data in frames]

    assert names[0] == "meta"
    assert names[-1] == "done"
    assert names.index("tool_call") < names.index("tool_result")

    tool_call = next(data for name, data in frames if name == "tool_call")
    # The tool events forward their full payload; ``type`` duplicates the
    # SSE event name (matches the chat.py docstring: tool_call
    # ``{"type", "name"}``, tool_result ``{"type", "name", "ok", "summary"}``).
    assert set(tool_call) == {"type", "name"}
    assert tool_call["name"] == "list_documents"

    tool_result = next(data for name, data in frames if name == "tool_result")
    assert set(tool_result) == {"type", "name", "ok", "summary"}
    assert tool_result["name"] == "list_documents"
    assert tool_result["ok"] is True
    assert tool_result["summary"] == "0 document(s)"

    # The real graph ran two agent rounds (tool call, then the answer).
    assert model.call_index == 2
    assert model.bound_tools == [
        "list_documents",
        "search_documents",
        "create_dashboard",
        "update_dashboard",
        "remove_widget",
    ]


def test_tool_result_json_never_leaks_into_deltas_or_persistence(
    client: TestClient,
    scripted_chat: Any,
) -> None:
    """Regression pin for the fixed ToolMessage leak (M3 report).

    The tools node relays its ``ToolMessage`` (raw tool-result JSON) in
    the ``messages`` stream; before the fix that content leaked into
    ``delta`` events AND the persisted assistant message. Exact repro:
    one tool turn (``list_documents`` -> ``{"documents": []}``) followed
    by a text turn. Pinned now: the tool JSON never appears in the SSE
    stream, deltas carry exactly the model answer, the tool frames keep
    their frozen payloads before ``done``, and the persisted messages are
    the user question then the answer — no tool JSON anywhere.
    """
    answer = "There is nothing ingested."
    scripted_chat(
        [
            [("tool", "list_documents", {})],
            [("text", "There is "), ("text", "nothing ingested.")],
        ]
    )
    response = client.post("/api/chat", json={"message": "What documents do we have?"})
    assert response.status_code == 200

    # The raw tool-result JSON (the leak marker) appears nowhere in the body.
    assert '{"documents": []}' not in response.text

    frames = parse_sse_frames(response.text)
    names = [name for name, _data in frames]
    assert names[0] == "meta"
    assert names[-1] == "done"

    # The tool path still emits its frames unchanged (payloads frozen).
    tool_call = next(data for name, data in frames if name == "tool_call")
    assert tool_call == {"type": "tool_call", "name": "list_documents"}
    tool_result = next(data for name, data in frames if name == "tool_result")
    assert tool_result == {
        "type": "tool_result",
        "name": "list_documents",
        "ok": True,
        "summary": "0 document(s)",
    }
    assert names.index("tool_call") < names.index("tool_result") < len(names) - 1

    # Deltas carry the model answer only — no tool JSON, nothing else.
    deltas = [data["content"] for name, data in frames if name == "delta"]
    assert "".join(deltas) == answer

    # Persistence: user message stored before the run, assistant message
    # exactly the answer (no tool JSON prefix), roles and order intact.
    conversation_id = frames[0][1]["conversation_id"]
    detail = client.get(f"/api/conversations/{conversation_id}").json()
    assert [message["role"] for message in detail["messages"]] == [
        "user",
        "assistant",
    ]
    assert detail["messages"][0]["content"] == "What documents do we have?"
    assert detail["messages"][1]["content"] == answer


def test_search_documents_tool_event(
    client: TestClient,
    scripted_chat: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``search_documents`` runs through the hybrid search path (fake
    query embeddings, no network) and reports its result summary."""
    scripted_chat(
        [
            [("tool", "search_documents", {"query": "revenue"})],
            [("text", "Nothing found.")],
        ]
    )
    monkeypatch.setattr(agent_tools, "embed_query", fake_query_embedder())

    response = client.post("/api/chat", json={"message": "Any revenue notes?"})
    assert response.status_code == 200
    frames = parse_sse_frames(response.text)
    tool_call = next(data for name, data in frames if name == "tool_call")
    assert tool_call["name"] == "search_documents"
    tool_result = next(data for name, data in frames if name == "tool_result")
    assert tool_result["name"] == "search_documents"
    assert tool_result["ok"] is True
    # Empty store: no chunks and no extraction matches.
    assert tool_result["summary"] == "0 chunk(s), 0 extraction match(es)"


def test_create_dashboard_tool_emits_dashboard_sse_event(
    client: TestClient,
    scripted_chat: Any,
) -> None:
    """A dashboard tool call relays the custom ``dashboard`` SSE event
    (spec 02, M4): ``{"type": "dashboard", "action": "created",
    "dashboard": <full view>}`` alongside the ``tool_call``/``tool_result``
    frames, and the dashboard is persisted (visible via the REST list).

    The streamed view carries the ``conversation_id`` of the running
    chat (M4 scoping): the dashboard is tied to its conversation."""
    widgets = [
        {
            "type": "bar",
            "title": "Sales per month",
            "data": [{"label": "Jan", "value": 120}],
        },
        {"type": "kpi", "title": "Q1 total", "data": [{"value": 120}]},
    ]
    scripted_chat(
        [
            [
                (
                    "tool",
                    "create_dashboard",
                    {"title": "Sales dashboard", "widgets": widgets},
                )
            ],
            [("text", "Built the dashboard.")],
        ]
    )
    response = client.post("/api/chat", json={"message": "Build me a sales dashboard"})
    assert response.status_code == 200

    frames = parse_sse_frames(response.text)
    names = [name for name, _data in frames]
    assert names[0] == "meta"
    assert names[-1] == "done"

    tool_call = next(data for name, data in frames if name == "tool_call")
    assert tool_call == {"type": "tool_call", "name": "create_dashboard"}
    tool_result = next(data for name, data in frames if name == "tool_result")
    assert tool_result["name"] == "create_dashboard"
    assert tool_result["ok"] is True
    # The dashboard event follows the successful tool result.
    assert names.index("tool_result") < names.index("dashboard") < len(names) - 1

    dashboard_frames = [data for name, data in frames if name == "dashboard"]
    assert len(dashboard_frames) == 1
    event = dashboard_frames[0]
    assert set(event) == {"type", "action", "dashboard"}
    assert event["action"] == "created"
    view = event["dashboard"]
    assert set(view) == {
        "id",
        "title",
        "conversation_id",
        "widgets",
        "created_at",
        "updated_at",
    }
    assert view["title"] == "Sales dashboard"
    # M4 scoping: the SSE view carries the running conversation's id.
    conversation_id = frames[0][1]["conversation_id"]
    assert view["conversation_id"] == conversation_id
    assert [widget["title"] for widget in view["widgets"]] == [
        "Sales per month",
        "Q1 total",
    ]
    for widget in view["widgets"]:
        assert set(widget) == {"id", "type", "title", "data", "config"}

    # Persistence: the same dashboard is served by the REST list — and
    # only by the scoped list of ITS conversation.
    listing = client.get("/api/dashboards").json()["dashboards"]
    assert len(listing) == 1
    assert listing[0]["id"] == view["id"]
    assert listing[0]["conversation_id"] == conversation_id
    scoped = client.get(
        "/api/dashboards", params={"conversation_id": conversation_id}
    ).json()["dashboards"]
    assert [item["id"] for item in scoped] == [view["id"]]


def test_update_dashboard_tool_emits_updated_dashboard_event(
    client: TestClient,
    scripted_chat: Any,
    isolated_app: Path,
) -> None:
    """Updating an existing dashboard through the graph relays the
    ``dashboard`` SSE event with ``action: "updated"`` and the full
    replacement view (spec 02, M4 event contract).

    M4 scoping: the dashboard belongs to the chat conversation (seeded
    with a known id, scoped at creation) — the in-graph tool only
    accepts dashboards of the current conversation."""
    conversation_id = str(uuid.uuid4())
    seed_conversation(isolated_app, conversation_id)
    created_response = client.post(
        "/api/dashboards",
        json={
            "title": "Sales",
            "widgets": [
                {
                    "type": "bar",
                    "title": "Sales per month",
                    "data": [{"label": "Jan", "value": 120}],
                }
            ],
            "conversation_id": conversation_id,
        },
    )
    assert created_response.status_code == 201, created_response.text
    created = created_response.json()
    assert created["conversation_id"] == conversation_id
    scripted_chat(
        [
            [
                (
                    "tool",
                    "update_dashboard",
                    {
                        "dashboard_id": created["id"],
                        "widgets": [
                            {
                                "type": "line",
                                "title": "Trend",
                                "data": [{"label": "Jan", "value": 1}],
                            }
                        ],
                    },
                )
            ],
            [("text", "Updated the dashboard.")],
        ]
    )

    response = client.post(
        "/api/chat",
        json={"conversation_id": conversation_id, "message": "Update the dashboard"},
    )
    assert response.status_code == 200

    frames = parse_sse_frames(response.text)
    names = [name for name, _data in frames]
    assert names[-1] == "done"
    dashboard_frames = [data for name, data in frames if name == "dashboard"]
    assert len(dashboard_frames) == 1
    event = dashboard_frames[0]
    assert set(event) == {"type", "action", "dashboard"}
    assert event["action"] == "updated"
    view = event["dashboard"]
    assert view["id"] == created["id"]
    assert view["conversation_id"] == conversation_id
    assert view["title"] == "Sales"  # title untouched by a widgets update
    assert [widget["title"] for widget in view["widgets"]] == ["Trend"]


def test_remove_widget_tool_emits_widget_removed_dashboard_event(
    client: TestClient,
    scripted_chat: Any,
    isolated_app: Path,
) -> None:
    """Removing one widget through the graph relays the ``dashboard``
    SSE event with ``action: "widget_removed"``; the view carries the
    remaining widget (spec 02, M4 event contract).

    M4 scoping: the dashboard belongs to the chat conversation, so the
    in-graph tool accepts its id."""
    conversation_id = str(uuid.uuid4())
    seed_conversation(isolated_app, conversation_id)
    created_response = client.post(
        "/api/dashboards",
        json={
            "title": "Ordering",
            "widgets": [
                {"type": "bar", "title": "First", "data": [{"value": 1}]},
                {"type": "kpi", "title": "Second", "data": [{"value": 2}]},
            ],
            "conversation_id": conversation_id,
        },
    )
    assert created_response.status_code == 201, created_response.text
    created = created_response.json()
    assert created["conversation_id"] == conversation_id
    widget_ids = [widget["id"] for widget in created["widgets"]]
    scripted_chat(
        [
            [
                (
                    "tool",
                    "remove_widget",
                    {"dashboard_id": created["id"], "widget_id": widget_ids[0]},
                )
            ],
            [("text", "Removed the first widget.")],
        ]
    )

    response = client.post(
        "/api/chat",
        json={
            "conversation_id": conversation_id,
            "message": "Remove the first widget",
        },
    )
    assert response.status_code == 200

    frames = parse_sse_frames(response.text)
    names = [name for name, _data in frames]
    assert names[-1] == "done"
    dashboard_frames = [data for name, data in frames if name == "dashboard"]
    assert len(dashboard_frames) == 1
    event = dashboard_frames[0]
    assert set(event) == {"type", "action", "dashboard"}
    assert event["action"] == "widget_removed"
    view = event["dashboard"]
    assert view["id"] == created["id"]
    assert view["conversation_id"] == conversation_id
    assert [widget["id"] for widget in view["widgets"]] == [widget_ids[1]]


def test_dashboard_created_in_one_conversation_is_invisible_in_another(
    client: TestClient,
    scripted_chat: Any,
    isolated_app: Path,
) -> None:
    """The M4 bug fix end to end: a dashboard built in conversation A
    does NOT leak into conversation B — B's scoped list is empty even
    though the unscoped list still shows it (the legacy view stays
    unchanged)."""
    conversation_a = str(uuid.uuid4())
    conversation_b = str(uuid.uuid4())
    seed_conversation(isolated_app, conversation_a)
    seed_conversation(isolated_app, conversation_b)
    scripted_chat(
        [
            [
                (
                    "tool",
                    "create_dashboard",
                    {
                        "title": "A only",
                        "widgets": [
                            {"type": "bar", "title": "A widget", "data": [{"value": 1}]}
                        ],
                    },
                )
            ],
            [("text", "Built it.")],
        ]
    )

    response_a = client.post(
        "/api/chat",
        json={"conversation_id": conversation_a, "message": "Build a dashboard"},
    )
    assert response_a.status_code == 200
    frames_a = parse_sse_frames(response_a.text)
    dashboard_frame = next(data for name, data in frames_a if name == "dashboard")
    created_id = dashboard_frame["dashboard"]["id"]
    assert dashboard_frame["dashboard"]["conversation_id"] == conversation_a

    # Conversation B: its scoped list does NOT contain A's dashboard.
    scoped_b = client.get(
        "/api/dashboards", params={"conversation_id": conversation_b}
    ).json()["dashboards"]
    assert scoped_b == []
    # A scoped view still sees its own dashboard; the unscoped list
    # (legacy view) shows it too.
    scoped_a = client.get(
        "/api/dashboards", params={"conversation_id": conversation_a}
    ).json()["dashboards"]
    assert [item["id"] for item in scoped_a] == [created_id]
    unscoped = client.get("/api/dashboards").json()["dashboards"]
    assert [item["id"] for item in unscoped] == [created_id]


def test_invalid_widget_tool_call_streams_error_result_without_dashboard_event(
    client: TestClient,
    scripted_chat: Any,
) -> None:
    """An invalid widget fails gracefully through the graph: the tool
    result carries ``ok: false`` with the per-widget reason, no
    ``dashboard`` event is emitted and nothing is persisted (spec 02:
    invalid widget ⇒ visible error, no crash)."""
    scripted_chat(
        [
            [
                (
                    "tool",
                    "create_dashboard",
                    {
                        "title": "Bad dashboard",
                        "widgets": [{"type": "scatter", "title": "T", "data": []}],
                    },
                )
            ],
            [("text", "Sorry, the widget was invalid.")],
        ]
    )
    response = client.post("/api/chat", json={"message": "Build a dashboard"})
    assert response.status_code == 200

    frames = parse_sse_frames(response.text)
    names = [name for name, _data in frames]
    assert names[-1] == "done"
    assert "dashboard" not in names

    tool_result = next(data for name, data in frames if name == "tool_result")
    assert tool_result["name"] == "create_dashboard"
    assert tool_result["ok"] is False

    assert client.get("/api/dashboards").json()["dashboards"] == []


def test_model_failure_streams_error_event_without_done(
    client: TestClient, scripted_chat: Any
) -> None:
    """A failing model run ends the stream with a single ``error`` frame
    (no ``done``); the user message is still persisted, the assistant
    message never is (spec 02: assistant message only after success)."""
    scripted_chat([[("boom", "model exploded")]])
    response = client.post("/api/chat", json={"message": "hi"})
    assert response.status_code == 200

    frames = parse_sse_frames(response.text)
    names = [name for name, _data in frames]
    assert names[0] == "meta"
    assert names[-1] == "error"
    error = frames[-1][1]
    assert set(error) == {"message"}
    assert error["message"] == "model exploded"

    conversation_id = frames[0][1]["conversation_id"]
    detail = client.get(f"/api/conversations/{conversation_id}").json()
    assert [message["role"] for message in detail["messages"]] == ["user"]


def test_keep_alive_comment_while_the_stream_is_idle(
    client: TestClient,
    scripted_chat: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """While no frame is ready, the relay emits ``: keep-alive`` comment
    lines (spec 02: keep-alive at least every 15 s). The interval is
    patched down so the test stays fast; a slow model turn guarantees at
    least one comment before the first delta."""
    import app.api.chat as chat_api

    monkeypatch.setattr(chat_api, "_KEEP_ALIVE_SECONDS", 0.01)
    scripted_chat([[("sleep", 0.3), ("text", "late answer")]])

    response = client.post("/api/chat", json={"message": "hi"})
    assert response.status_code == 200
    assert ": keep-alive" in response.text
    frames = parse_sse_frames(response.text)
    assert [name for name, _ in frames][0] == "meta"
    assert [name for name, _ in frames][-1] == "done"
