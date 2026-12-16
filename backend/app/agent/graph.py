"""LangGraph chat agent graph (spec 02 §Agent).

Graph shape (spec 02, frozen):

- ``agent`` node: chat model call with ``bind_tools([...])``. The model is
  fetched from the LLM registry **on every run** (never at import time),
  so a settings change takes effect on the next message.
- ``tools`` node: ``ToolNode`` (parallel execution + error handling).
- conditional edge ``should_continue``: ``tool_calls`` -> ``tools`` ->
  ``agent``, otherwise ``END``.

The checkpointer (``AsyncSqliteSaver``, keyed by ``thread_id`` =
conversation id) is injected by the caller (``app/api/chat.py``): it owns
the connection lifetime, which spans exactly one streamed request.
"""

from typing import Any, Final

from langchain_core.messages import SystemMessage
from langgraph.checkpoint.base import BaseCheckpointSaver
from langgraph.graph import END, StateGraph
from langgraph.graph.state import CompiledStateGraph
from langgraph.prebuilt import ToolNode

from app.agent.prompts import SYSTEM_PROMPT
from app.agent.state import ChatState
from app.agent.tools import TOOLS
from app.llm.factory import build_chat_model
from app.llm.registry import llm_registry

# Name of the agent node in the compiled graph. ``app/api/chat.py`` matches
# streamed chunks against it (``metadata["langgraph_node"]``), so the name
# is shared through this constant instead of duplicated string literals.
AGENT_NODE: Final[str] = "agent"


async def _agent_node(state: ChatState) -> dict[str, Any]:
    """Call the chat model with the tools bound (registry fetched per run)."""
    model = build_chat_model(llm_registry.config)
    model_with_tools = model.bind_tools(TOOLS)
    messages = [SystemMessage(content=SYSTEM_PROMPT), *state["messages"]]
    response = await model_with_tools.ainvoke(messages)
    return {"messages": [response]}


def _should_continue(state: ChatState) -> str:
    """Route to the tools node when the last message carries tool calls."""
    last = state["messages"][-1]
    if getattr(last, "tool_calls", None):
        return "tools"
    return END


def build_agent_graph(
    checkpointer: BaseCheckpointSaver[str],
) -> CompiledStateGraph[ChatState, None, ChatState, ChatState]:
    """Compile the chat agent graph around the given checkpointer.

    The generic parameters follow the ``StateGraph`` defaults: no run
    context (``None``), graph state in and out (``ChatState``).
    """
    workflow = StateGraph(ChatState)
    workflow.add_node(AGENT_NODE, _agent_node)
    # handle_tool_errors=True: a failing tool comes back to the model as
    # an error message instead of killing the run (the tools themselves
    # also guard their internals and return structured error payloads).
    workflow.add_node("tools", ToolNode(TOOLS, handle_tool_errors=True))
    workflow.add_edge("__start__", AGENT_NODE)
    workflow.add_conditional_edges(
        AGENT_NODE, _should_continue, {"tools": "tools", END: END}
    )
    workflow.add_edge("tools", AGENT_NODE)
    return workflow.compile(checkpointer=checkpointer)
