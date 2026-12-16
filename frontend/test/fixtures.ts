/**
 * Shared test fixtures for the frontend test suite.
 * Not a test file: colocated helper imported by the *.test.ts(x) files.
 *
 * M5 consolidation: the chat, LLM-settings, dashboard and widget factories
 * previously duplicated across the test files (chat fixtures in 3+ files,
 * dashboard/widget fixtures in 4, LLM-settings helpers in 4) now live here,
 * following the makeDocument overrides style. Every factory takes a
 * `Partial<T>` overrides bag and is typed against the zod-inferred types in
 * `@/lib/types`, `@/lib/chatTypes` and `@/lib/widgets` (the frozen wire
 * contracts).
 */

import type {
  ChatMessage,
  Conversation,
  ConversationDetail,
} from "@/lib/chatTypes";
import type {
  Document,
  DocumentDetail,
  LlmSettings,
  UploadResult,
} from "@/lib/types";
import type { Dashboard, Widget, WidgetInput } from "@/lib/widgets";

/**
 * Frozen wire timestamps: UTC ISO-8601 with a `Z` suffix (spec 03 §API,
 * user decision 2026-12-16 — uniform for fresh and reloaded objects).
 */
export const DEFAULT_CREATED_AT = "2026-01-15T12:30:00.000Z";
export const DEFAULT_UPDATED_AT = "2026-01-16T09:00:00.000Z";

// ---------------------------------------------------------------------------
// Documents (M1/M2 contracts)
// ---------------------------------------------------------------------------

export function makeDocument(overrides: Partial<Document> = {}): Document {
  return {
    id: "doc-1",
    filename: "report.pdf",
    size_bytes: 1536,
    file_type: "pdf",
    status: "ready",
    error: null,
    created_at: DEFAULT_CREATED_AT,
    updated_at: DEFAULT_CREATED_AT,
    ...overrides,
  };
}

export function makeDocumentDetail(
  overrides: Partial<DocumentDetail> = {},
): DocumentDetail {
  const { text, extraction, ...docOverrides } = overrides;
  return {
    ...makeDocument(docOverrides),
    text: text ?? null,
    extraction: extraction ?? null,
  };
}

export function makeUploadResult(
  overrides: Partial<Omit<UploadResult, "documents" | "rejected">> & {
    documents?: Document[];
    rejected?: UploadResult["rejected"];
  } = {},
): UploadResult {
  return {
    documents: overrides.documents ?? [],
    rejected: overrides.rejected ?? [],
  };
}

// ---------------------------------------------------------------------------
// Chat (frozen M3 contracts: GET /api/conversations, /api/conversations/{id})
// ---------------------------------------------------------------------------

export function makeConversation(
  overrides: Partial<Conversation> = {},
): Conversation {
  return {
    id: "conv-1",
    title: "Quarterly revenue",
    created_at: DEFAULT_CREATED_AT,
    updated_at: DEFAULT_CREATED_AT,
    ...overrides,
  };
}

export function makeConversationDetail(
  overrides: Partial<ConversationDetail> = {},
): ConversationDetail {
  const { messages, ...conversationOverrides } = overrides;
  return {
    ...makeConversation(conversationOverrides),
    messages: messages ?? [],
  };
}

export function makeChatMessage(
  overrides: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    id: "msg-1",
    role: "user",
    content: "What is the total revenue?",
    created_at: DEFAULT_CREATED_AT,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// LLM settings (frozen M2 contract: GET /api/settings/llm)
// ---------------------------------------------------------------------------

export function makeLlmSettings(
  overrides: Partial<LlmSettings> = {},
): LlmSettings {
  return {
    provider: "ollama",
    model: "llama3.2",
    base_url: null,
    api_key_masked: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Dashboards & widgets (frozen M4 contract, spec 02 §Widget contract)
// ---------------------------------------------------------------------------

/**
 * Frozen two-row dataset shared by the widget fixtures: the first key is
 * text (x axis / pie label), the second numeric (y axis / slice value).
 */
export const WIDGET_DATA_ROWS = [
  { label: "Jan", value: 120 },
  { label: "Feb", value: 200 },
];

/** Widget input spec (POST/PUT bodies): no id — the server assigns it. */
export function makeWidgetInput(
  overrides: Partial<WidgetInput> = {},
): WidgetInput {
  return {
    type: "bar",
    title: "Sales per month",
    data: WIDGET_DATA_ROWS,
    config: null,
    ...overrides,
  };
}

/** A persisted widget (dashboard views and SSE `dashboard` events). */
export function makeWidget(overrides: Partial<Widget> = {}): Widget {
  return {
    id: "widget-1",
    ...makeWidgetInput(),
    ...overrides,
  };
}

/** A dashboard row: ordered widget list scoped to a conversation. */
export function makeDashboard(overrides: Partial<Dashboard> = {}): Dashboard {
  return {
    id: "dash-1",
    title: "Sales dashboard",
    conversation_id: "conv-1",
    widgets: [makeWidget()],
    created_at: DEFAULT_CREATED_AT,
    updated_at: DEFAULT_UPDATED_AT,
    ...overrides,
  };
}