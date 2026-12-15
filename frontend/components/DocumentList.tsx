"use client";

/**
 * DocumentList — table of ingested documents (spec 01): filename, type
 * badge, human-readable size, date and color-coded status badge, plus
 * per-document actions (view text, delete with confirm, retry on error,
 * re-structure for text-only documents).
 */

import { useState } from "react";
import {
  STATUS_BADGE_CLASSES,
  STATUS_LABELS,
  formatBytes,
  formatDateTime,
} from "@/lib/format";
import type { Document } from "@/lib/types";

interface DocumentListProps {
  documents: Document[];
  /** True until the first list fetch settles. */
  loading: boolean;
  /** Error from the last failed list fetch (null = healthy). */
  error: string | null;
  /** Opens the detail modal for a document. */
  onView: (id: string) => void;
  /** Deletes a document; resolves with an error message or null on success. */
  onDelete: (id: string) => Promise<string | null>;
  /**
   * Re-runs processing: full re-run for a document in status "error",
   * structuring-only for "extracted_text_only". Resolves with an error
   * message or null on success.
   */
  onRetry: (id: string) => Promise<string | null>;
}

const FILE_TYPE_LABELS: Record<Document["file_type"], string> = {
  pdf: "PDF",
  docx: "DOCX",
  image: "Image",
};

export default function DocumentList({
  documents,
  loading,
  error,
  onView,
  onDelete,
  onRetry,
}: DocumentListProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const runAction = async (
    id: string,
    action: () => Promise<string | null>,
  ) => {
    setBusyId(id);
    setActionError(null);
    try {
      const message = await action();
      if (message !== null) {
        setActionError(message);
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = (doc: Document) => {
    const confirmed = window.confirm(
      `Delete "${doc.filename}"? This removes the file and all derived data.`,
    );
    if (confirmed) {
      void runAction(doc.id, () => onDelete(doc.id));
    }
  };

  if (loading) {
    return (
      <section aria-label="Documents" className="w-full">
        <h2 className="text-lg font-semibold">Documents</h2>
        <p role="status" className="mt-3 animate-pulse text-sm text-neutral-500">
          Loading documents…
        </p>
      </section>
    );
  }

  return (
    <section aria-label="Documents" className="w-full">
      <h2 className="text-lg font-semibold">
        Documents
        {documents.length > 0 && (
          <span className="ml-2 text-sm font-normal text-neutral-500">
            {documents.length}
          </span>
        )}
      </h2>

      <div aria-live="polite" className="mt-2 space-y-2">
        {error !== null && (
          <p role="alert" className="text-sm text-red-700">
            {error}
          </p>
        )}
        {actionError !== null && (
          <p role="alert" className="text-sm text-red-700">
            {actionError}
          </p>
        )}
      </div>

      {documents.length === 0 ? (
        <p className="mt-3 text-sm text-neutral-500">
          No documents yet. Upload files above to get started.
        </p>
      ) : (
        <ul className="mt-3 divide-y divide-neutral-200 rounded-lg border">
          {documents.map((doc) => (
            <li
              key={doc.id}
              className="flex flex-wrap items-center gap-x-4 gap-y-2 p-4"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium" title={doc.filename}>
                  {doc.filename}
                </p>
                <p className="mt-0.5 text-xs text-neutral-500">
                  <span className="mr-2 inline-block rounded bg-neutral-100 px-1.5 py-0.5 font-medium text-neutral-700">
                    {FILE_TYPE_LABELS[doc.file_type]}
                  </span>
                  {formatBytes(doc.size_bytes)} · {formatDateTime(doc.created_at)}
                </p>
                {doc.status === "error" && doc.error !== null && (
                  <p className="mt-1 text-xs text-red-700">{doc.error}</p>
                )}
                {doc.status === "extracted_text_only" &&
                  doc.error !== null && (
                    <p className="mt-1 text-xs text-amber-700">{doc.error}</p>
                  )}
              </div>

              <span
                className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${STATUS_BADGE_CLASSES[doc.status]}`}
              >
                {STATUS_LABELS[doc.status]}
              </span>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => onView(doc.id)}
                  className="rounded border border-neutral-300 px-2.5 py-1 text-xs font-medium hover:bg-neutral-100"
                >
                  View text
                </button>
                {(doc.status === "error" ||
                  doc.status === "extracted_text_only") && (
                  <button
                    type="button"
                    disabled={busyId === doc.id}
                    onClick={() => void runAction(doc.id, () => onRetry(doc.id))}
                    className="rounded border border-neutral-300 px-2.5 py-1 text-xs font-medium hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {doc.status === "error" ? "Retry" : "Re-structure"}
                  </button>
                )}
                <button
                  type="button"
                  disabled={busyId === doc.id}
                  onClick={() => handleDelete(doc)}
                  className="rounded border border-red-300 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
