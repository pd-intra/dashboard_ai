"use client";

/**
 * DashboardGrid — the dashboards column of the /chat page (spec 02 §M4):
 * dashboard picker (when several exist), inline rename, delete with
 * confirm, and the selected dashboard's widgets rendered as a stacked
 * grid of WidgetChart cards. Dashboards are built by the chat agent; this
 * column only displays and manages them (spec 02: rename, delete, reload
 * on startup — drag & drop is out of scope per the roadmap).
 */

import { useState, type FormEvent, type KeyboardEvent } from "react";

import WidgetChart from "@/components/WidgetChart";
import { formatDateTime } from "@/lib/format";
import type { Dashboard } from "@/lib/widgets";

interface DashboardGridProps {
  dashboards: Dashboard[];
  /** True until the first list fetch settles. */
  loading: boolean;
  /** Error from the last failed list fetch (null = healthy). */
  error: string | null;
  /** Selected dashboard (null = none exists yet). */
  selected: Dashboard | null;
  /** Selects a dashboard by id. */
  onSelect: (id: string) => void;
  /** Renames a dashboard; resolves with an error message or null. */
  onRename: (id: string, title: string) => Promise<string | null>;
  /** Deletes a dashboard; resolves with an error message or null. */
  onDelete: (id: string) => Promise<string | null>;
}

export default function DashboardGrid({
  dashboards,
  loading,
  error,
  selected,
  onSelect,
  onRename,
  onDelete,
}: DashboardGridProps) {
  const [renaming, setRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const startRename = () => {
    if (selected === null) {
      return;
    }
    setActionError(null);
    setDraftTitle(selected.title);
    setRenaming(true);
  };

  const cancelRename = () => {
    setRenaming(false);
    setDraftTitle("");
    setActionError(null);
  };

  const submitRename = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (selected === null || busy) {
      return;
    }
    const title = draftTitle.trim();
    if (title === "") {
      setActionError("The title cannot be empty.");
      return;
    }
    if (title === selected.title) {
      cancelRename();
      return;
    }
    setBusy(true);
    setActionError(null);
    const message = await onRename(selected.id, title);
    setBusy(false);
    if (message === null) {
      setRenaming(false);
      setDraftTitle("");
    } else {
      setActionError(message);
    }
  };

  const renameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      cancelRename();
    }
  };

  const handleDelete = () => {
    if (selected === null || busy) {
      return;
    }
    const confirmed = window.confirm(
      `Delete dashboard "${selected.title}"? This removes all its widgets.`,
    );
    if (!confirmed) {
      return;
    }
    setBusy(true);
    setActionError(null);
    void (async () => {
      const message = await onDelete(selected.id);
      setBusy(false);
      if (message !== null) {
        setActionError(message);
      }
    })();
  };

  return (
    <section aria-label="Dashboards" className="w-full">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">
          Dashboards
          {dashboards.length > 0 && (
            <span className="ml-2 text-sm font-normal text-neutral-500">
              {dashboards.length}
            </span>
          )}
        </h2>
        {dashboards.length > 1 && selected !== null && (
          <label className="ml-auto flex items-center gap-2 text-xs text-neutral-600">
            <span className="sr-only">Select dashboard</span>
            <select
              value={selected.id}
              onChange={(event) => onSelect(event.target.value)}
              className="max-w-48 rounded border border-neutral-300 bg-white px-2 py-1 text-xs text-neutral-800"
            >
              {dashboards.map((dashboard) => (
                <option key={dashboard.id} value={dashboard.id}>
                  {dashboard.title}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {loading && (
        <p role="status" className="mt-3 animate-pulse text-sm text-neutral-500">
          Loading dashboards…
        </p>
      )}

      {!loading && error !== null && (
        <p role="alert" className="mt-3 text-sm text-red-700">
          {error}
        </p>
      )}

      {!loading && error === null && selected === null && (
        <p className="mt-3 text-sm text-neutral-500">
          No dashboards yet — ask the agent to build one.
        </p>
      )}

      {selected !== null && (
        <div className="mt-3">
          <div className="flex flex-wrap items-center gap-2">
            {renaming ? (
              <form
                onSubmit={(event) => void submitRename(event)}
                className="flex min-w-0 flex-1 items-center gap-2"
              >
                <input
                  type="text"
                  value={draftTitle}
                  onChange={(event) => setDraftTitle(event.target.value)}
                  onKeyDown={renameKeyDown}
                  aria-label="Dashboard title"
                  autoFocus
                  className="min-w-0 flex-1 rounded border border-neutral-300 px-2 py-1 text-sm"
                />
                <button
                  type="submit"
                  disabled={busy || draftTitle.trim() === ""}
                  className="rounded border border-neutral-300 px-2.5 py-1 text-xs font-medium hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Save
                </button>
                <button
                  type="button"
                  onClick={cancelRename}
                  className="rounded border border-neutral-300 px-2.5 py-1 text-xs font-medium hover:bg-neutral-100"
                >
                  Cancel
                </button>
              </form>
            ) : (
              <>
                <h3
                  className="min-w-0 flex-1 truncate text-base font-semibold"
                  title={selected.title}
                >
                  {selected.title}
                </h3>
                <button
                  type="button"
                  onClick={startRename}
                  className="rounded border border-neutral-300 px-2.5 py-1 text-xs font-medium hover:bg-neutral-100"
                >
                  Rename
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleDelete}
                  className="rounded border border-red-300 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Delete
                </button>
              </>
            )}
          </div>

          <p className="mt-1 text-xs text-neutral-500">
            Updated {formatDateTime(selected.updated_at)} ·{" "}
            {selected.widgets.length} widget
            {selected.widgets.length === 1 ? "" : "s"}
          </p>

          {actionError !== null && (
            <p role="alert" className="mt-2 text-sm text-red-700">
              {actionError}
            </p>
          )}

          {selected.widgets.length === 0 ? (
            <p className="mt-3 text-sm text-neutral-500">
              This dashboard has no widgets yet.
            </p>
          ) : (
            <div className="mt-3 space-y-4">
              {selected.widgets.map((widget) => (
                <WidgetChart key={widget.id} widget={widget} />
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
