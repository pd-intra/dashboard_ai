"use client";

/**
 * DocumentDetailModal — shows the full extracted text (pre-wrap,
 * scrollable, monospace) and metadata of a single document. The extraction
 * JSON section is rendered only when `extraction` is non-null (always null
 * in M1). Closes on Escape, overlay click, or the close button.
 */

import { useEffect, useRef, useState } from "react";
import { fetchDocument, getErrorMessage } from "@/lib/api";
import {
  STATUS_BADGE_CLASSES,
  STATUS_LABELS,
  formatBytes,
  formatDateTime,
} from "@/lib/format";
import type { DocumentDetail } from "@/lib/types";

interface DocumentDetailModalProps {
  documentId: string;
  onClose: () => void;
}

export default function DocumentDetailModal({
  documentId,
  onClose,
}: DocumentDetailModalProps) {
  const [detail, setDetail] = useState<DocumentDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let active = true;

    fetchDocument(documentId)
      .then((data) => {
        if (active) {
          setDetail(data);
        }
      })
      .catch((err: unknown) => {
        if (active) {
          setError(getErrorMessage(err, "Failed to load the document."));
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [documentId]);

  // Close on Escape; focus the close button on open.
  useEffect(() => {
    closeButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="document-detail-title"
        className="flex max-h-[85vh] w-full max-w-3xl flex-col rounded-lg bg-white p-6 shadow-xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <h2
            id="document-detail-title"
            className="truncate text-lg font-semibold"
            title={detail?.filename}
          >
            {detail?.filename ?? "Document"}
          </h2>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="Close document details"
            className="rounded p-1 text-xl leading-none hover:bg-neutral-100"
          >
            ×
          </button>
        </div>

        {loading && (
          <p role="status" className="mt-4 animate-pulse text-sm text-neutral-500">
            Loading…
          </p>
        )}

        {error !== null && (
          <p role="alert" className="mt-4 text-sm text-red-700">
            {error}
          </p>
        )}

        {detail !== null && (
          <div className="mt-4 flex min-h-0 flex-1 flex-col gap-4">
            <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm sm:grid-cols-3">
              <div>
                <dt className="text-neutral-500">Type</dt>
                <dd className="font-medium uppercase">{detail.file_type}</dd>
              </div>
              <div>
                <dt className="text-neutral-500">Size</dt>
                <dd className="font-medium">
                  {formatBytes(detail.size_bytes)}
                </dd>
              </div>
              <div>
                <dt className="text-neutral-500">Status</dt>
                <dd>
                  <span
                    className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${STATUS_BADGE_CLASSES[detail.status]}`}
                  >
                    {STATUS_LABELS[detail.status]}
                  </span>
                </dd>
              </div>
              <div>
                <dt className="text-neutral-500">Created</dt>
                <dd className="font-medium">
                  {formatDateTime(detail.created_at)}
                </dd>
              </div>
              <div>
                <dt className="text-neutral-500">Updated</dt>
                <dd className="font-medium">
                  {formatDateTime(detail.updated_at)}
                </dd>
              </div>
              {detail.error !== null && (
                <div className="col-span-2 sm:col-span-3">
                  <dt className="text-neutral-500">Error</dt>
                  <dd className="font-medium text-red-700">{detail.error}</dd>
                </div>
              )}
            </dl>

            <section aria-label="Extracted text" className="flex min-h-0 flex-1 flex-col">
              <h3 className="text-sm font-semibold">Extracted text</h3>
              {detail.text === null ? (
                <p className="mt-2 text-sm text-neutral-500">
                  No extracted text available yet.
                </p>
              ) : (
                <pre className="mt-2 min-h-0 flex-1 overflow-auto whitespace-pre-wrap rounded-md border bg-neutral-50 p-3 font-mono text-xs">
                  {detail.text}
                </pre>
              )}
            </section>

            {detail.extraction !== null && (
              <section aria-label="Extraction">
                <h3 className="text-sm font-semibold">Extraction</h3>
                <pre className="mt-2 max-h-64 overflow-auto rounded-md border bg-neutral-50 p-3 font-mono text-xs">
                  {JSON.stringify(detail.extraction, null, 2)}
                </pre>
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
