"""Pydantic API schemas (spec 03). Shapes here are the frozen frontend contract."""

from datetime import datetime
from enum import StrEnum
from typing import Any

from pydantic import BaseModel, ConfigDict


class DocumentStatus(StrEnum):
    """User-visible ingestion states (spec 01).

    M1 only uses ``pending -> parsing -> ready | error``; the full enum is
    kept so later phases (M2 structuring, M3 indexing) fit without changes.
    """

    PENDING = "pending"
    PARSING = "parsing"
    EXTRACTING = "extracting"
    READY = "ready"
    ERROR = "error"
    EXTRACTED_TEXT_ONLY = "extracted_text_only"


class FileType(StrEnum):
    """Supported upload types."""

    PDF = "pdf"
    DOCX = "docx"
    IMAGE = "image"


class Document(BaseModel):
    """Document as returned in lists and single-resource responses."""

    model_config = ConfigDict(from_attributes=True)

    id: str
    filename: str
    size_bytes: int
    file_type: FileType
    status: DocumentStatus
    error: str | None
    created_at: datetime
    updated_at: datetime


class DocumentDetail(Document):
    """Full document with extracted text and (M2+) structured extraction."""

    text: str | None
    # Always null in M1; populated once LLM structuring lands (M2).
    extraction: dict[str, Any] | None = None


class RejectedFile(BaseModel):
    """A file refused at upload time, with an explicit reason."""

    filename: str
    reason: str


class UploadResponse(BaseModel):
    """Result of ``POST /api/documents``."""

    documents: list[Document]
    rejected: list[RejectedFile]


class DocumentListResponse(BaseModel):
    """Result of ``GET /api/documents``."""

    documents: list[Document]
