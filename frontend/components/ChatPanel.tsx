"use client";

/**
 * ChatPanel — streamed chat transcript + composer (spec 02 §Frontend
 * rendering). Renders the persisted history and the live (streaming)
 * transcript after it: assistant text as markdown bubbles (MarkdownMessage),
 * user text as plain-text bubbles with preserved line breaks, tool calls as
 * an indicator chip between `tool_call` and `tool_result` ("Searching
 * documents…" until the result arrives, then a compact outcome line).
 *
 * Composer: Enter sends, Shift+Enter inserts a newline; disabled while the
 * agent is streaming or when the selected conversation no longer exists.
 */

import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";

import type { LiveChatEntry } from "@/hooks/useChat";
import type { ChatMessage, ChatToolName } from "@/lib/chatTypes";
import MarkdownMessage from "@/components/MarkdownMessage";

/** Pending tool-call chip labels (shown between call and result). */
const TOOL_PENDING_LABELS: Record<ChatToolName, string> = {
  search_documents: "Searching documents…",
  list_documents: "Listing documents…",
  create_dashboard: "Building dashboard…",
  update_dashboard: "Updating dashboard…",
  remove_widget: "Removing widget…",
};

/** Compact labels once the tool result arrived. */
const TOOL_DONE_LABELS: Record<ChatToolName, string> = {
  search_documents: "Searched documents",
  list_documents: "Listed documents",
  create_dashboard: "Created dashboard",
  update_dashboard: "Updated dashboard",
  remove_widget: "Removed widget",
};

type ToolEntry = Extract<LiveChatEntry, { kind: "tool" }>;

/** Bubble shells: user = plain dark text, assistant = light markdown. */
const USER_BUBBLE_CLASS =
  "max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm bg-neutral-900 px-4 py-2 text-sm text-white";
const ASSISTANT_BUBBLE_CLASS =
  "max-w-[85%] break-words rounded-2xl rounded-bl-sm bg-neutral-100 px-4 py-2 text-sm text-neutral-900";

function MessageBubble({ message }: { message: ChatMessage }) {
  if (message.role === "user") {
    // User messages stay plain text (spec 02 §Frontend rendering, M3bis).
    return (
      <div className="flex justify-end">
        <p className={USER_BUBBLE_CLASS}>{message.content}</p>
      </div>
    );
  }
  return (
    <div className="flex justify-start">
      <div className={ASSISTANT_BUBBLE_CLASS}>
        <MarkdownMessage content={message.content} />
      </div>
    </div>
  );
}

function LiveTextBubble({ content }: { content: string }) {
  return (
    <div className="flex justify-start">
      <div className={ASSISTANT_BUBBLE_CLASS}>
        <MarkdownMessage content={content} />
      </div>
    </div>
  );
}

/** Tool indicator: pending chip while the result is open, outcome line after. */
function ToolIndicator({ entry }: { entry: ToolEntry }) {
  if (entry.result === null) {
    return (
      <div
        role="status"
        className="flex items-center gap-2 text-sm text-neutral-500"
      >
        <span
          aria-hidden="true"
          className="h-2 w-2 animate-pulse rounded-full bg-neutral-400"
        />
        {TOOL_PENDING_LABELS[entry.name]}
      </div>
    );
  }
  return (
    <p
      role="status"
      className={`text-xs ${
        entry.result.ok ? "text-neutral-500" : "text-red-700"
      }`}
    >
      {TOOL_DONE_LABELS[entry.name]} —{" "}
      {entry.result.ok ? "ok" : "failed"}: {entry.result.summary}
    </p>
  );
}

interface ChatPanelProps {
  /** Persisted history of the selected conversation (asc). */
  messages: ChatMessage[];
  /** Live transcript of the in-flight (or aborted) reply. */
  liveEntries: LiveChatEntry[];
  /** True while the history of a conversation is being fetched. */
  messagesLoading: boolean;
  /** Error from the last failed history fetch/refresh (null = healthy). */
  messagesError: string | null;
  /** True when the selected conversation no longer exists (404). */
  conversationMissing: boolean;
  /** Fatal stream/send error (null = healthy). */
  streamError: string | null;
  isStreaming: boolean;
  /** Sends a message (blank/while streaming: the hook ignores it). */
  onSend: (text: string) => void;
  /** Aborts the in-flight stream. */
  onStop: () => void;
  /** Offers a way out of the missing-conversation state. */
  onNewChat: () => void;
}

export default function ChatPanel({
  messages,
  liveEntries,
  messagesLoading,
  messagesError,
  conversationMissing,
  streamError,
  isStreaming,
  onSend,
  onStop,
  onNewChat,
}: ChatPanelProps) {
  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Follow the transcript (streaming deltas, new messages).
  useEffect(() => {
    const element = scrollRef.current;
    if (element !== null) {
      element.scrollTop = element.scrollHeight;
    }
  }, [messages, liveEntries, messagesLoading, isStreaming]);

  const composerDisabled = isStreaming || conversationMissing;

  const submit = () => {
    if (composerDisabled || draft.trim() === "") {
      return;
    }
    onSend(draft);
    setDraft("");
    textareaRef.current?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter sends; Shift+Enter (and IME composition) inserts a newline.
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      submit();
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submit();
  };

  const placeholder = conversationMissing
    ? "This conversation is unavailable."
    : isStreaming
      ? "Waiting for the reply…"
      : "Ask a question about your ingested documents…";

  const isEmpty =
    !messagesLoading &&
    messages.length === 0 &&
    liveEntries.length === 0 &&
    !conversationMissing;

  return (
    <section aria-label="Chat" className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        aria-busy={isStreaming}
        className="flex-1 overflow-y-auto p-4"
      >
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3">
          {messagesLoading && (
            <p role="status" className="animate-pulse text-sm text-neutral-500">
              Loading conversation…
            </p>
          )}
          {messagesError !== null && (
            <p role="alert" className="text-sm text-red-700">
              {messagesError}
            </p>
          )}
          {conversationMissing && (
            <div
              role="status"
              className="rounded-lg border border-neutral-300 p-4 text-sm"
            >
              <p>This conversation no longer exists.</p>
              <button
                type="button"
                onClick={onNewChat}
                className="mt-2 rounded-md bg-neutral-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-neutral-700"
              >
                Start a new conversation
              </button>
            </div>
          )}
          {isEmpty && (
            <p className="py-8 text-center text-sm text-neutral-500">
              Ask a question about your ingested documents to get started.
            </p>
          )}

          {messages.map((message) => (
            <MessageBubble key={message.id} message={message} />
          ))}

          <div aria-live="polite" className="flex flex-col gap-3">
            {liveEntries.map((entry, index) =>
              entry.kind === "text" ? (
                <LiveTextBubble key={index} content={entry.content} />
              ) : (
                <ToolIndicator key={index} entry={entry} />
              ),
            )}
          </div>

          {streamError !== null && (
            <p role="alert" className="text-sm text-red-700">
              {streamError}
            </p>
          )}
        </div>
      </div>

      <form
        onSubmit={handleSubmit}
        className="border-t border-neutral-200 p-4"
      >
        <div className="mx-auto flex w-full max-w-3xl items-end gap-2">
          <textarea
            ref={textareaRef}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleKeyDown}
            disabled={composerDisabled}
            placeholder={placeholder}
            aria-label="Chat message"
            rows={2}
            className="w-full flex-1 resize-none rounded-md border border-neutral-300 px-3 py-2 text-sm disabled:cursor-not-allowed disabled:bg-neutral-50 disabled:text-neutral-400"
          />
          {isStreaming ? (
            <button
              type="button"
              onClick={onStop}
              className="rounded-md border border-neutral-300 px-4 py-2 text-sm font-medium text-neutral-700 hover:bg-neutral-100"
            >
              Stop
            </button>
          ) : (
            <button
              type="submit"
              disabled={composerDisabled || draft.trim() === ""}
              className="rounded-md bg-neutral-900 px-4 py-2 text-sm font-medium text-white hover:bg-neutral-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Send
            </button>
          )}
        </div>
        <p className="mx-auto mt-1 w-full max-w-3xl text-xs text-neutral-500">
          Enter to send, Shift+Enter for a new line.
        </p>
      </form>
    </section>
  );
}
