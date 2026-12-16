"""Conversation service: listing, detail and message persistence (spec 02).

A conversation id doubles as the LangGraph checkpointer ``thread_id``, so
the agent resumes the same state across runs and restarts. The user
message is persisted *before* the agent run; the assistant message only
after a successful run (never on error).
"""

import logging
import uuid

from fastapi import HTTPException
from sqlalchemy import select

from app import db, schemas
from app.models import Conversation, Message, utcnow

logger = logging.getLogger(__name__)

# Title = first user message, truncated (spec 02: ~80 chars).
TITLE_MAX_CHARS = 80


def _title_from(message: str) -> str:
    """Conversation title: the first user message, truncated to ~80 chars."""
    return message.strip()[:TITLE_MAX_CHARS]


async def list_conversations() -> list[Conversation]:
    """All conversations, most recent activity first."""
    async with db.session_factory() as session:
        result = await session.execute(
            select(Conversation).order_by(Conversation.updated_at.desc())
        )
        return list(result.scalars())


async def get_conversation_with_messages(
    conversation_id: str,
) -> tuple[Conversation, list[Message]] | None:
    """Conversation plus its messages (asc by created_at), or ``None``."""
    async with db.session_factory() as session:
        conversation = await session.get(Conversation, conversation_id)
        if conversation is None:
            return None
        result = await session.execute(
            select(Message)
            .where(Message.conversation_id == conversation_id)
            .order_by(Message.created_at)
        )
        messages = list(result.scalars())
    return conversation, messages


async def prepare_conversation(conversation_id: str | None, message: str) -> str:
    """Resolve or create the conversation and persist the user message.

    ``conversation_id`` ``None`` starts a new conversation (title from the
    first user message); a known id resumes it. An unknown id raises 404.
    Returns the conversation id (the checkpointer ``thread_id``).
    """
    async with db.session_factory() as session:
        if conversation_id is None:
            conversation = Conversation(
                id=str(uuid.uuid4()), title=_title_from(message)
            )
            session.add(conversation)
        else:
            existing = await session.get(Conversation, conversation_id)
            if existing is None:
                raise HTTPException(status_code=404, detail="conversation not found")
            conversation = existing
        # Bump the activity timestamp explicitly: inserting a message does
        # not touch the conversations row otherwise, and the list endpoint
        # orders by ``updated_at``.
        conversation.updated_at = utcnow()
        session.add(
            Message(
                conversation_id=conversation.id,
                role=schemas.MessageRole.USER.value,
                content=message,
            )
        )
        await session.commit()
        return conversation.id


async def save_assistant_message(conversation_id: str, content: str) -> None:
    """Persist the assistant reply after a successful run and bump activity."""
    async with db.session_factory() as session:
        session.add(
            Message(
                conversation_id=conversation_id,
                role=schemas.MessageRole.ASSISTANT.value,
                content=content,
            )
        )
        conversation = await session.get(Conversation, conversation_id)
        if conversation is not None:
            conversation.updated_at = utcnow()
        await session.commit()
