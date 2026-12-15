/**
 * Typed API client for the FastAPI backend (frozen M1 contract).
 *
 * - GET    /api/health              -> 200 {"status": "ok"}
 * - GET    /api/documents           -> 200 {"documents": Document[]}
 * - POST   /api/documents           -> 201 {"documents": Document[], "rejected": [...]}
 * - GET    /api/documents/{id}      -> 200 DocumentDetail
 * - DELETE /api/documents/{id}      -> 204
 * - POST   /api/documents/{id}/retry -> 200 Document
 *
 * All responses are validated with zod (`lib/types.ts`). Non-2xx responses
 * throw an `ApiError` carrying the HTTP status and the backend `detail`
 * message when present.
 */

import {
  documentDetailSchema,
  documentListResponseSchema,
  documentSchema,
  errorResponseSchema,
  uploadResponseSchema,
  type Document,
  type DocumentDetail,
  type UploadResult,
} from "./types";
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

async function readErrorDetail(res: Response): Promise<string | null> {
  try {
    const data: unknown = await res.json();
    const parsed = errorResponseSchema.safeParse(data);
    if (parsed.success && typeof parsed.data.detail === "string") {
      return parsed.data.detail;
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

/** Re-runs processing for a document in status "error". */
export async function retryDocument(id: string): Promise<Document> {
  return request(
    `/api/documents/${encodeURIComponent(id)}/retry`,
    documentSchema,
    { method: "POST" },
  );
}

export type { Document, DocumentDetail };