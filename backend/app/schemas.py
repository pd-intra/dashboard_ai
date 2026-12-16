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


class EmbeddingsSettingsView(BaseModel):
    """Current embeddings configuration (M3, frozen contract).

    Same masking rules as the chat configuration: ``api_key_masked`` is
    ``null`` when no key is set; the real key is never returned.
    """

    provider: LlmProvider
    model: str
    base_url: str | None
    api_key_masked: str | None


class EmbeddingsSettingsUpdate(BaseModel):
    """Partial embeddings update inside ``PUT /api/settings/llm``.

    Every field is optional (partial object): omitted fields keep the
    stored value. ``api_key`` ``null``/absent keeps the existing key; a
    non-empty string replaces it. ``base_url``, when given, must be a
    valid http(s) URL. Same validation rules as the chat update.
    """

    provider: LlmProvider | None = None
    model: str | None = None
    base_url: str | None = None
    api_key: str | None = None

    @field_validator("model")
    @classmethod
    def model_not_empty(cls, value: str | None) -> str | None:
        """A given model name must be a non-empty string."""
        if value is None:
            return None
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


class LlmSettingsView(BaseModel):
    """Current LLM configuration as returned by ``GET``/``PUT /api/settings/llm``.

    The flat chat fields are the frozen M2 contract; ``embeddings`` (M3) is
    an additive nested object with the same shape and masking rules.

    ``api_key_masked`` is ``null`` when no key is set, otherwise a masked
    preview built from the last characters. The real key is never returned.
    """

    provider: LlmProvider
    model: str
    base_url: str | None
    api_key_masked: str | None
    embeddings: EmbeddingsSettingsView


class LlmSettingsUpdate(BaseModel):
    """Request body of ``PUT /api/settings/llm``.

    ``api_key`` ``null`` or absent keeps the existing key; a non-empty
    string replaces it. ``base_url``, when given, must be a valid http(s) URL.
    ``embeddings`` (M3) is an optional partial object; when absent, the
    stored embeddings configuration is left untouched.
    """

    provider: LlmProvider
    model: str
    base_url: str | None = None
    api_key: str | None = None
    embeddings: EmbeddingsSettingsUpdate | None = None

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


# --- Chat & conversations (spec 02: /api/chat, /api/conversations) ----------


class MessageRole(StrEnum):
    """Author of a chat message (frozen contract)."""

    USER = "user"
    ASSISTANT = "assistant"


class MessageView(BaseModel):
    """One chat message inside a conversation."""

    id: str
    role: MessageRole
    content: str
    created_at: datetime


class ConversationView(BaseModel):
    """A conversation as returned in lists (id, title, timestamps)."""

    id: str
    title: str
    created_at: datetime
    updated_at: datetime


class ConversationListResponse(BaseModel):
    """Result of ``GET /api/conversations`` (newest activity first)."""

    conversations: list[ConversationView]


class ConversationDetail(BaseModel):
    """Conversation with its full message history (asc by created_at)."""

    id: str
    title: str
    created_at: datetime
    updated_at: datetime
    messages: list[MessageView]


class ChatRequest(BaseModel):
    """Request body of ``POST /api/chat`` (SSE response).

    ``conversation_id`` ``null``/absent starts a new conversation; a known
    id resumes it. ``message`` must be non-empty after trimming.
    """

    conversation_id: str | None = None
    message: str

    @field_validator("conversation_id")
    @classmethod
    def conversation_id_normalized(cls, value: str | None) -> str | None:
        """Treat a blank id as ``None`` (new conversation)."""
        if value is None:
            return None
        value = value.strip()
        return value or None

    @field_validator("message")
    @classmethod
    def message_not_empty(cls, value: str) -> str:
        """The message must be a non-empty string after trimming."""
        trimmed = value.strip()
        if not trimmed:
            raise ValueError("message must be a non-empty string")
        return trimmed
