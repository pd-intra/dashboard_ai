/**
 * Shared test fixtures for the M1 frontend test suite.
 * Not a test file: colocated helper imported by the *.test.ts(x) files.
 */

import type { Document, DocumentDetail, UploadResult } from "@/lib/types";

export const DEFAULT_CREATED_AT = "2026-01-15T12:30:00.000Z";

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