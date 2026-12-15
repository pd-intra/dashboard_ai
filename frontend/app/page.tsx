"use client";

import { useEffect, useState } from "react";
import DocumentDetailModal from "@/components/DocumentDetailModal";
import DocumentList from "@/components/DocumentList";
import UploadZone from "@/components/UploadZone";
import { useDocuments } from "@/hooks/useDocuments";
import { fetchHealth } from "@/lib/api";

type ApiStatus =
  | { kind: "loading" }
  | { kind: "online"; status: string }
  | { kind: "offline" };

function statusDotClass(kind: ApiStatus["kind"]): string {
  switch (kind) {
    case "loading":
      return "animate-pulse bg-neutral-400";
    case "online":
      return "bg-green-500";
    case "offline":
      return "bg-red-500";
  }
}

export default function Home() {
  const [apiStatus, setApiStatus] = useState<ApiStatus>({ kind: "loading" });
  const [selectedDocumentId, setSelectedDocumentId] = useState<string | null>(
    null,
  );

  const {
    documents,
    loading,
    error,
    refresh,
    removeDocument,
    retryDocument,
  } = useDocuments();

  useEffect(() => {
    let active = true;

    fetchHealth()
      .then((health) => {
        if (active) {
          setApiStatus({ kind: "online", status: health.status });
        }
      })
      .catch(() => {
        if (active) {
          setApiStatus({ kind: "offline" });
        }
      });

    return () => {
      active = false;
    };
  }, []);

  // If a document is deleted while its detail modal is open, close it.
  const handleDelete = async (id: string) => {
    const message = await removeDocument(id);
    if (message === null && selectedDocumentId === id) {
      setSelectedDocumentId(null);
    }
    return message;
  };

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 p-8">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Dashboard AI</h1>
        <section
          aria-label="Backend API status"
          className="flex items-center gap-2 text-sm"
        >
          <span
            aria-hidden="true"
            className={`h-2 w-2 rounded-full ${statusDotClass(apiStatus.kind)}`}
          />
          <p role="status" aria-live="polite" className="text-neutral-600">
            {apiStatus.kind === "loading" && "Checking API…"}
            {apiStatus.kind === "online" && (
              <>API online — status: {apiStatus.status}</>
            )}
            {apiStatus.kind === "offline" && "API unreachable"}
          </p>
        </section>
      </header>

      <UploadZone onUploaded={() => void refresh()} />

      <DocumentList
        documents={documents}
        loading={loading}
        error={error}
        onView={setSelectedDocumentId}
        onDelete={handleDelete}
        onRetry={retryDocument}
      />

      {selectedDocumentId !== null && (
        <DocumentDetailModal
          documentId={selectedDocumentId}
          onClose={() => setSelectedDocumentId(null)}
        />
      )}
    </main>
  );
}
