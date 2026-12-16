"""SQLAlchemy ORM models (spec 03: Document, Extraction, ...)."""

import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import JSON, DateTime, ForeignKey, String, Text, TypeDecorator
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db import Base


def utcnow() -> datetime:
    """Current time as a naive UTC datetime (SQLite stores naive values)."""
    return datetime.now(UTC).replace(tzinfo=None)


class UTCDateTime(TypeDecorator[datetime]):
    """DateTime column that always yields timezone-aware UTC datetimes."""

    impl = DateTime
    cache_ok = True

    def process_result_value(
        self, value: datetime | None, dialect: object
    ) -> datetime | None:
        if value is not None and value.tzinfo is None:
            return value.replace(tzinfo=UTC)
        return value


class Document(Base):
    """An uploaded document and its ingestion state (spec 01)."""

    __tablename__ = "documents"

    id: Mapped[str] = mapped_column(
        String(36), primary_key=True, default=lambda: str(uuid.uuid4())
    )
    filename: Mapped[str] = mapped_column(String(512))
    size_bytes: Mapped[int] = mapped_column()
    # One of: pdf | docx | image.
    file_type: Mapped[str] = mapped_column(String(16))
    # One of the DocumentStatus values from app/schemas.py.
    status: Mapped[str] = mapped_column(String(32), default="pending")
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Full extracted text; null until the document is ready.
    text: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime, default=utcnow, onupdate=utcnow
    )

    extraction: Mapped["Extraction | None"] = relationship(
        back_populates="document",
        cascade="all, delete-orphan",
        lazy="selectin",
    )


class Extraction(Base):
    """LLM-structured extraction result for a document (spec 01 step 4).

    One row per document (``document_id`` is unique). Each JSON column holds
    the list matching the frozen contract in app/schemas.py (``ExtractionResult``).
    """

    __tablename__ = "extractions"

    id: Mapped[str] = mapped_column(
        String(36), primary_key=True, default=lambda: str(uuid.uuid4())
    )
    document_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("documents.id", ondelete="CASCADE"),
        unique=True,
        index=True,
    )
    entities: Mapped[list[dict[str, Any]] | None] = mapped_column(JSON, nullable=True)
    metrics: Mapped[list[dict[str, Any]] | None] = mapped_column(JSON, nullable=True)
    tables: Mapped[list[dict[str, Any]] | None] = mapped_column(JSON, nullable=True)
    facts: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)

    document: Mapped[Document] = relationship(back_populates="extraction")


class LlmSettings(Base):
    """Persisted LLM configuration (spec 03 §LLM abstraction).

    Two fixed rows: ``id = "default"`` holds the global chat LLM
    configuration, ``id = "embeddings"`` (M3) the embedding configuration.
    Environment variables seed the rows on first start; afterwards the
    stored rows win (the settings API writes here, so changes survive
    restarts).
    """

    __tablename__ = "llm_settings"

    # Fixed primary key: "default" (chat LLM) or "embeddings" (M3).
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default="default")
    # One of: ollama | openai | anthropic (see schemas.LlmProvider).
    provider: Mapped[str] = mapped_column(String(16))
    model: Mapped[str] = mapped_column(String(256), default="")
    base_url: Mapped[str | None] = mapped_column(String(512), nullable=True)
    # Stored server-side only; never returned in clear by the API.
    api_key: Mapped[str | None] = mapped_column(String(512), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime, default=utcnow, onupdate=utcnow
    )


class Chunk(Base):
    """One text chunk of a document, indexed for RAG search (spec 03 §RAG).

    ``id`` is an integer surrogate key shared as the rowid with the FTS5
    and vec0 search tables (see ``app/ingestion/indexing.py``), so keyword
    and vector rows stay aligned with their chunk row. Deletion cascades
    with the parent document.
    """

    __tablename__ = "chunks"

    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=True)
    document_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("documents.id", ondelete="CASCADE"),
        index=True,
    )
    ordinal: Mapped[int] = mapped_column()
    text: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)


class Conversation(Base):
    """A chat conversation (spec 02): ordered message history per thread.

    ``id`` doubles as the LangGraph checkpointer ``thread_id``, so the
    agent resumes the same conversation state across runs and restarts.
    """

    __tablename__ = "conversations"

    id: Mapped[str] = mapped_column(
        String(36), primary_key=True, default=lambda: str(uuid.uuid4())
    )
    # First user message, truncated (spec 02: ~80 chars).
    title: Mapped[str] = mapped_column(String(256), default="")
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime, default=utcnow, onupdate=utcnow
    )


class Message(Base):
    """One chat message (user or assistant) inside a conversation."""

    __tablename__ = "messages"

    id: Mapped[str] = mapped_column(
        String(36), primary_key=True, default=lambda: str(uuid.uuid4())
    )
    conversation_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("conversations.id", ondelete="CASCADE"),
        index=True,
    )
    # One of the MessageRole values from app/schemas.py.
    role: Mapped[str] = mapped_column(String(16))
    content: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)


class Dashboard(Base):
    """A dashboard built by the agent (spec 02 §Widget contract, spec 03).

    An ordered widget list rendered side by side with the chat; the
    widgets are persisted here (simple stacked grid, no drag & drop in
    the MVP) so a dashboard survives refreshes and restarts.

    ``conversation_id`` scopes the dashboard to the conversation that
    created it (the chat ``thread_id``): switching conversations never
    shows another conversation's dashboards. ``NULL`` marks a legacy
    row (created before the scoping change) — invisible in the scoped
    UI by design. The physical foreign key exists on fresh databases
    only: SQLite cannot add FK constraints via ``ALTER TABLE``, so the
    startup migration in ``app/db.py`` adds the column without it.
    """

    __tablename__ = "dashboards"

    id: Mapped[str] = mapped_column(
        String(36), primary_key=True, default=lambda: str(uuid.uuid4())
    )
    title: Mapped[str] = mapped_column(String(200))
    conversation_id: Mapped[str | None] = mapped_column(
        String(36),
        ForeignKey("conversations.id", ondelete="CASCADE"),
        nullable=True,
        index=True,
    )
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime, default=utcnow, onupdate=utcnow
    )

    widgets: Mapped[list["Widget"]] = relationship(
        back_populates="dashboard",
        cascade="all, delete-orphan",
        order_by="Widget.position",
        lazy="selectin",
    )


class Widget(Base):
    """One chart/table card of a dashboard (spec 02 §Widget contract).

    ``type`` holds one of the ``schemas.WidgetType`` values; ``data`` is
    the list of flat row objects and ``config`` the optional rendering
    hints (``xKey``/``yKey``, ``color``, ...), both validated on write
    against the frozen contract in ``app/schemas.py``.
    """

    __tablename__ = "widgets"

    id: Mapped[str] = mapped_column(
        String(36), primary_key=True, default=lambda: str(uuid.uuid4())
    )
    dashboard_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("dashboards.id", ondelete="CASCADE"),
        index=True,
    )
    # Display order inside the dashboard (0-based, contiguous).
    position: Mapped[int] = mapped_column()
    # One of the WidgetType values from app/schemas.py.
    type: Mapped[str] = mapped_column(String(16))
    title: Mapped[str] = mapped_column(String(200))
    # List of flat row objects: [{key: scalar, ...}, ...].
    data: Mapped[list[dict[str, Any]]] = mapped_column(JSON)
    # Optional rendering hints (nullable dict).
    config: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)

    dashboard: Mapped[Dashboard] = relationship(back_populates="widgets")
