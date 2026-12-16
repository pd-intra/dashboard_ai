"""Chat graph state (spec 02).

M3 carries the plain message list (LangGraph's prebuilt ``MessagesState``,
which adds the ``add_messages`` reducer). M4 (dashboards/widgets) will
extend this state; nothing else depends on its shape yet.
"""

from langgraph.graph import MessagesState


class ChatState(MessagesState):
    """State of the LangGraph chat agent graph."""
