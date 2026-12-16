"""Full-journey integration test (roadmap M5 validation criterion:
« full journey without crash »).

ONE test drives the whole product flow through the real application —
real FastAPI routes, the real LangGraph agent graph (with its SQLite
checkpointer), the real ingestion pipeline and the real SQLAlchemy /
SQLite persistence. Only the heavy external seams are faked:

- the agent LLM: ``scripted_chat`` (deterministic turn script, no
  network) plus conftest's canned structuring fake;
- embeddings: deterministic fakes at both seams (``indexing`` for
  ingestion, ``agent_tools.embed_query`` for the query side);
- OCR / extractor pool: conftest's ``fast_pipeline`` stubs.

Journey (spec 01 -> spec 02 -> spec 03):

1. upload a PDF -> 201, the pipeline ingests it to ``ready``;
2. chat: the agent calls ``list_documents`` and ``create_dashboard`` —
   SSE contract holds end to end (``meta`` first, tool frames and the
   ``dashboard`` event in between, deltas, ``done`` last, no ``error``);
3. REST state: document, conversation (title + persisted messages) and
   the conversation-scoped dashboard are all served;
4. simulated restart: a fresh TestClient (fresh lifespan) on the SAME
   database file serves the identical state — Z-suffixed UTC timestamps
   included (spec 03 §API) — and the conversation resumes its thread.
"""

from pathlib import Path
from typing import Any

import pytest
from app.agent import tools as agent_tools
from app.ingestion import indexing
from app.main import app
from fastapi.testclient import TestClient
from helpers import (
    fake_embeddings,
    fake_query_embedder,
    make_text_pdf,
    parse_sse_frames,
    upload_files,
    wait_for_status,
)

WIDGETS: list[dict[str, Any]] = [
    {
        "type": "bar",
        "title": "Revenue per month",
        "data": [
            {"label": "Jan", "value": 120},
            {"label": "Feb", "value": 200},
        ],
    },
    {"type": "kpi", "title": "Q1 total", "data": [{"value": 320}]},
]

USER_MESSAGE = "Summarize our revenue documents"
ASSISTANT_ANSWER = "Dashboard created."


def test_full_journey_upload_chat_dashboard_restart_never_crashes(
    client: TestClient,
    isolated_app: Path,
    scripted_chat: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Upload -> ingest -> chat with tools -> REST state -> restart ->
    restore + resume, every step answering without a crash."""
    db_path = isolated_app / "app.db"

    # Deterministic embeddings BEFORE ingestion so the indexing step and
    # the later query stay off the network.
    monkeypatch.setattr(
        indexing, "build_embeddings", lambda config: fake_embeddings()
    )
    monkeypatch.setattr(agent_tools, "embed_query", fake_query_embedder())

    # -- 1. Upload (spec 01): accepted with pending, then ingested.
    uploaded = upload_files(
        client,
        [
            (
                "quarterly.pdf",
                make_text_pdf("Revenue by month: January 120, February 200."),
            )
        ],
    )
    assert uploaded.status_code == 201
    body = uploaded.json()
    assert body["rejected"] == []
    document = body["documents"][0]
    document_id = document["id"]
    assert document["status"] == "pending"

    row = wait_for_status(db_path, document_id, "ready")
    assert row["error"] is None

    # -- 2. Chat (spec 02): list documents, build a dashboard, answer.
    scripted_chat(
        [
            [("tool", "list_documents", {})],
            [
                (
                    "tool",
                    "create_dashboard",
                    {"title": "Revenue dashboard", "widgets": WIDGETS},
                )
            ],
            [("text", ASSISTANT_ANSWER)],
        ]
    )
    response = client.post("/api/chat", json={"message": USER_MESSAGE})
    assert response.status_code == 200
    frames = parse_sse_frames(response.text)
    names = [name for name, _data in frames]

    assert names[0] == "meta"
    assert names[-1] == "done"
    assert "error" not in names
    conversation_id = frames[0][1]["conversation_id"]

    tool_calls = [data["name"] for name, data in frames if name == "tool_call"]
    assert tool_calls == ["list_documents", "create_dashboard"]
    results = {
        data["name"]: data for name, data in frames if name == "tool_result"
    }
    assert results["list_documents"]["ok"] is True
    assert results["list_documents"]["summary"] == "1 document(s)"
    assert results["create_dashboard"]["ok"] is True

    dashboard_event = next(
        data for name, data in frames if name == "dashboard"
    )
    assert dashboard_event["action"] == "created"
    assert dashboard_event["dashboard"]["conversation_id"] == conversation_id
    dashboard_id = dashboard_event["dashboard"]["id"]

    deltas = "".join(
        data["content"] for name, data in frames if name == "delta"
    )
    assert deltas == ASSISTANT_ANSWER

    # -- 3. REST state after the journey (same process).
    documents = client.get("/api/documents").json()["documents"]
    assert [doc["id"] for doc in documents] == [document_id]
    assert documents[0]["status"] == "ready"

    conversations = client.get("/api/conversations").json()["conversations"]
    assert [conv["id"] for conv in conversations] == [conversation_id]
    assert conversations[0]["title"] == USER_MESSAGE

    detail = client.get(f"/api/conversations/{conversation_id}").json()
    assert [(msg["role"], msg["content"]) for msg in detail["messages"]] == [
        ("user", USER_MESSAGE),
        ("assistant", ASSISTANT_ANSWER),
    ]

    boards = client.get(
        "/api/dashboards", params={"conversation_id": conversation_id}
    ).json()["dashboards"]
    assert [board["id"] for board in boards] == [dashboard_id]
    assert boards[0]["title"] == "Revenue dashboard"

    # -- 4. Simulated restart: a fresh lifespan on the SAME database file
    #    (every lifespan function is idempotent; the SQLite checkpointer
    #    persists the agent thread, the service layer persists the rows).
    with TestClient(app) as restarted:
        assert restarted.get("/api/health").json() == {"status": "ok"}

        restored_docs = restarted.get("/api/documents").json()["documents"]
        assert [doc["id"] for doc in restored_docs] == [document_id]
        assert restored_docs[0]["status"] == "ready"

        restored_convs = (
            restarted.get("/api/conversations").json()["conversations"]
        )
        assert [conv["id"] for conv in restored_convs] == [conversation_id]

        restored_detail = (
            restarted.get(f"/api/conversations/{conversation_id}").json()
        )
        assert [
            (msg["role"], msg["content"]) for msg in restored_detail["messages"]
        ] == [
            ("user", USER_MESSAGE),
            ("assistant", ASSISTANT_ANSWER),
        ]

        restored_boards = restarted.get(
            "/api/dashboards", params={"conversation_id": conversation_id}
        ).json()["dashboards"]
        assert [board["id"] for board in restored_boards] == [dashboard_id]
        assert [
            widget["title"] for widget in restored_boards[0]["widgets"]
        ] == ["Revenue per month", "Q1 total"]

        # Timestamps survive the restart as Z-suffixed UTC instants
        # (spec 03 §API wire contract).
        for view in (
            restored_docs[0],
            restored_convs[0],
            restored_boards[0],
            restored_detail,
        ):
            for key in ("created_at", "updated_at"):
                assert view[key].endswith("Z"), f"{key}: {view[key]!r}"
        for message in restored_detail["messages"]:
            assert message["created_at"].endswith("Z")

        # The conversation resumes its thread across the restart: the
        # follow-up keeps the same conversation_id and appends to the
        # persisted history.
        scripted_chat([[("text", "Welcome back.")]])
        follow_up = restarted.post(
            "/api/chat",
            json={"conversation_id": conversation_id, "message": "Thanks!"},
        )
        assert follow_up.status_code == 200
        follow_frames = parse_sse_frames(follow_up.text)
        assert follow_frames[0][1]["conversation_id"] == conversation_id
        assert follow_frames[-1][0] == "done"

        resumed = (
            restarted.get(f"/api/conversations/{conversation_id}").json()
        )
        assert [
            (msg["role"], msg["content"]) for msg in resumed["messages"]
        ] == [
            ("user", USER_MESSAGE),
            ("assistant", ASSISTANT_ANSWER),
            ("user", "Thanks!"),
            ("assistant", "Welcome back."),
        ]
