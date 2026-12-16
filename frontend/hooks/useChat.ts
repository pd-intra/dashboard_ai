"use client";

/**
 * useChat — chat session state for the /chat page (spec 02).
 *
 * Owns: the conversation list (GET /api/conversations), the selected
 * conversation (persisted in localStorage so a refresh restores it — M3
 * roadmap criterion), the message history, and the SSE stream of the agent
 * reply (lib/sse.ts).
 *
 * Streaming model: the persisted history (`messages`) plus a live transcript
 * (`liveEntries`) rendered after it. `delta` events append to the live
 * transcript; a `tool_call` opens a tool entry (indicator chip) that a
 * matching `tool_result` closes. When the stream terminates normally, the
 * conversation is reloaded from the server (source of truth) and the live
 * transcript is dropped. Aborting (stop button, switching conversation,
 * unmount) keeps the partial transcript visible.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import {
  ApiError,
  fetchConversation,
  getErrorMessage,
  listConversations,
} from "@/lib/api";
import type {
  ChatMessage,
  ChatToolName,
  ChatToolResult,
  Conversation,
  DashboardEvent,
} from "@/lib/chatTypes";
import { streamChat } from "@/lib/sse";

/** localStorage key of the selected conversation (restored on refresh). */
const CONVERSATION_STORAGE_KEY = "dashboard_ai:selected_conversation_id";

/** One entry of the live (streaming) transcript, rendered after history. */
export type LiveChatEntry =
  | { kind: "text"; content: string }
  | { kind: "tool"; name: ChatToolName; result: ChatToolResult | null };

export interface UseChatResult {
  conversations: Conversation[];
  /** True until the first list fetch settles. */
  conversationsLoading: boolean;
  /** Error from the most recent failed list fetch (null = healthy). */
  conversationsError: string | null;
  refreshConversations: () => Promise<void>;
  /** Selected conversation id (null = new chat); persisted. */
  selectedId: string | null;
  /** Selects a conversation (id) or starts a new chat (null). */
  selectConversation: (id: string | null) => void;
  /** Persisted message history of the selected conversation (asc). */
  messages: ChatMessage[];
  messagesLoading: boolean;
  messagesError: string | null;
  /** True when the selected conversation no longer exists (404). */
  conversationMissing: boolean;
  /** Live transcript of the in-flight (or aborted) reply. */
  liveEntries: LiveChatEntry[];
  isStreaming: boolean;
  /** Fatal stream/send error message (null = healthy). */
  streamError: string | null;
  /** Sends a message; no-op while streaming or when empty/blank. */
  send: (text: string) => void;
  /** Aborts the in-flight stream (partial answer stays visible). */
  stop: () => void;
}

function readStoredConversationId(): string | null {
  try {
    const stored = window.localStorage.getItem(CONVERSATION_STORAGE_KEY);
    return stored === null || stored === "" ? null : stored;
  } catch {
    return null; // Storage unavailable (private mode): best-effort feature.
  }
}

function writeStoredConversationId(id: string | null): void {
  try {
    if (id === null) {
      window.localStorage.removeItem(CONVERSATION_STORAGE_KEY);
    } else {
      window.localStorage.setItem(CONVERSATION_STORAGE_KEY, id);
    }
  } catch {
    // Ignore: persistence is best-effort.
  }
}

export interface UseChatOptions {
  /**
   * Forwarded to the stream callbacks: invoked for every validated `dashboard`
   * SSE event (M4). The caller (page) merges it into the dashboards state.
   */
  onDashboard?: (event: DashboardEvent) => void;
}

export function useChat(options?: UseChatOptions): UseChatResult {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationsLoading, setConversationsLoading] = useState(true);
  const [conversationsError, setConversationsError] = useState<string | null>(
    null,
  );

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [conversationMissing, setConversationMissing] = useState(false);

  const [liveEntries, setLiveEntries] = useState<LiveChatEntry[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);

  /** Mirrors selectedId for use inside stream callbacks. */
  const selectedIdRef = useRef<string | null>(null);
  /** Abort controller of the in-flight stream. */
  const abortRef = useRef<AbortController | null>(null);
  /** True while a stream is being read (synchronous guard). */
  const streamingRef = useRef(false);
  /** Conversation the in-flight stream belongs to (set from `meta`). */
  const streamConvIdRef = useRef<string | null>(null);
  /** Guards against stale history/reload responses (later call wins). */
  const historySeqRef = useRef(0);
  const mountedRef = useRef(false);
  /** Latest onDashboard callback (kept out of the send dependency chain). */
  const onDashboardRef = useRef(options?.onDashboard);
  useEffect(() => {
    onDashboardRef.current = options?.onDashboard;
  }, [options?.onDashboard]);

  const refreshConversations = useCallback(async () => {
    try {
      const list = await listConversations();
      if (mountedRef.current) {
        setConversations(list);
        setConversationsError(null);
      }
    } catch (err) {
      if (mountedRef.current) {
        setConversationsError(
          getErrorMessage(err, "Failed to load the conversations."),
        );
      }
    } finally {
      if (mountedRef.current) {
        setConversationsLoading(false);
      }
    }
  }, []);

  /**
   * Loads the history of a conversation (user-initiated selection). Any
   * in-flight stream is aborted: the partial answer stays in the server-side
   * checkpointer and reappears when the conversation is reopened.
   */
  const loadConversation = useCallback(async (id: string | null) => {
    abortRef.current?.abort();
    const seq = ++historySeqRef.current;
    setLiveEntries([]);
    setStreamError(null);
    setConversationMissing(false);
    if (id === null) {
      setMessages([]);
      setMessagesLoading(false);
      setMessagesError(null);
      return;
    }
    setMessagesLoading(true);
    setMessagesError(null);
    try {
      const detail = await fetchConversation(id);
      if (seq !== historySeqRef.current) {
        return; // A newer selection/reload superseded this response.
      }
      setMessages(detail.messages);
    } catch (err) {
      if (seq !== historySeqRef.current) {
        return;
      }
      if (err instanceof ApiError && err.status === 404) {
        setConversationMissing(true);
        setMessages([]);
      } else {
        setMessagesError(
          getErrorMessage(err, "Failed to load the conversation."),
        );
      }
    } finally {
      if (seq === historySeqRef.current) {
        setMessagesLoading(false);
      }
    }
  }, []);

  /**
   * Passive reload after a completed stream: replaces the history with the
   * server-persisted transcript and drops the live one. Unlike
   * loadConversation it never aborts a stream and never touches the
   * loading flag (the transcript is already visible).
   */
  const reloadConversation = useCallback(async (id: string) => {
    const seq = ++historySeqRef.current;
    try {
      const detail = await fetchConversation(id);
      if (seq !== historySeqRef.current) {
        return;
      }
      setMessages(detail.messages);
      setLiveEntries([]);
      setMessagesError(null);
    } catch (err) {
      if (seq !== historySeqRef.current) {
        return;
      }
      // Keep the visible transcript; surface the refresh failure.
      setMessagesError(
        getErrorMessage(err, "Failed to refresh the conversation."),
      );
    }
  }, []);

  const selectConversation = useCallback(
    (id: string | null) => {
      if (id === selectedIdRef.current) {
        return; // Already selected: never abort a stream on a no-op click.
      }
      selectedIdRef.current = id;
      setSelectedId(id);
      writeStoredConversationId(id);
      void loadConversation(id);
    },
    [loadConversation],
  );

  const send = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (trimmed === "" || streamingRef.current) {
        return;
      }

      // A new send aborts any in-flight stream and invalidates pending
      // history reloads (their responses would be stale).
      abortRef.current?.abort();
      historySeqRef.current += 1;

      const controller = new AbortController();
      abortRef.current = controller;
      streamingRef.current = true;
      streamConvIdRef.current = selectedIdRef.current;
      setIsStreaming(true);
      setStreamError(null);
      setLiveEntries([]);

      // Optimistic user message (replaced by the server truth on reload).
      const optimistic: ChatMessage = {
        id: `pending-user-${Date.now()}`,
        role: "user",
        content: trimmed,
        created_at: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, optimistic]);

      let fatal = false;

      void (async () => {
        try {
          await streamChat(
            {
              conversationId: selectedIdRef.current,
              message: trimmed,
            },
            {
              onMeta: ({ conversation_id }) => {
                streamConvIdRef.current = conversation_id;
                if (selectedIdRef.current === null) {
                  // New conversation created: adopt it as the selection
                  // (without reloading — the stream is still in flight).
                  selectedIdRef.current = conversation_id;
                  setSelectedId(conversation_id);
                  writeStoredConversationId(conversation_id);
                  void refreshConversations();
                }
              },
              onDelta: ({ content }) => {
                setLiveEntries((prev) => {
                  const last = prev[prev.length - 1];
                  if (last !== undefined && last.kind === "text") {
                    return [
                      ...prev.slice(0, -1),
                      { kind: "text", content: last.content + content },
                    ];
                  }
                  return [...prev, { kind: "text", content }];
                });
              },
              onToolCall: ({ name }) => {
                setLiveEntries((prev) => [
                  ...prev,
                  { kind: "tool", name, result: null },
                ]);
              },
              onToolResult: (result) => {
                setLiveEntries((prev) => {
                  const last = prev[prev.length - 1];
                  if (
                    last === undefined ||
                    last.kind !== "tool" ||
                    last.result !== null
                  ) {
                    return prev; // No open tool call: ignore.
                  }
                  return [...prev.slice(0, -1), { ...last, result }];
                });
              },
              onDashboard: (event) => {
                onDashboardRef.current?.(event);
              },
              onError: ({ message }) => {
                fatal = true;
                setStreamError(message);
              },
              onDone: () => undefined,
            },
            controller.signal,
          );
        } catch (err) {
          if (!controller.signal.aborted) {
            fatal = true;
            setStreamError(getErrorMessage(err, "Failed to send the message."));
          }
        } finally {
          streamingRef.current = false;
          setIsStreaming(false);
          if (abortRef.current === controller) {
            abortRef.current = null;
          }
          const convId = streamConvIdRef.current;
          streamConvIdRef.current = null;
          // Normal completion: reload the persisted transcript. On abort or
          // fatal error the partial live transcript stays visible.
          if (convId !== null && !controller.signal.aborted && !fatal) {
            void reloadConversation(convId);
          }
        }
      })();
    },
    [refreshConversations, reloadConversation],
  );

  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  // Mount: restore the selected conversation from localStorage and load the
  // list; abort any stream on unmount. The work runs in a deferred callback
  // (same pattern as useDocuments) so no state is set synchronously inside
  // the effect body.
  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) {
        return;
      }
      const saved = readStoredConversationId();
      if (saved !== null) {
        selectedIdRef.current = saved;
        setSelectedId(saved);
        void loadConversation(saved);
      }
      void refreshConversations();
    }, 0);
    return () => {
      cancelled = true;
      mountedRef.current = false;
      clearTimeout(timer);
      abortRef.current?.abort();
    };
  }, [loadConversation, refreshConversations]);

  return {
    conversations,
    conversationsLoading,
    conversationsError,
    refreshConversations,
    selectedId,
    selectConversation,
    messages,
    messagesLoading,
    messagesError,
    conversationMissing,
    liveEntries,
    isStreaming,
    streamError,
    send,
    stop,
  };
}
