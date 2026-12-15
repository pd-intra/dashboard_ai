/**
 * Zod schemas and inferred types for the documents and settings APIs
 * (frozen M1/M2 contracts).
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

/** A named entity extracted from a document (spec 01 §LLM structuring). */
export const extractedEntitySchema = z.object({
  name: z.string(),
  type: z.string(),
});

/** A numeric value with unit and context extracted from a document. */
export const extractedMetricSchema = z.object({
  name: z.string(),
  value: z.number(),
  unit: z.string().nullable(),
  context: z.string().nullable(),
});

/** A table extracted from a document: headers + string rows. */
export const extractedTableSchema = z.object({
  title: z.string().nullable(),
  headers: z.array(z.string()),
  rows: z.array(z.array(z.string())),
});

/**
 * Structured extraction JSON (frozen M2 contract): all four keys are always
 * present, arrays may be empty.
 */
export const extractionSchema = z.object({
  entities: z.array(extractedEntitySchema),
  metrics: z.array(extractedMetricSchema),
  tables: z.array(extractedTableSchema),
  facts: z.array(z.string()),
});

export type Extraction = z.infer<typeof extractionSchema>;

export const documentDetailSchema = documentSchema.extend({
  text: z.string().nullable(),
  // Structured extraction JSON (spec 01), rendered when non-null. The union
  // keeps the detail fetch permissive: a payload deviating from the contract
  // falls back to a raw record and the modal renders it as JSON instead of
  // failing the whole request (extraction issues are non-blocking, spec 01).
  extraction: z
    .union([extractionSchema, z.record(z.string(), z.unknown())])
    .nullable(),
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

/** LLM providers supported by the backend registry (frozen M2 contract). */
export const llmProviderSchema = z.enum(["ollama", "openai", "anthropic"]);

export type LlmProvider = z.infer<typeof llmProviderSchema>;

/**
 * GET /api/settings/llm response. The API key is never returned in clear:
 * `api_key_masked` is null when no key is stored.
 */
export const llmSettingsSchema = z.object({
  provider: llmProviderSchema,
  model: z.string(),
  base_url: z.string().nullable(),
  api_key_masked: z.string().nullable(),
});

export type LlmSettings = z.infer<typeof llmSettingsSchema>;

/**
 * PUT /api/settings/llm request body. `api_key: null` means "keep the
 * stored key"; a typed value replaces it. The backend hot-reloads the
 * config: the next agent message uses it.
 */
export const llmSettingsUpdateSchema = z.object({
  provider: llmProviderSchema,
  model: z.string().min(1),
  base_url: z.string().nullable(),
  api_key: z.string().nullable(),
});

export type LlmSettingsUpdate = z.infer<typeof llmSettingsUpdateSchema>;