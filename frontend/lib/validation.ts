/**
 * Client-side upload pre-validation (mirrors the backend rules from
 * docs/specs/01-ingestion.md). The backend re-validates; these checks only
 * give the user immediate, explicit per-file feedback.
 */

import type { FileType } from "./types";

/** Max size per file: 50 MB. */
export const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024;

/** Allowed extensions (lowercase, with leading dot). */
export const ALLOWED_EXTENSIONS: readonly string[] = [
  ".pdf",
  ".docx",
  ".png",
  ".jpg",
  ".jpeg",
];

/** Value for the `accept` attribute of the file input. */
export const ACCEPT_ATTRIBUTE = ALLOWED_EXTENSIONS.join(",");

const EXTENSION_TO_FILE_TYPE: Readonly<Record<string, FileType>> = {
  ".pdf": "pdf",
  ".docx": "docx",
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
};

/** Lowercased extension of a filename ("" when there is none). */
export function getExtension(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot === -1 ? "" : filename.slice(dot).toLowerCase();
}

/** Maps a filename to its `file_type`, or null when the extension is not allowed. */
export function fileTypeFromFilename(filename: string): FileType | null {
  return EXTENSION_TO_FILE_TYPE[getExtension(filename)] ?? null;
}

/**
 * Validates a single file before upload.
 * Returns null when the file is acceptable, otherwise an explicit rejection
 * message suitable for display.
 */
export function validateFile(file: { name: string; size: number }): string | null {
  if (fileTypeFromFilename(file.name) === null) {
    const extension = getExtension(file.name);
    return `Unsupported file type${extension ? ` "${extension}"` : ""}. Allowed: ${ALLOWED_EXTENSIONS.join(", ")}.`;
  }
  if (file.size > MAX_FILE_SIZE_BYTES) {
    return "File exceeds the 50 MB size limit.";
  }
  return null;
}