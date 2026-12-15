"""Pydantic API schemas (spec 03). Shapes here are the frozen frontend contract."""

from datetime import datetime
from enum import StrEnum
from typing import Any
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, field_validator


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
    # Null until LLM structuring succeeds (spec 01 step 4); otherwise the
    # frozen extraction payload (see ``ExtractionResult``).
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


# --- LLM settings (spec 03: /api/settings/llm) ------------------------------


class LlmProvider(StrEnum):
    """Supported LLM providers (frozen contract)."""

    OLLAMA = "ollama"
    OPENAI = "openai"
    ANTHROPIC = "anthropic"


class LlmSettingsView(BaseModel):
    """Current LLM configuration as returned by ``GET``/``PUT /api/settings/llm``.

    ``api_key_masked`` is ``null`` when no key is set, otherwise a masked
    preview built from the last characters. The real key is never returned.
    """

    provider: LlmProvider
    model: str
    base_url: str | None
    api_key_masked: str | None


class LlmSettingsUpdate(BaseModel):
    """Request body of ``PUT /api/settings/llm``.

    ``api_key`` ``null`` or absent keeps the existing key; a non-empty
    string replaces it. ``base_url``, when given, must be a valid http(s) URL.
    """

    provider: LlmProvider
    model: str
    base_url: str | None = None
    api_key: str | None = None

    @field_validator("model")
    @classmethod
    def model_not_empty(cls, value: str) -> str:
        """The model name must be a non-empty string."""
        if not value.strip():
            raise ValueError("model must be a non-empty string")
        return value.strip()

    @field_validator("base_url")
    @classmethod
    def base_url_is_valid(cls, value: str | None) -> str | None:
        """Validate ``base_url`` as an http(s) URL, keeping the string as given."""
        if value is None:
            return None
        value = value.strip()
        if not value:
            return None
        parts = urlsplit(value)
        if parts.scheme not in ("http", "https") or not parts.netloc:
            raise ValueError("base_url must be a valid http(s) URL")
        return value

    @field_validator("api_key")
    @classmethod
    def api_key_trimmed(cls, value: str | None) -> str | None:
        """Treat an empty/whitespace-only key as ``None`` (keep the existing one)."""
        if value is None:
            return None
        value = value.strip()
        return value or None


# --- LLM structuring contract (spec 01 step 4, frozen) ----------------------


class ExtractionEntity(BaseModel):
    """A named entity found in the document."""

    name: str
    type: str


class ExtractionMetric(BaseModel):
    """A numeric value with an optional unit and context."""

    name: str
    value: float
    unit: str | None = None
    context: str | None = None


class ExtractionTable(BaseModel):
    """A table with headers and string rows."""

    title: str | None = None
    headers: list[str]
    rows: list[list[str]]


class ExtractionResult(BaseModel):
    """The frozen LLM structuring output (spec 01 step 4).

    All four keys are always present when persisted; arrays may be empty.
    Missing arrays in the model output are tolerated (treated as empty) so
    one slightly-off response does not force a retry.
    """

    entities: list[ExtractionEntity] = Field(default_factory=list)
    metrics: list[ExtractionMetric] = Field(default_factory=list)
    tables: list[ExtractionTable] = Field(default_factory=list)
    facts: list[str] = Field(default_factory=list)
