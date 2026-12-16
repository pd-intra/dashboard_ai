"""SSE chat endpoint (spec 02 §Agent: LangGraph ``astream`` relayed as SSE).

The endpoint answers ``POST /api/chat`` with a ``text/event-stream``.
Named events (JSON payloads, frozen wire contract):

- ``meta`` ``{"conversation_id"}`` — ALWAYS the first event;
- ``delta`` ``{"content"}`` — streamed model text; only the ``agent``
  node's output is relayed, so tool results never leak as assistant text;
- ``tool_call`` ``{"type", "name"}`` — the agent started a tool
  (``list_documents`` / ``search_documents`` / ``create_dashboard`` /
  ``update_dashboard`` / ``remove_widget``);
- ``tool_result`` ``{"type", "name", "ok", "summary"}`` — the tool
  finished; ``type`` duplicates the SSE event name in both tool payloads;
- ``dashboard`` ``{"type", "action", "dashboard"}`` — a dashboard tool
  changed the dashboard (M4): ``action`` is ``created`` | ``updated`` |
  ``widget_removed`` and ``dashboard`` is the full frozen
  ``DashboardView`` payload (spec 02 §Widget contract);
- ``error`` ``{"message"}`` — the run failed; the stream ends after it;
- ``done`` ``{}`` — the run completed successfully.

While the stream is idle, ``: keep-alive`` comment lines are sent at
least every 15 s. A client disconnect aborts the run gracefully: the
agent task is cancelled and no assistant message is persisted.

Request validation (empty message, unknown conversation id) happens
before the stream starts, so those errors are plain JSON 4xx responses.
"""

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from typing import Any, Final, Literal, cast

from fastapi import APIRouter
from fastapi.responses import StreamingResponse
from langchain_core.messages import AIMessageChunk, HumanMessage
from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

from app import schemas
from app.agent.graph import build_agent_graph
from app.agent.state import ChatState
from app.config import settings
from app.services import conversations as conversation_service

logger = logging.getLogger(__name__)

router = APIRouter(tags=["chat"])

# Keep-alive comment interval while idle. The contract requires a
# keep-alive at least every 15 s; 10 s leaves scheduling margin.
_KEEP_ALIVE_SECONDS = 10.0

# Stream modes passed to ``graph.astream``: model token chunks plus the
# tools' custom events. Typed as literals so the astream overloads match.
_STREAM_MODES: Final[list[Literal["messages", "custom"]]] = ["messages", "custom"]

# Graph node whose model output is the assistant answer. Must match the
# ``add_node("agent", ...)`` name in ``app/agent/graph.py``: only this
# node's chunks are model text. The ``tools`` node relays ``ToolMessage``
# results (raw tool output) that must never stream as ``delta``.
_AGENT_NODE: Final[str] = "agent"

# SSE end-of-stream sentinel pushed by the run task.
_END = None


def _format_event(name: str, data: dict[str, Any]) -> str:
    """One SSE frame: named event + JSON data (UTF-8, non-ASCII kept)."""
    return f"event: {name}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def _chunk_text(chunk: AIMessageChunk) -> str:
    """Text of a streamed model chunk (plain string or content blocks)."""
    content = chunk.content
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            if isinstance(block, str):
                parts.append(block)
            elif isinstance(block, dict) and block.get("type") == "text":
                parts.append(str(block.get("text", "")))
        return "".join(parts)
    return ""


async def _run_agent(
    conversation_id: str,
    message: str,
    queue: asyncio.Queue[str | None],
) -> None:
    """Run the agent graph, pushing SSE frames into the queue.

    The checkpointer connection is owned by this run (one streamed
    request): ``thread_id`` = conversation id gives resume after refresh
    and restart. The run always ends by pushing the ``None`` sentinel —
    after ``done`` (success) or after ``error`` (failure). On
    cancellation (client disconnect) it aborts gracefully: no assistant
    message is persisted.
    """
    try:
        async with AsyncSqliteSaver.from_conn_string(
            str(settings.checkpoints_db_path)
        ) as saver:
            await saver.setup()
            graph = build_agent_graph(checkpointer=saver)
            config: RunnableConfig = {"configurable": {"thread_id": conversation_id}}
            # Annotated as ChatState so the message list checks against
            # the ``list[AnyMessage]`` reducer field (list invariance).
            graph_input: ChatState = {"messages": [HumanMessage(content=message)]}
            content_parts: list[str] = []
            async for event in graph.astream(
                graph_input,
                config,
                stream_mode=_STREAM_MODES,
            ):
                # With multiple stream modes LangGraph yields
                # ``(mode, payload)`` tuples at runtime; the stubs type
                # the element loosely (a union including bare dicts),
                # so normalize through a cast.
                mode, payload = cast("tuple[str, Any]", event)
                if mode == "messages":
                    chunk, metadata = payload
                    # Only the agent node's model text is the assistant
                    # answer. The tools node relays ToolMessage chunks
                    # (raw tool output) in the same stream; without this
                    # guard their content would leak into delta events and
                    # the persisted assistant message.
                    if (
                        isinstance(metadata, dict)
                        and metadata.get("langgraph_node") == _AGENT_NODE
                    ):
                        text = _chunk_text(chunk)
                        if text:
                            content_parts.append(text)
                            queue.put_nowait(_format_event("delta", {"content": text}))
                elif isinstance(payload, dict) and "type" in payload:
                    # Custom events emitted by the tools (tool_call /
                    # tool_result / dashboard); anything else is ignored.
                    queue.put_nowait(_format_event(str(payload["type"]), payload))
            full_content = "".join(content_parts).strip()
            if full_content:
                await conversation_service.save_assistant_message(
                    conversation_id, full_content
                )
            queue.put_nowait(_format_event("done", {}))
    except Exception as exc:
        # CancelledError is a BaseException: a disconnect propagates
        # through here untouched (graceful abort), everything else
        # becomes an error event and ends the stream.
        logger.exception("Chat run failed (conversation %s)", conversation_id)
        queue.put_nowait(
            _format_event("error", {"message": str(exc) or type(exc).__name__})
        )
    finally:
        queue.put_nowait(_END)


async def _event_stream(conversation_id: str, message: str) -> AsyncIterator[str]:
    """Relay the agent run as SSE frames, with keep-alive while idle."""
    queue: asyncio.Queue[str | None] = asyncio.Queue()
    task = asyncio.create_task(_run_agent(conversation_id, message, queue))
    try:
        yield _format_event("meta", {"conversation_id": conversation_id})
        while True:
            try:
                frame = await asyncio.wait_for(queue.get(), timeout=_KEEP_ALIVE_SECONDS)
            except TimeoutError:
                if task.done():
                    # The finished run always ended with the sentinel;
                    # drain whatever it queued before it (an item may
                    # have arrived while the timeout fired).
                    while not queue.empty():
                        frame = queue.get_nowait()
                        if frame is None:
                            return
                        yield frame
                    return
                yield ": keep-alive\n\n"
                continue
            if frame is None:
                return
            yield frame
    finally:
        # Client disconnect closes the generator here: cancel the run
        # gracefully (no assistant message is persisted) and wait for
        # the cancellation to settle (checkpointer connection closed).
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@router.post("/chat")
async def chat(payload: schemas.ChatRequest) -> StreamingResponse:
    """Send a user message; the agent reply streams back as SSE.

    ``conversation_id`` ``null``/absent starts a new conversation (its id
    comes back in the first ``meta`` event); a known id resumes it with
    the persisted history (checkpointer). The user message is persisted
    before the run starts; the assistant message only after success.
    """
    conversation_id = await conversation_service.prepare_conversation(
        payload.conversation_id, payload.message
    )
    return StreamingResponse(
        _event_stream(conversation_id, payload.message),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )
