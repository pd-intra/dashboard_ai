"use client";

/**
 * DocumentDetailModal — shows the full extracted text (pre-wrap,
 * scrollable, monospace) and metadata of a single document. The extraction
 * section is rendered only when `extraction` is non-null: structured
 * rendering (metrics, tables, entities, facts) when the payload matches
 * the frozen contract, graceful raw-JSON fallback otherwise (a malformed
 * extraction never crashes the modal). Closes on Escape, overlay click,
 * or the close button. Focus is trapped while open (Tab/Shift+Tab cycle
 * inside the dialog) and restored to the opener on close (M5 polish).
 */

import { useEffect, useRef, useState } from "react";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { fetchDocument, getErrorMessage } from "@/lib/api";
import {
  STATUS_BADGE_CLASSES,
  STATUS_LABELS,
  formatBytes,
  formatDateTime,
} from "@/lib/format";
import {
  extractionSchema,
  type DocumentDetail,
  type Extraction,
} from "@/lib/types";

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
  const dialogRef = useRef<HTMLDivElement>(null);

  // Trap Tab/Shift+Tab inside the dialog; restore focus to the opener on close.
  useFocusTrap(dialogRef);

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
        ref={dialogRef}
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
                  <dt className="text-neutral-500">
                    {detail.status === "extracted_text_only"
                      ? "Structuring warning"
                      : "Error"}
                  </dt>
                  <dd
                    className={
                      detail.status === "extracted_text_only"
                        ? "font-medium text-amber-700"
                        : "font-medium text-red-700"
                    }
                  >
                    {detail.error}
                  </dd>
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
              <ExtractionSection extraction={detail.extraction} />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Extraction section: structured rendering (metrics, tables, entities,
 * facts — spec 01 acceptance) when the payload matches the frozen
 * contract; raw JSON otherwise, so a malformed extraction degrades
 * gracefully instead of crashing the modal.
 */
function ExtractionSection({
  extraction,
}: {
  extraction: NonNullable<DocumentDetail["extraction"]>;
}) {
  const parsed = extractionSchema.safeParse(extraction);

  return (
    <section aria-label="Extraction">
      <h3 className="text-sm font-semibold">Extraction</h3>
      <div className="mt-2 max-h-72 overflow-auto rounded-md border bg-neutral-50 p-3">
        {parsed.success ? (
          <ExtractionContent extraction={parsed.data} />
        ) : (
          <pre className="whitespace-pre-wrap font-mono text-xs">
            {JSON.stringify(extraction, null, 2)}
          </pre>
        )}
      </div>
    </section>
  );
}

const SUBSECTION_HEADING_CLASSES =
  "text-xs font-semibold uppercase tracking-wide text-neutral-500";
const EMPTY_HINT_CLASSES = "mt-1 text-sm text-neutral-500";

/** Structured extraction payload: metrics, tables, entities and facts. */
function ExtractionContent({ extraction }: { extraction: Extraction }) {
  return (
    <div className="space-y-4">
      <div>
        <h4 className={SUBSECTION_HEADING_CLASSES}>Metrics</h4>
        {extraction.metrics.length === 0 ? (
          <p className={EMPTY_HINT_CLASSES}>No metrics extracted.</p>
        ) : (
          <ul className="mt-1 space-y-1">
            {extraction.metrics.map((metric, index) => (
              <li key={index} className="text-sm">
                <span className="font-medium">{metric.name}</span>
                {" — "}
                <span>{metric.value}</span>
                {metric.unit !== null && (
                  <span className="text-neutral-600"> {metric.unit}</span>
                )}
                {metric.context !== null && (
                  <span className="block text-xs text-neutral-500">
                    {metric.context}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <h4 className={SUBSECTION_HEADING_CLASSES}>Tables</h4>
        {extraction.tables.length === 0 ? (
          <p className={EMPTY_HINT_CLASSES}>No tables extracted.</p>
        ) : (
          <div className="mt-1 space-y-3">
            {extraction.tables.map((table, index) => (
              <div key={index}>
                <p className="text-xs font-medium text-neutral-700">
                  {table.title ?? `Table ${index + 1}`}
                </p>
                <div className="mt-1 overflow-x-auto rounded-md border bg-white">
                  <table className="min-w-full text-left text-xs">
                    <thead>
                      <tr className="border-b bg-neutral-100">
                        {table.headers.map((header, headerIndex) => (
                          <th
                            key={headerIndex}
                            className="px-2 py-1 font-semibold"
                          >
                            {header}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {table.rows.map((row, rowIndex) => (
                        <tr key={rowIndex} className="border-b last:border-0">
                          {row.map((cell, cellIndex) => (
                            <td key={cellIndex} className="px-2 py-1">
                              {cell}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div>
        <h4 className={SUBSECTION_HEADING_CLASSES}>Entities</h4>
        {extraction.entities.length === 0 ? (
          <p className={EMPTY_HINT_CLASSES}>No entities extracted.</p>
        ) : (
          <ul className="mt-1 flex flex-wrap gap-1.5">
            {extraction.entities.map((entity, index) => (
              <li
                key={index}
                className="rounded bg-neutral-100 px-2 py-0.5 text-xs"
              >
                <span className="font-medium">{entity.name}</span>
                <span className="text-neutral-500"> · {entity.type}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <h4 className={SUBSECTION_HEADING_CLASSES}>Facts</h4>
        {extraction.facts.length === 0 ? (
          <p className={EMPTY_HINT_CLASSES}>No facts extracted.</p>
        ) : (
          <ul className="mt-1 list-inside list-disc space-y-0.5 text-sm">
            {extraction.facts.map((fact, index) => (
              <li key={index}>{fact}</li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
