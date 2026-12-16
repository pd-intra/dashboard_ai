"use client";

/**
 * /chat — LangGraph chat page (spec 02): conversation sidebar, streamed
 * ChatPanel, the dashboards column (DashboardGrid, spec 02 §M4) and a
 * header with a link home, the conversation title, the current model name
 * (GET /api/settings/llm) and the LLM settings gear (LLMSettingsModal
 * reused from the home page).
 *
 * Chat and dashboards sit side by side on large screens (chat first,
 * ~60/40) and stack on smaller ones. On lg+ the page fits the viewport
 * (fixed header) and the chat transcript and the dashboards column each
 * scroll in their own area; below lg the whole page scrolls. The SSE
 * `dashboard` events of the chat stream are merged into the dashboards
 * state (useDashboards.applyDashboardEvent), scoped to the selected
 * conversation: switching conversations swaps the panel, a new chat shows
 * an empty one.
 *
 * The selected conversation is persisted in localStorage (useChat), so a
 * refresh restores it — M3 roadmap criterion.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";

import ChatPanel from "@/components/ChatPanel";
import ConversationList from "@/components/ConversationList";
import DashboardGrid from "@/components/DashboardGrid";
import LLMSettingsModal from "@/components/LLMSettingsModal";
import { useChat } from "@/hooks/useChat";
import { useDashboards } from "@/hooks/useDashboards";
import { fetchLlmSettings } from "@/lib/api";
import type { DashboardEvent } from "@/lib/chatTypes";

export default function ChatPage() {
  // Hook cycle: useDashboards is scoped to the selected conversation (a
  // useChat output) while useChat forwards dashboard SSE events to
  // useDashboards. A stable forwarder reading the latest handler from a ref
  // breaks the cycle (same deferral pattern as useChat's onDashboardRef).
  const applyDashboardEventRef =
    useRef<((event: DashboardEvent) => void) | null>(null);
  const handleDashboardEvent = useCallback((event: DashboardEvent) => {
    applyDashboardEventRef.current?.(event);
  }, []);

  const chat = useChat({ onDashboard: handleDashboardEvent });
  const dashboards = useDashboards(chat.selectedId);

  useEffect(() => {
    applyDashboardEventRef.current = dashboards.applyDashboardEvent;
  }, [dashboards.applyDashboardEvent]);

  const [modelName, setModelName] = useState<string | null>(null);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);

  // Model name for the header; the header degrades gracefully on failure.
  useEffect(() => {
    let active = true;
    fetchLlmSettings()
      .then((settings) => {
        if (active) {
          setModelName(settings.model);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const refreshModelName = () => {
    fetchLlmSettings()
      .then((settings) => setModelName(settings.model))
      .catch(() => undefined);
  };

  const handleSettingsSaved = () => {
    setSettingsModalOpen(false);
    setSettingsNotice("LLM settings saved.");
    // Settings are hot-reloaded server-side: show the new model name.
    refreshModelName();
  };

  const selectedConversation = chat.conversations.find(
    (conversation) => conversation.id === chat.selectedId,
  );
  const title = chat.conversationMissing
    ? "Conversation unavailable"
    : (selectedConversation?.title ??
      (chat.selectedId === null ? "New chat" : "Chat"));

  return (
    // lg+: the page fills the viewport (fixed header, no document scroll);
    // the transcript and the dashboards column scroll in their own areas.
    // Below lg the page keeps its natural document scrolling.
    <div className="flex min-h-0 flex-1 flex-col md:flex-row lg:h-dvh lg:overflow-hidden">
      <aside className="max-h-40 shrink-0 overflow-y-auto border-b border-neutral-200 md:max-h-none md:w-64 md:border-b-0 md:border-r">
        <ConversationList
          conversations={chat.conversations}
          selectedId={chat.selectedId}
          loading={chat.conversationsLoading}
          error={chat.conversationsError}
          onSelect={chat.selectConversation}
          onNewChat={() => chat.selectConversation(null)}
        />
      </aside>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-3 border-b border-neutral-200 px-4 py-3">
          <Link
            href="/"
            className="shrink-0 rounded-md border border-neutral-300 px-2.5 py-1.5 text-sm text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900"
          >
            ← Home
          </Link>
          <h1 className="truncate text-lg font-semibold" title={title}>
            {title}
          </h1>
          {modelName !== null && (
            <span className="ml-auto hidden shrink-0 text-xs text-neutral-500 sm:inline">
              Model:{" "}
              <span className="font-mono text-neutral-700">{modelName}</span>
            </span>
          )}
          <button
            type="button"
            onClick={() => {
              setSettingsNotice(null);
              setSettingsModalOpen(true);
            }}
            aria-label="LLM settings"
            title="LLM settings"
            className={`rounded-md border border-neutral-300 p-2 text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900 ${
              modelName !== null ? "" : "ml-auto"
            }`}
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
        </header>

        {settingsNotice !== null && (
          <p
            role="status"
            aria-live="polite"
            className="border-b border-neutral-200 px-4 py-2 text-sm text-green-700"
          >
            {settingsNotice}
          </p>
        )}

        {/* Chat + dashboards: side by side on lg (chat first, ~60/40),
            stacked below on smaller screens (the page scrolls). */}
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:flex-none lg:basis-3/5">
            <ChatPanel
              messages={chat.messages}
              liveEntries={chat.liveEntries}
              messagesLoading={chat.messagesLoading}
              messagesError={chat.messagesError}
              conversationMissing={chat.conversationMissing}
              streamError={chat.streamError}
              isStreaming={chat.isStreaming}
              onSend={chat.send}
              onStop={chat.stop}
              onNewChat={() => chat.selectConversation(null)}
            />
          </div>

          <div className="min-h-0 min-w-0 shrink-0 overflow-y-auto border-t border-neutral-200 lg:basis-2/5 lg:border-l lg:border-t-0">
            <div className="p-4">
              <DashboardGrid
                dashboards={dashboards.dashboards}
                loading={dashboards.loading}
                error={dashboards.error}
                selected={dashboards.selected}
                onSelect={dashboards.select}
                onRename={dashboards.rename}
                onDelete={dashboards.remove}
              />
            </div>
          </div>
        </div>
      </div>

      {settingsModalOpen && (
        <LLMSettingsModal
          onClose={() => setSettingsModalOpen(false)}
          onSaved={handleSettingsSaved}
        />
      )}
    </div>
  );
}
