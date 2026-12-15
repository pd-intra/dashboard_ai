"use client";

/**
 * useDocuments — owns the document list state and polls the backend.
 *
 * Polling cadence: every 2 s while any document is still processing
 * (pending / parsing / extracting), otherwise every 15 s. Polling pauses
 * while the tab is hidden and resumes with an immediate refresh when the
 * tab becomes visible again.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  deleteDocument,
  getErrorMessage,
  listDocuments,
  retryDocument,
} from "@/lib/api";
import { isActiveStatus } from "@/lib/format";
import type { Document } from "@/lib/types";

const FAST_POLL_MS = 2_000;
const SLOW_POLL_MS = 15_000;

export interface UseDocumentsResult {
  documents: Document[];
  /** True until the first list fetch settles. */
  loading: boolean;
  /** Error message from the most recent failed list fetch (null = healthy). */
  error: string | null;
  /** Force an immediate list refresh (e.g. after an upload). */
  refresh: () => Promise<void>;
  /** Deletes a document. Resolves with an error message, or null on success. */
  removeDocument: (id: string) => Promise<string | null>;
  /** Retries processing of a failed document. Resolves with an error message, or null on success. */
  retryDocument: (id: string) => Promise<string | null>;
}

export function useDocuments(): UseDocumentsResult {
  const [documents, setDocuments] = useState<Document[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Latest documents, readable from the polling loop without re-arming it.
  const documentsRef = useRef<Document[]>([]);
  useEffect(() => {
    documentsRef.current = documents;
  }, [documents]);

  const refresh = useCallback(async () => {
    try {
      const next = await listDocuments();
      setDocuments(next);
      setError(null);
    } catch (err) {
      setError(
        getErrorMessage(
          err,
          err instanceof ApiError && err.status === 0
            ? "Cannot reach the API. Is the backend running?"
            : "Failed to load documents.",
        ),
      );
    } finally {
      setLoading(false);
    }
  }, []);

  // Initial fetch + polling loop. The first tick runs asynchronously so no
  // state is set synchronously inside the effect body.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      if (cancelled) {
        return;
      }
      // Pause while the tab is hidden; resume via the visibilitychange handler.
      if (!document.hidden) {
        await refresh();
      }
      if (cancelled) {
        return;
      }
      const hasActive = documentsRef.current.some((doc) =>
        isActiveStatus(doc.status),
      );
      timer = setTimeout(tick, hasActive ? FAST_POLL_MS : SLOW_POLL_MS);
    };

    const onVisibilityChange = () => {
      if (!document.hidden && !cancelled) {
        void refresh();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    timer = setTimeout(tick, 0);

    return () => {
      cancelled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [refresh]);

  const removeDocument = useCallback(async (id: string) => {
    try {
      await deleteDocument(id);
      setDocuments((prev) => prev.filter((doc) => doc.id !== id));
      return null;
    } catch (err) {
      return getErrorMessage(err, "Failed to delete the document.");
    }
  }, []);

  const retryDocumentById = useCallback(async (id: string) => {
    try {
      const updated = await retryDocument(id);
      setDocuments((prev) =>
        prev.map((doc) => (doc.id === updated.id ? updated : doc)),
      );
      return null;
    } catch (err) {
      return getErrorMessage(err, "Failed to retry the document.");
    }
  }, []);

  return {
    documents,
    loading,
    error,
    refresh,
    removeDocument,
    retryDocument: retryDocumentById,
  };
}