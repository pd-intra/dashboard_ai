/**
 * Presentation helpers: human-readable sizes, dates, and status metadata
 * shared by the document list and the detail modal.
 */

import type { DocumentStatus } from "./types";

/** Formats a byte count as a human-readable size (e.g. "1.5 MB"). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "—";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

/**
 * Formats an ISO 8601 datetime string for display (falls back to the raw
 * value when it does not parse).
 *
 * Wire contract (spec 03 §API, user decision 2026-12-16): every datetime
 * the backend sends is UTC ISO-8601 with a `Z` suffix (e.g.
 * "2026-01-15T12:30:00Z"). `new Date` parses that form as UTC (a string
 * without an offset would be read as LOCAL time — the naive-input trap the
 * M5 backend change removes), and `Intl.DateTimeFormat` renders it in the
 * viewer's local timezone.
 */
export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return new Intl.DateTimeFormat("en", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

/** User-facing label for a document status. */
export const STATUS_LABELS: Record<DocumentStatus, string> = {
  pending: "Pending",
  parsing: "Parsing",
  extracting: "Extracting",
  ready: "Ready",
  error: "Error",
  extracted_text_only: "Text only",
};

/** Tailwind classes for the status badge (color-coded). */
export const STATUS_BADGE_CLASSES: Record<DocumentStatus, string> = {
  pending: "bg-sky-100 text-sky-800",
  parsing: "bg-sky-100 text-sky-800",
  extracting: "bg-sky-100 text-sky-800",
  ready: "bg-green-100 text-green-800",
  error: "bg-red-100 text-red-800",
  extracted_text_only: "bg-amber-100 text-amber-800",
};

/** True while the backend is still processing a document. */
export function isActiveStatus(status: DocumentStatus): boolean {
  return (
    status === "pending" || status === "parsing" || status === "extracting"
  );
}