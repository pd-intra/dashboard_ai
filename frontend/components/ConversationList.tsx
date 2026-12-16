"use client";

/**
 * ConversationList — sidebar of past conversations (spec 02 §/chat): a
 * "New chat" action plus conversations ordered by most recent update;
 * selecting one loads its messages (the hook aborts any in-flight stream).
 */

import { formatDateTime } from "@/lib/format";
import type { Conversation } from "@/lib/chatTypes";

interface ConversationListProps {
  conversations: Conversation[];
  /** Currently selected conversation (null = new chat). */
  selectedId: string | null;
  /** True until the first list fetch settles. */
  loading: boolean;
  /** Error from the last failed list fetch (null = healthy). */
  error: string | null;
  /** Loads a conversation (and aborts any in-flight stream). */
  onSelect: (id: string) => void;
  /** Clears the selection and starts a new conversation. */
  onNewChat: () => void;
}

export default function ConversationList({
  conversations,
  selectedId,
  loading,
  error,
  onSelect,
  onNewChat,
}: ConversationListProps) {
  return (
    <nav aria-label="Conversations" className="flex h-full flex-col gap-2 p-3">
      <button
        type="button"
        onClick={onNewChat}
        className="rounded-md bg-neutral-900 px-3 py-2 text-sm font-medium text-white hover:bg-neutral-700"
      >
        + New chat
      </button>

      {loading && (
        <p role="status" className="animate-pulse px-1 text-sm text-neutral-500">
          Loading conversations…
        </p>
      )}
      {error !== null && (
        <p role="alert" className="px-1 text-sm text-red-700">
          {error}
        </p>
      )}
      {!loading && error === null && conversations.length === 0 && (
        <p className="px-1 text-sm text-neutral-500">No conversations yet.</p>
      )}

      {conversations.length > 0 && (
        <ul className="flex-1 space-y-1 overflow-y-auto">
          {conversations.map((conversation) => {
            const selected = conversation.id === selectedId;
            return (
              <li key={conversation.id}>
                <button
                  type="button"
                  onClick={() => onSelect(conversation.id)}
                  aria-current={selected ? "true" : undefined}
                  className={`w-full rounded-md px-3 py-2 text-left ${
                    selected ? "bg-neutral-100" : "hover:bg-neutral-50"
                  }`}
                >
                  <span
                    className="block truncate text-sm font-medium"
                    title={conversation.title}
                  >
                    {conversation.title}
                  </span>
                  <span className="block text-xs text-neutral-500">
                    {formatDateTime(conversation.updated_at)}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </nav>
  );
}
