/**
 * Zod schemas and inferred types for the documents API (frozen M1 contract).
 *
 * Every external payload (REST responses) is validated against these schemas
 * in `lib/api.ts` before it reaches the UI.
 */

import { z } from "zod";

export const documentStatusSchema = z.enum([
  "pending",
  "parsing",
  "extracting",
  "ready",
  "error",
  "extracted_text_only",
]);

export type DocumentStatus = z.infer<typeof documentStatusSchema>;

export const fileTypeSchema = z.enum(["pdf", "docx", "image"]);

export type FileType = z.infer<typeof fileTypeSchema>;

export const documentSchema = z.object({
  id: z.string(),
  filename: z.string(),
  size_bytes: z.number(),
  file_type: fileTypeSchema,
  status: documentStatusSchema,
  error: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

export type Document = z.infer<typeof documentSchema>;

export const documentDetailSchema = documentSchema.extend({
  text: z.string().nullable(),
  // Structured extraction JSON; always null in M1, rendered when non-null.
  extraction: z.record(z.string(), z.unknown()).nullable(),
});

export type DocumentDetail = z.infer<typeof documentDetailSchema>;

export const documentListResponseSchema = z.object({
  documents: z.array(documentSchema),
});

export const rejectedFileSchema = z.object({
  filename: z.string(),
  reason: z.string(),
});

export type RejectedFile = z.infer<typeof rejectedFileSchema>;

/** Response of POST /api/documents (multipart upload). */
export const uploadResponseSchema = z.object({
  documents: z.array(documentSchema),
  rejected: z.array(rejectedFileSchema),
});

export type UploadResult = z.infer<typeof uploadResponseSchema>;

/** FastAPI error body: {"detail": ...} (404, 409, ...). */
export const errorResponseSchema = z.object({
  detail: z.unknown(),
});