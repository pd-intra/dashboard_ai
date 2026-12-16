"""Checkpointer resume tests (spec 02 §Agent: resume after refresh).

``thread_id`` = conversation id gives the LangGraph run its memory: a
follow-up message in the same conversation sees the previous turns, two
conversations stay isolated, and the checkpoint state lives in
``<data_dir>/checkpoints.db`` (per-test temporary directory, never the
repo ``data/``).

The model is the deterministic ``ScriptedChatModel`` (``scripted_chat``
fixture); no real LLM is contacted.
"""

import json
from pathlib import Path
from typing import Any

from app.config import settings
from conftest import ScriptedChatModel
from fastapi.testclient import TestClient
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage

TWO_TURN_SCRIPT: list[list[tuple[Any, ...]]] = [
    [("text", "First answer.")],
    [("text", "Second answer.")],
]


def _post_chat(
    client: TestClient, message: str, conversation_id: str | None = None
) -> str:
    """POST one chat message; return the ``meta`` conversation id."""
    payload: dict[str, Any] = {"message": message}
    if conversation_id is not None:
        payload["conversation_id"] = conversation_id
    response = client.post("/api/chat", json=payload)
    assert response.status_code == 200
    first_line = response.text.splitlines()[0]
    assert first_line == "event: meta"
    meta = json.loads(response.text.splitlines()[1].removeprefix("data: "))
    return str(meta["conversation_id"])


def _conversation_texts(messages: list[BaseMessage]) -> list[tuple[str, str]]:
    """``(role, content)`` pairs of a recorded message list."""
    return [(message.type, str(message.content)) for message in messages]


def test_same_conversation_resumes_with_history(
    client: TestClient, scripted_chat: Any
) -> None:
    """A follow-up message in the same conversation sees the earlier
    turns: the model receives the previous user message and the
    previous assistant reply alongside the new one."""
    model = scripted_chat(TWO_TURN_SCRIPT)

    conversation_id = _post_chat(client, "first question")
    _post_chat(client, "second question", conversation_id)

    assert model.call_index == 2
    second_call = model.recorded[1]
    assert _conversation_texts(second_call) == [
        ("system", second_call[0].content),  # system prompt (frozen)
        ("human", "first question"),
        ("ai", "First answer."),
        ("human", "second question"),
    ]


def test_checkpoints_database_lives_under_data_dir(
    client: TestClient, scripted_chat: Any, isolated_app: Path
) -> None:
    """The checkpointer file is ``<data_dir>/checkpoints.db`` — the
    per-test temporary directory, never the repo ``data/``."""
    scripted_chat(TWO_TURN_SCRIPT)

    _post_chat(client, "first question")

    assert settings.checkpoints_db_path == isolated_app / "checkpoints.db"
    assert settings.checkpoints_db_path.exists()
    assert settings.checkpoints_db_path.stat().st_size > 0


def test_different_conversations_do_not_share_history(
    client: TestClient, scripted_chat: Any
) -> None:
    """Two conversations with different ids are isolated: the second
    conversation's model call carries only its own message, not the
    history of the first one."""
    model = scripted_chat(TWO_TURN_SCRIPT)

    first_id = _post_chat(client, "question in conversation one")
    _post_chat(client, "question in conversation two", None)
    _post_chat(client, "another question", first_id)

    # Three runs: conversation one (turn 0), conversation two (turn 1),
    # conversation one again (turn 2, script repeats the last entry).
    assert model.call_index == 3
    second_call = _conversation_texts(model.recorded[1])
    assert second_call[0][0] == "system"
    assert ("human", "question in conversation two") in second_call
    assert ("human", "question in conversation one") not in second_call
    assert ("ai", "First answer.") not in second_call


def test_resume_survives_checkpointer_reopen(
    client: TestClient, scripted_chat: Any
) -> None:
    """Each request owns a fresh ``AsyncSqliteSaver`` connection (the
    run closes it afterwards); the history of conversation one is
    still there on the next request — resume across request lifetimes,
    i.e. after a browser refresh."""
    model = scripted_chat(
        [
            [("text", "Answer one.")],
            [("text", "Answer two.")],
            [("text", "Answer three.")],
        ]
    )

    conversation_id = _post_chat(client, "remember this")
    _post_chat(client, "unrelated", None)  # a different thread in between
    _post_chat(client, "what did I ask first?", conversation_id)

    assert model.call_index == 3
    third_call = _conversation_texts(model.recorded[2])
    assert ("human", "remember this") in third_call
    assert ("ai", "Answer one.") in third_call
    assert ("human", "unrelated") not in third_call


def test_recorded_history_uses_real_message_types(
    client: TestClient, scripted_chat: Any
) -> None:
    """Sanity guard on the fake: the recorded turns are LangChain
    message objects (system prompt first, human next)."""
    model: ScriptedChatModel = scripted_chat([[("text", "ok")]])

    _post_chat(client, "hello")

    first_call = model.recorded[0]
    assert isinstance(first_call[0], BaseMessage)
    assert first_call[0].type == "system"
    assert isinstance(first_call[1], HumanMessage)
    assert first_call[1].content == "hello"
    assert not any(isinstance(message, AIMessage) for message in first_call)
