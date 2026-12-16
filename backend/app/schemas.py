"""Pydantic API schemas (spec 03). Shapes here are the frozen frontend contract."""

import math
from datetime import UTC, datetime
from enum import StrEnum
from typing import Annotated, Any
from urllib.parse import urlsplit

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, field_validator

# --- Timestamp contract (spec 03 §API) ---------------------------------------
#
# Every datetime on the wire is UTC, ISO-8601 with a ``Z`` suffix (e.g.
# ``2026-01-15T12:30:00Z``), identical for freshly created and reloaded
# rows. Storage stays naive UTC in SQLite (``app.models.utcnow`` /
# ``UTCDateTime``); normalization happens once here, at the serialization
# boundary — never at individual call sites.
#
# Fractional seconds: microsecond precision is kept exactly as stored.
# Pydantic's JSON serializer emits the fraction only when non-zero
# (``...T12:30:00.123456Z`` vs ``...T12:30:00Z``), and ``utc_isoformat``
# reproduces that output for the same instants, so both wire boundaries
# (HTTP responses and agent tool payloads) agree.


def ensure_utc(value: datetime) -> datetime:
    """Normalize a datetime to aware UTC.

    Naive values are interpreted as UTC (the SQLite storage convention);
    aware values are converted to UTC.
    """
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


UtcDatetime = Annotated[datetime, BeforeValidator(ensure_utc)]
"""A datetime field serialized as UTC with a ``Z`` suffix (spec 03 §API)."""


def utc_isoformat(value: datetime) -> str:
    """ISO-8601 UTC string with ``Z`` suffix, matching the wire contract."""
    return ensure_utc(value).isoformat().replace("+00:00", "Z")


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
    created_at: UtcDatetime
    updated_at: UtcDatetime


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
    created_at: UtcDatetime


class ConversationView(BaseModel):
    """A conversation as returned in lists (id, title, timestamps)."""

    id: str
    title: str
    created_at: UtcDatetime
    updated_at: UtcDatetime


class ConversationListResponse(BaseModel):
    """Result of ``GET /api/conversations`` (newest activity first)."""

    conversations: list[ConversationView]


class ConversationDetail(BaseModel):
    """Conversation with its full message history (asc by created_at)."""

    id: str
    title: str
    created_at: UtcDatetime
    updated_at: UtcDatetime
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


# --- Dashboards & widgets (spec 02 §Widget contract, spec 03: frozen) -------

# Allowed widget types, in the frozen error-message wording.
WIDGET_TYPE_VALUES = "bar|line|pie|area|kpi|table"

# Title limits (dashboard and widget), in characters.
DASHBOARD_TITLE_MAX_CHARS = 200
WIDGET_TITLE_MAX_CHARS = 200

# Widget data bounds: number of flat row objects.
WIDGET_DATA_MIN_ITEMS = 1
WIDGET_DATA_MAX_ITEMS = 500


class WidgetType(StrEnum):
    """Widget kinds the frontend can render (spec 02, frozen)."""

    BAR = "bar"
    LINE = "line"
    PIE = "pie"
    AREA = "area"
    KPI = "kpi"
    TABLE = "table"


def _is_json_scalar(value: Any) -> bool:
    """True for JSON scalar values (str/int/float/bool/None).

    ``NaN``/``Infinity`` floats are rejected: they are not valid JSON and
    must never reach the persisted contract or the frontend.
    """
    if value is None or isinstance(value, (str, bool, int)):
        return True
    return isinstance(value, float) and math.isfinite(value)


class WidgetSpec(BaseModel):
    """Widget input spec (agent tools + ``POST``/``PUT`` bodies).

    No ``id``: the server assigns the widget id and the position
    (input order). Validated by :func:`validate_widget_inputs` before
    reaching the field types, so every construction here is already
    contract-compliant.
    """

    type: WidgetType
    title: str
    data: list[dict[str, Any]]
    config: dict[str, Any] | None = None


class WidgetView(BaseModel):
    """A persisted widget as returned in dashboard views."""

    id: str
    type: WidgetType
    title: str
    data: list[dict[str, Any]]
    config: dict[str, Any] | None


class DashboardView(BaseModel):
    """A dashboard with its widgets embedded (ordered by position).

    ``conversation_id`` is the owning conversation (the chat thread id);
    ``null`` for legacy rows created before the scoping change. Present
    in every dashboard view (list, create/update responses and the SSE
    ``dashboard`` event payload).
    """

    id: str
    title: str
    conversation_id: str | None = None
    widgets: list[WidgetView]
    created_at: UtcDatetime
    updated_at: UtcDatetime


class DashboardListResponse(BaseModel):
    """Result of ``GET /api/dashboards`` (newest activity first).

    With the optional ``conversation_id`` query parameter the list is
    scoped to that conversation's dashboards only.
    """

    dashboards: list[DashboardView]


def validate_dashboard_title(title: Any) -> str:
    """Normalize a dashboard/widget title: trimmed, non-empty, within limits.

    Raises ``ValueError`` with a readable reason otherwise (shared by the
    REST schemas and the agent tools).
    """
    if not isinstance(title, str):
        raise ValueError(
            "title must be a non-empty string "
            f"(max {DASHBOARD_TITLE_MAX_CHARS} characters)"
        )
    trimmed = title.strip()
    if not trimmed:
        raise ValueError(
            "title must be a non-empty string "
            f"(max {DASHBOARD_TITLE_MAX_CHARS} characters)"
        )
    if len(trimmed) > DASHBOARD_TITLE_MAX_CHARS:
        raise ValueError(
            f"title exceeds {DASHBOARD_TITLE_MAX_CHARS} characters (got {len(trimmed)})"
        )
    return trimmed


def _validate_widget(
    widget: dict[Any, Any], index: int
) -> tuple[list[str], WidgetSpec | None]:
    """Validate one raw widget input dict against the frozen contract.

    Returns ``(reasons, spec)``: every problem becomes a ``widget[<index>]:``
    prefixed reason; ``spec`` is ``None`` when the widget is invalid.
    """
    prefix = f"widget[{index}]"
    reasons: list[str] = []

    # --- type -----------------------------------------------------------
    widget_type: WidgetType | None = None
    if "type" not in widget:
        reasons.append(f"{prefix}: missing 'type' (one of {WIDGET_TYPE_VALUES})")
    else:
        raw_type = widget.get("type")
        if isinstance(raw_type, str):
            try:
                widget_type = WidgetType(raw_type)
            except ValueError:
                reasons.append(
                    f"{prefix}: type {raw_type!r} is not one of {WIDGET_TYPE_VALUES}"
                )
        else:
            reasons.append(
                f"{prefix}: type {raw_type!r} is not one of {WIDGET_TYPE_VALUES}"
            )

    # --- title ----------------------------------------------------------
    title: str | None = None
    raw_title = widget.get("title")
    if not isinstance(raw_title, str) or not raw_title.strip():
        reasons.append(
            f"{prefix}: title must be a non-empty string "
            f"(max {WIDGET_TITLE_MAX_CHARS} characters)"
        )
    elif len(raw_title.strip()) > WIDGET_TITLE_MAX_CHARS:
        reasons.append(
            f"{prefix}: title exceeds {WIDGET_TITLE_MAX_CHARS} characters "
            f"(got {len(raw_title.strip())})"
        )
    else:
        title = raw_title.strip()

    # --- data: list of flat objects with JSON scalar values ---------------
    data: list[dict[str, Any]] | None = None
    raw_data = widget.get("data")
    if not isinstance(raw_data, list):
        reasons.append(
            f"{prefix}: data must be an array of "
            f"{WIDGET_DATA_MIN_ITEMS}..{WIDGET_DATA_MAX_ITEMS} flat objects"
        )
    elif not (WIDGET_DATA_MIN_ITEMS <= len(raw_data) <= WIDGET_DATA_MAX_ITEMS):
        reasons.append(
            f"{prefix}: data must contain between {WIDGET_DATA_MIN_ITEMS} and "
            f"{WIDGET_DATA_MAX_ITEMS} items (got {len(raw_data)})"
        )
    else:
        rows: list[dict[str, Any]] = []
        for row_index, row in enumerate(raw_data):
            if not isinstance(row, dict):
                reasons.append(
                    f"{prefix}: data[{row_index}] must be a flat object with "
                    "scalar values only"
                )
                continue
            clean_row: dict[str, Any] = {}
            row_valid = True
            for key, value in row.items():
                if not isinstance(key, str):
                    reasons.append(
                        f"{prefix}: data[{row_index}] has a non-string key: {key!r}"
                    )
                    row_valid = False
                elif not _is_json_scalar(value):
                    reasons.append(
                        f"{prefix}: data[{row_index}][{key!r}] must be a JSON "
                        "scalar (string, finite number, boolean or null); "
                        "nested objects and arrays are not allowed"
                    )
                    row_valid = False
                else:
                    clean_row[key] = value
            if row_valid:
                rows.append(clean_row)
        if not reasons:
            data = rows

    # --- config: optional dict of scalars / lists of strings --------------
    config: dict[str, Any] | None = None
    raw_config = widget.get("config")
    if raw_config is not None:
        if not isinstance(raw_config, dict):
            reasons.append(f"{prefix}: config must be an object or null")
        else:
            clean_config: dict[str, Any] = {}
            for key, value in raw_config.items():
                if not isinstance(key, str):
                    reasons.append(f"{prefix}: config has a non-string key: {key!r}")
                elif _is_json_scalar(value) or (
                    isinstance(value, list)
                    and all(isinstance(item, str) for item in value)
                ):
                    clean_config[key] = value
                else:
                    reasons.append(
                        f"{prefix}: config[{key!r}] must be a JSON scalar or "
                        "an array of strings"
                    )
            config = clean_config

    if reasons:
        return reasons, None
    # Unreachable: every failing branch above appended a reason.
    assert widget_type is not None and title is not None and data is not None
    return reasons, WidgetSpec(type=widget_type, title=title, data=data, config=config)


def validate_widget_inputs(widgets: Any) -> list[WidgetSpec]:
    """Validate a raw list of widget inputs against the frozen contract.

    Shared by the REST schemas (``mode="before"`` validators) and the
    agent dashboard tools. Returns the parsed specs in input order;
    raises ``ValueError`` joining every per-widget reason (each prefixed
    ``widget[<index>]:``) so the agent can correct its call from the
    message (spec 02 §Widget contract).
    """
    if not isinstance(widgets, list):
        raise ValueError("widgets must be an array of widget objects")
    reasons: list[str] = []
    specs: list[WidgetSpec] = []
    for index, widget in enumerate(widgets):
        if not isinstance(widget, dict):
            reasons.append(
                f"widget[{index}]: must be an object with keys 'type', "
                "'title', 'data' and optional 'config'"
            )
            continue
        widget_reasons, spec = _validate_widget(widget, index)
        reasons.extend(widget_reasons)
        if spec is not None:
            specs.append(spec)
    if reasons:
        raise ValueError("; ".join(reasons))
    return specs


class DashboardCreate(BaseModel):
    """Request body of ``POST /api/dashboards``.

    ``widgets`` carries the widget input specs (no ids); the server
    assigns ids and positions. Invalid widgets fail with per-widget
    reasons in the 422 detail. ``conversation_id`` optionally scopes the
    new dashboard to a conversation (blank normalized to ``None``: an
    unscoped/legacy dashboard).
    """

    title: str
    widgets: list[WidgetSpec]
    conversation_id: str | None = None

    @field_validator("title")
    @classmethod
    def title_valid(cls, value: str) -> str:
        """Non-empty after trim, within the 200-character limit."""
        return validate_dashboard_title(value)

    @field_validator("widgets", mode="before")
    @classmethod
    def widgets_valid(cls, value: Any) -> list[WidgetSpec]:
        """Full frozen validation with per-widget reasons."""
        return validate_widget_inputs(value)

    @field_validator("conversation_id")
    @classmethod
    def conversation_id_normalized(cls, value: str | None) -> str | None:
        """Treat a blank id as ``None`` (unscoped dashboard)."""
        if value is None:
            return None
        value = value.strip()
        return value or None


class DashboardUpdate(BaseModel):
    """Request body of ``PUT /api/dashboards/{id}`` (partial).

    Every field is optional; ``title`` renames the dashboard, ``widgets``
    replaces the whole widget list (new server ids, positions in input
    order). Absent/``null`` fields keep the stored value.
    """

    title: str | None = None
    widgets: list[WidgetSpec] | None = None

    @field_validator("title")
    @classmethod
    def title_valid(cls, value: str | None) -> str | None:
        """When given: non-empty after trim, within the limit."""
        if value is None:
            return None
        return validate_dashboard_title(value)

    @field_validator("widgets", mode="before")
    @classmethod
    def widgets_valid(cls, value: Any) -> list[WidgetSpec] | None:
        """Full frozen validation with per-widget reasons (``null`` kept)."""
        if value is None:
            return None
        return validate_widget_inputs(value)
