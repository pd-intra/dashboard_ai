"""Conversation endpoints (spec 02: list + detail, restore after refresh)."""

from fastapi import APIRouter, HTTPException, status

from app import schemas
from app.models import Conversation, Message
from app.services import conversations as conversation_service

router = APIRouter(prefix="/conversations", tags=["conversations"])


def _to_view(conversation: Conversation) -> schemas.ConversationView:
    """Conversation row -> frozen list view."""
    return schemas.ConversationView(
        id=conversation.id,
        title=conversation.title,
        created_at=conversation.created_at,
        updated_at=conversation.updated_at,
    )


def _to_message_view(message: Message) -> schemas.MessageView:
    """Message row -> frozen view."""
    return schemas.MessageView(
        id=message.id,
        role=schemas.MessageRole(message.role),
        content=message.content,
        created_at=message.created_at,
    )


@router.get("", response_model=schemas.ConversationListResponse)
async def list_conversations() -> schemas.ConversationListResponse:
    """All conversations, most recent activity first."""
    conversations = await conversation_service.list_conversations()
    return schemas.ConversationListResponse(
        conversations=[_to_view(conversation) for conversation in conversations]
    )


@router.get("/{conversation_id}", response_model=schemas.ConversationDetail)
async def get_conversation(conversation_id: str) -> schemas.ConversationDetail:
    """Conversation with its full message history (ascending)."""
    found = await conversation_service.get_conversation_with_messages(conversation_id)
    if found is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="conversation not found"
        )
    conversation, messages = found
    detail = _to_view(conversation)
    return schemas.ConversationDetail(
        id=detail.id,
        title=detail.title,
        created_at=detail.created_at,
        updated_at=detail.updated_at,
        messages=[_to_message_view(message) for message in messages],
    )
