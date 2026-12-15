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

    Single-row store: the MVP has one global LLM configuration, kept in the
    fixed row ``id = "default"`` so the registry can load/save it without a
    query. Environment variables seed this row on first start; afterwards the
    stored row wins (the settings API writes here, so changes survive restarts).
    """

    __tablename__ = "llm_settings"

    # Fixed primary key for the single global row.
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
