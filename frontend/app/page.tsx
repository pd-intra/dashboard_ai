"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import DocumentDetailModal from "@/components/DocumentDetailModal";
import DocumentList from "@/components/DocumentList";
import LLMSettingsModal from "@/components/LLMSettingsModal";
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
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);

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

  // Auto-dismiss the saved notice after ~4 s (M5 polish). The cleanup clears
  // the timer whenever the notice changes (re-save restarts it) or the
  // component unmounts, so no state is ever set after unmount. Reopening
  // the settings modal still clears it manually (openSettingsModal).
  useEffect(() => {
    if (settingsNotice === null) {
      return;
    }
    const timer = setTimeout(() => setSettingsNotice(null), 4_000);
    return () => clearTimeout(timer);
  }, [settingsNotice]);

  // If a document is deleted while its detail modal is open, close it.
  const handleDelete = async (id: string) => {
    const message = await removeDocument(id);
    if (message === null && selectedDocumentId === id) {
      setSelectedDocumentId(null);
    }
    return message;
  };

  const openSettingsModal = () => {
    setSettingsNotice(null);
    setSettingsModalOpen(true);
  };

  const handleSettingsSaved = () => {
    setSettingsModalOpen(false);
    setSettingsNotice("LLM settings saved.");
  };

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 p-8">
      <header className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-4">
          <h1 className="text-3xl font-semibold tracking-tight">Dashboard AI</h1>
          <div className="flex items-center gap-2">
            <Link
              href="/chat"
              className="rounded-md border border-neutral-300 px-3 py-2 text-sm font-medium text-neutral-700 hover:bg-neutral-100 hover:text-neutral-900"
            >
              Chat
            </Link>
            <button
              type="button"
              onClick={openSettingsModal}
              aria-label="LLM settings"
              title="LLM settings"
              className="rounded-md border border-neutral-300 p-2 text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.8}
                strokeLinecap="round"
                aria-hidden="true"
                className="h-5 w-5"
              >
                <circle cx="12" cy="12" r="3.4" />
                <path d="M12 2.8v2.6M12 18.6v2.6M2.8 12h2.6M18.6 12h2.6M5.4 5.4l1.9 1.9M16.7 16.7l1.9 1.9M18.6 5.4l-1.9 1.9M7.3 16.7l-1.9 1.9" />
              </svg>
            </button>
          </div>
        </div>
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
        {settingsNotice !== null && (
          <p role="status" aria-live="polite" className="text-sm text-green-700">
            {settingsNotice}
          </p>
        )}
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

      {settingsModalOpen && (
        <LLMSettingsModal
          onClose={() => setSettingsModalOpen(false)}
          onSaved={handleSettingsSaved}
        />
      )}
    </main>
  );
}
