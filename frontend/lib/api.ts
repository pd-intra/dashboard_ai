/**
 * Typed API client for the FastAPI backend (frozen M1/M2/M3 contracts).
 *
 * - GET    /api/health              -> 200 {"status": "ok"}
 * - GET    /api/documents           -> 200 {"documents": Document[]}
 * - POST   /api/documents           -> 201 {"documents": Document[], "rejected": [...]}
 * - GET    /api/documents/{id}      -> 200 DocumentDetail
 * - DELETE /api/documents/{id}      -> 204
 * - POST   /api/documents/{id}/retry -> 200 Document
 * - GET    /api/settings/llm        -> 200 LlmSettings (API key masked)
 * - PUT    /api/settings/llm        -> 200 LlmSettings (422 on validation errors)
 * - GET    /api/conversations       -> 200 {"conversations": Conversation[]}
 * - GET    /api/conversations/{id}  -> 200 ConversationDetail (messages asc)
 * - GET    /api/dashboards          -> 200 {"dashboards": Dashboard[]}
 * - POST   /api/dashboards          -> 201 Dashboard
 * - PUT    /api/dashboards/{id}     -> 200 Dashboard (partial body)
 * - DELETE /api/dashboards/{id}     -> 204
 *
 * All responses are validated with zod (`lib/types.ts`, `lib/chatTypes.ts`).
 * Non-2xx responses throw an `ApiError` carrying the HTTP status and the
 * backend `detail` message when present. The POST /api/chat SSE stream lives
 * in `lib/sse.ts` (EventSource cannot POST).
 */

import {
  conversationDetailSchema,
  conversationListResponseSchema,
  type Conversation,
  type ConversationDetail,
} from "./chatTypes";
import {
  documentDetailSchema,
  documentListResponseSchema,
  documentSchema,
  errorResponseSchema,
  llmSettingsSchema,
  uploadResponseSchema,
  type Document,
  type DocumentDetail,
  type LlmSettings,
  type LlmSettingsUpdate,
  type UploadResult,
} from "./types";
import {
  dashboardListResponseSchema,
  dashboardSchema,
  type Dashboard,
  type WidgetInput,
} from "./widgets";
import { z } from "zod";

export const API_BASE: string =
  process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8000";

const healthSchema = z.object({ status: z.string() });

export interface Health {
  status: string;
}

/** Error thrown for HTTP failures or unexpected response shapes. */
export class ApiError extends Error {
  /** HTTP status code, or 0 when the request never reached the server. */
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** Human-readable message for any thrown value, with a fallback. */
export function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback;
}

/** FastAPI validation error item: {"loc": [...], "msg": "...", "type": "..."}. */
const fastApiValidationIssueSchema = z.object({ msg: z.string() });

/**
 * Extracts a human-readable message from a non-2xx FastAPI response body
 * (`{"detail": ...}`, including 422 validation arrays). Shared with the SSE
 * client (`lib/sse.ts`); returns null when the body is not the expected JSON.
 */
export async function readErrorDetail(res: Response): Promise<string | null> {
  try {
    const data: unknown = await res.json();
    const parsed = errorResponseSchema.safeParse(data);
    if (parsed.success) {
      const detail: unknown = parsed.data.detail;
      if (typeof detail === "string") {
        return detail;
      }
      // FastAPI validation errors (e.g. 422): detail is an array of
      // {"loc", "msg", "type"} items — surface their messages instead.
      const issues = fastApiValidationIssueSchema.array().safeParse(detail);
      if (issues.success && issues.data.length > 0) {
        return issues.data.map((issue) => issue.msg).join("; ");
      }
    }
  } catch {
    // Body was not JSON — fall through to the generic message.
  }
  return null;
}

async function request<T>(
  path: string,
  schema: z.ZodType<T>,
  init?: RequestInit,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { cache: "no-store", ...init });
  } catch {
    throw new ApiError(0, `Cannot reach the API at ${API_BASE}`);
  }

  if (!res.ok) {
    const detail = await readErrorDetail(res);
    throw new ApiError(
      res.status,
      detail ?? `Request failed with status ${res.status}`,
    );
  }

  const data: unknown = await res.json();
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new ApiError(res.status, `Unexpected API response for ${path}`);
  }
  return parsed.data;
}

/**
 * Fetches the backend health endpoint.
 * Rejects on network error, non-2xx response, or an unexpected payload shape.
 */
export async function fetchHealth(): Promise<Health> {
  return request("/api/health", healthSchema);
}

/** Lists all documents, newest first. */
export async function listDocuments(): Promise<Document[]> {
  const data = await request("/api/documents", documentListResponseSchema);
  return data.documents;
}

/**
 * Uploads one or more files (multipart field `files`).
 * Returns the accepted documents (status pending) and the rejected files
 * with reasons (client-side rules are mirrored by the backend).
 */
export async function uploadDocuments(files: File[]): Promise<UploadResult> {
  const formData = new FormData();
  for (const file of files) {
    formData.append("files", file);
  }
  return request("/api/documents", uploadResponseSchema, {
    method: "POST",
    body: formData,
  });
}

/** Fetches a single document with its extracted text and extraction JSON. */
export async function fetchDocument(id: string): Promise<DocumentDetail> {
  return request(
    `/api/documents/${encodeURIComponent(id)}`,
    documentDetailSchema,
  );
}

/** Deletes a document and its derived data. */
export async function deleteDocument(id: string): Promise<void> {
  const res = await fetch(
    `${API_BASE}/api/documents/${encodeURIComponent(id)}`,
    { method: "DELETE", cache: "no-store" },
  );
  if (!res.ok) {
    const detail = await readErrorDetail(res);
    throw new ApiError(
      res.status,
      detail ?? `Delete failed with status ${res.status}`,
    );
  }
}

/**
 * Re-runs processing for a document: full re-run from status "error",
 * structuring-only (text kept) from "extracted_text_only".
 */
export async function retryDocument(id: string): Promise<Document> {
  return request(
    `/api/documents/${encodeURIComponent(id)}/retry`,
    documentSchema,
    { method: "POST" },
  );
}

/**
 * Fetches the current LLM configuration (GET /api/settings/llm).
 * The API key is never returned in clear — only its masked form.
 */
export async function fetchLlmSettings(): Promise<LlmSettings> {
  return request("/api/settings/llm", llmSettingsSchema);
}

/**
 * Updates the LLM configuration (PUT /api/settings/llm). The backend
 * hot-reloads it: the next agent message uses the new config.
 * `api_key: null` keeps the stored key; a typed value replaces it.
 * Rejects with an ApiError carrying the backend message (422 validation
 * details included).
 */
export async function updateLlmSettings(
  input: LlmSettingsUpdate,
): Promise<LlmSettings> {
  return request("/api/settings/llm", llmSettingsSchema, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

/**
 * Lists conversations ordered by updated_at desc (GET /api/conversations).
 */
export async function listConversations(): Promise<Conversation[]> {
  const data = await request(
    "/api/conversations",
    conversationListResponseSchema,
  );
  return data.conversations;
}

/**
 * Fetches one conversation with its messages in chronological order
 * (GET /api/conversations/{id}). Rejects with an ApiError (status 404 when
 * the conversation does not exist).
 */
export async function fetchConversation(
  id: string,
): Promise<ConversationDetail> {
  return request(
    `/api/conversations/${encodeURIComponent(id)}`,
    conversationDetailSchema,
  );
}

/**
 * Lists dashboards with their widgets embedded, newest activity first
 * (GET /api/dashboards). When `conversationId` is given, the server filters
 * to that conversation's dashboards (frozen contract: legacy rows without a
 * conversation are excluded by a scoped query); without it, all dashboards
 * are returned.
 */
export async function listDashboards(
  conversationId?: string,
): Promise<Dashboard[]> {
  const query = conversationId
    ? `?conversation_id=${encodeURIComponent(conversationId)}`
    : "";
  const data = await request(
    `/api/dashboards${query}`,
    dashboardListResponseSchema,
  );
  return data.dashboards;
}

/**
 * Creates a dashboard from widget input specs (POST /api/dashboards): the
 * server assigns the widget ids and positions (input order). Rejects with
 * an ApiError carrying the per-widget reasons on validation errors.
 */
export async function createDashboard(
  title: string,
  widgets: WidgetInput[],
): Promise<Dashboard> {
  return request("/api/dashboards", dashboardSchema, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title, widgets }),
  });
}

/**
 * Partially updates a dashboard (PUT /api/dashboards/{id}): `title` renames
 * it, `widgets` replaces the whole widget list (server assigns ids).
 */
export async function updateDashboard(
  id: string,
  changes: { title?: string; widgets?: WidgetInput[] },
): Promise<Dashboard> {
  return request(
    `/api/dashboards/${encodeURIComponent(id)}`,
    dashboardSchema,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(changes),
    },
  );
}

/** Deletes a dashboard and its widgets. */
export async function deleteDashboard(id: string): Promise<void> {
  const res = await fetch(
    `${API_BASE}/api/dashboards/${encodeURIComponent(id)}`,
    { method: "DELETE", cache: "no-store" },
  );
  if (!res.ok) {
    const detail = await readErrorDetail(res);
    throw new ApiError(
      res.status,
      detail ?? `Delete failed with status ${res.status}`,
    );
  }
}

export type { Document, DocumentDetail };