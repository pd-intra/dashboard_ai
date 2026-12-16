/**
 * useChat hook (spec 02): conversation list state, the localStorage-persisted
 * selection (M3 roadmap criterion "conversation restored after refresh"),
 * message history loading (404 -> conversationMissing), and the full SSE
 * stream lifecycle: optimistic send, meta adoption of a new conversation,
 * delta accumulation, tool open/close, reload-on-completion, fatal errors,
 * and abort semantics (stop, switching, unmount).
 *
 * lib/api and lib/sse are mocked: no real network is ever touched. Fake
 * timers make the deferred mount work deterministic.
 */

import { act, cleanup, renderHook } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { useChat } from "@/hooks/useChat";
import { ApiError, fetchConversation, listConversations } from "@/lib/api";
import { streamChat, type ChatStreamCallbacks } from "@/lib/sse";
import type {
  ChatMessage,
  Conversation,
  ConversationDetail,
} from "@/lib/chatTypes";
import type { Dashboard } from "@/lib/widgets";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    listConversations: vi.fn(),
    fetchConversation: vi.fn(),
  };
});

vi.mock("@/lib/sse", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sse")>();
  return {
    ...actual,
    streamChat: vi.fn(),
  };
});

const listConversationsMock = vi.mocked(listConversations);
const fetchConversationMock = vi.mocked(fetchConversation);
const streamChatMock = vi.mocked(streamChat);

/** localStorage key of the selected conversation (production constant). */
const STORAGE_KEY = "dashboard_ai:selected_conversation_id";

/** Frozen conversation shape (fixtures.ts only covers documents). */
const CREATED_AT = "2026-01-15T12:30:00.000Z";

function makeConversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: "conv-1",
    title: "Quarterly revenue",
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
    ...overrides,
  };
}

function makeConversationDetail(
  overrides: Partial<ConversationDetail> = {},
): ConversationDetail {
  const { messages, ...conversationOverrides } = overrides;
  return {
    ...makeConversation(conversationOverrides),
    messages: messages ?? [],
  };
}

function makeChatMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "msg-1",
    role: "user",
    content: "What is the total revenue?",
    created_at: CREATED_AT,
    ...overrides,
  };
}

/**
 * Runs the fake timers and flushes the chained microtasks of the stream
 * pipeline (stream end -> finally block -> reload -> state updates).
 */
async function tick(ms = 1): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 12; i += 1) {
      await Promise.resolve();
    }
  });
}

/** A streamChat stub that runs the given script against the callbacks. */
function stubStream(script: (callbacks: ChatStreamCallbacks) => void): void {
  streamChatMock.mockImplementation(async (_request, callbacks) => {
    script(callbacks);
  });
}

/** A stream that stays in flight (one delta sent) until the signal aborts. */
function stubInFlightStream(): void {
  streamChatMock.mockImplementation(async (_request, callbacks, signal) => {
    callbacks.onDelta({ content: "partial answer" });
    await new Promise<void>((resolve) => {
      if (signal?.aborted === true) {
        resolve();
        return;
      }
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  listConversationsMock.mockReset();
  fetchConversationMock.mockReset();
  streamChatMock.mockReset();
  listConversationsMock.mockResolvedValue([]);
  fetchConversationMock.mockResolvedValue(makeConversationDetail());
  streamChatMock.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("useChat — conversation list", () => {
  it("loads the list on mount and clears the loading flag", async () => {
    const conversations = [
      makeConversation(),
      makeConversation({ id: "conv-2", title: "Headcount" }),
    ];
    listConversationsMock.mockResolvedValue(conversations);

    const { result } = renderHook(() => useChat());
    expect(result.current.conversationsLoading).toBe(true);
    expect(result.current.conversations).toEqual([]);

    await tick();

    expect(listConversationsMock).toHaveBeenCalledTimes(1);
    expect(result.current.conversations).toEqual(conversations);
    expect(result.current.conversationsLoading).toBe(false);
    expect(result.current.conversationsError).toBeNull();
  });

  it("exposes the error when the list fetch fails", async () => {
    listConversationsMock.mockRejectedValueOnce(new Error("Backend unavailable"));

    const { result } = renderHook(() => useChat());
    await tick();

    expect(result.current.conversationsError).toBe("Backend unavailable");
    expect(result.current.conversationsLoading).toBe(false);
  });

  it("refreshConversations() re-fetches the list on demand", async () => {
    const { result } = renderHook(() => useChat());
    await tick();
    expect(listConversationsMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.refreshConversations();
    });
    expect(listConversationsMock).toHaveBeenCalledTimes(2);
  });
});

describe("useChat — selection persistence", () => {
  it("restores the selected conversation from localStorage on mount", async () => {
    window.localStorage.setItem(STORAGE_KEY, "conv-1");
    const detail = makeConversationDetail({
      messages: [makeChatMessage()],
    });
    fetchConversationMock.mockResolvedValue(detail);

    const { result } = renderHook(() => useChat());
    await tick();

    expect(result.current.selectedId).toBe("conv-1");
    expect(fetchConversationMock).toHaveBeenCalledWith("conv-1");
    expect(result.current.messages).toEqual(detail.messages);
    expect(result.current.conversationMissing).toBe(false);
  });

  it("treats an empty stored id as no selection", async () => {
    window.localStorage.setItem(STORAGE_KEY, "");

    const { result } = renderHook(() => useChat());
    await tick();

    expect(result.current.selectedId).toBeNull();
    expect(fetchConversationMock).not.toHaveBeenCalled();
  });

  it("keeps working when localStorage reads throw (private mode)", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("Storage denied");
    });

    const { result } = renderHook(() => useChat());
    await tick();

    expect(result.current.selectedId).toBeNull();
    expect(result.current.conversationsLoading).toBe(false);
  });

  it("selectConversation loads the conversation and persists the id", async () => {
    const { result } = renderHook(() => useChat());
    await tick();

    const detail = makeConversationDetail({
      id: "conv-2",
      messages: [makeChatMessage({ id: "msg-2" })],
    });
    fetchConversationMock.mockResolvedValue(detail);

    act(() => {
      result.current.selectConversation("conv-2");
    });
    await tick();

    expect(result.current.selectedId).toBe("conv-2");
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("conv-2");
    expect(fetchConversationMock).toHaveBeenCalledWith("conv-2");
    expect(result.current.messages).toEqual(detail.messages);
    expect(result.current.messagesLoading).toBe(false);
  });

  it("selectConversation with the already-selected id is a no-op", async () => {
    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.selectConversation("conv-1");
    });
    await tick();
    expect(fetchConversationMock).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.selectConversation("conv-1");
    });
    await tick();
    expect(fetchConversationMock).toHaveBeenCalledTimes(1);
  });

  it("selectConversation(null) clears the history and removes the stored id", async () => {
    window.localStorage.setItem(STORAGE_KEY, "conv-1");

    const { result } = renderHook(() => useChat());
    await tick(); // Restores conv-1 and loads its (empty) history.
    expect(result.current.messagesLoading).toBe(false);

    act(() => {
      result.current.selectConversation(null);
    });
    await tick();

    expect(result.current.selectedId).toBeNull();
    expect(result.current.messages).toEqual([]);
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(fetchConversationMock).toHaveBeenCalledTimes(1); // Only the restore.
  });

  it("marks the conversation missing when the history fetch 404s", async () => {
    window.localStorage.setItem(STORAGE_KEY, "gone");
    fetchConversationMock.mockRejectedValueOnce(
      new ApiError(404, "Conversation not found"),
    );

    const { result } = renderHook(() => useChat());
    await tick();

    expect(result.current.conversationMissing).toBe(true);
    expect(result.current.messages).toEqual([]);
    expect(result.current.messagesError).toBeNull();
  });

  it("surfaces a non-404 history failure as messagesError", async () => {
    window.localStorage.setItem(STORAGE_KEY, "conv-1");
    fetchConversationMock.mockRejectedValueOnce(new Error("Backend busy"));

    const { result } = renderHook(() => useChat());
    await tick();

    expect(result.current.messagesError).toBe("Backend busy");
    expect(result.current.conversationMissing).toBe(false);
  });

  it("drops a stale history response superseded by a newer selection", async () => {
    let resolveSlow: ((detail: ConversationDetail) => void) | null = null;
    const slow = new Promise<ConversationDetail>((resolve) => {
      resolveSlow = resolve;
    });
    fetchConversationMock.mockImplementationOnce(() => slow);
    fetchConversationMock.mockResolvedValueOnce(
      makeConversationDetail({
        id: "conv-2",
        messages: [makeChatMessage({ id: "msg-2", content: "Second" })],
      }),
    );

    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.selectConversation("conv-1"); // Slow fetch starts.
    });
    await tick();
    act(() => {
      result.current.selectConversation("conv-2"); // Supersedes conv-1.
    });
    await tick();
    expect(result.current.messages[0]?.content).toBe("Second");

    // The stale conv-1 response arrives late: it must not overwrite.
    act(() => {
      resolveSlow?.(
        makeConversationDetail({
          id: "conv-1",
          messages: [makeChatMessage({ id: "msg-1", content: "First" })],
        }),
      );
    });
    await tick();

    expect(result.current.messages[0]?.content).toBe("Second");
  });
});

describe("useChat — sending", () => {
  it("ignores blank messages", async () => {
    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.send("   ");
    });
    await tick();

    expect(streamChatMock).not.toHaveBeenCalled();
    expect(result.current.isStreaming).toBe(false);
    expect(result.current.messages).toEqual([]);
  });

  it("appends an optimistic user message and starts the stream", async () => {
    stubStream(() => undefined);

    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.send("  Hello there  ");
    });

    expect(result.current.isStreaming).toBe(true);
    expect(result.current.messages).toHaveLength(1);
    const optimistic = result.current.messages[0];
    expect(optimistic?.role).toBe("user");
    expect(optimistic?.content).toBe("Hello there"); // Trimmed.
    expect(optimistic?.id).toMatch(/^pending-user-/);
    expect(streamChatMock).toHaveBeenCalledTimes(1);
    expect(streamChatMock.mock.calls[0]?.[0]).toEqual({
      conversationId: null,
      message: "Hello there",
    });
  });

  it("ignores a send while a stream is in flight", async () => {
    stubInFlightStream();

    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.send("first");
    });
    await tick();
    act(() => {
      result.current.send("second");
    });
    await tick();

    expect(streamChatMock).toHaveBeenCalledTimes(1);
  });

  it("adopts the new conversation id from meta and persists it", async () => {
    stubStream((callbacks) => {
      callbacks.onMeta({ conversation_id: "conv-9" });
    });

    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.send("Hello");
    });
    await tick();

    expect(result.current.selectedId).toBe("conv-9");
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("conv-9");
    // Mount load + refresh triggered by the meta adoption.
    expect(listConversationsMock).toHaveBeenCalledTimes(2);
  });

  it("accumulates consecutive deltas into a single live text entry", async () => {
    stubStream((callbacks) => {
      callbacks.onDelta({ content: "The total" });
      callbacks.onDelta({ content: " revenue" });
      callbacks.onDelta({ content: " is 42." });
    });

    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.send("What is the total revenue?");
    });
    await tick();

    expect(result.current.liveEntries).toEqual([
      { kind: "text", content: "The total revenue is 42." },
    ]);
  });

  it("opens a tool entry on tool_call and closes it on tool_result", async () => {
    stubStream((callbacks) => {
      callbacks.onToolCall({ name: "search_documents" });
      callbacks.onToolResult({
        name: "search_documents",
        ok: true,
        summary: "3 matching chunks",
      });
      callbacks.onToolCall({ name: "list_documents" });
    });

    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.send("Search the documents");
    });
    await tick();

    expect(result.current.liveEntries).toEqual([
      {
        kind: "tool",
        name: "search_documents",
        result: {
          name: "search_documents",
          ok: true,
          summary: "3 matching chunks",
        },
      },
      { kind: "tool", name: "list_documents", result: null },
    ]);
  });

  it("starts a new live text entry after a tool entry", async () => {
    stubStream((callbacks) => {
      callbacks.onToolCall({ name: "search_documents" });
      callbacks.onToolResult({
        name: "search_documents",
        ok: true,
        summary: "3 matching chunks",
      });
      callbacks.onDelta({ content: "Answer based on the documents." });
    });

    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.send("Search the documents");
    });
    await tick();

    const entries = result.current.liveEntries;
    expect(entries).toHaveLength(2);
    expect(entries[1]).toEqual({
      kind: "text",
      content: "Answer based on the documents.",
    });
  });

  it("ignores a tool_result with no open tool call", async () => {
    stubStream((callbacks) => {
      callbacks.onToolResult({
        name: "search_documents",
        ok: true,
        summary: "orphan",
      });
      callbacks.onToolCall({ name: "search_documents" });
      callbacks.onToolResult({
        name: "search_documents",
        ok: true,
        summary: "real",
      });
    });

    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.send("Search");
    });
    await tick();

    expect(result.current.liveEntries).toEqual([
      {
        kind: "tool",
        name: "search_documents",
        result: { name: "search_documents", ok: true, summary: "real" },
      },
    ]);
  });

  it("reloads the server transcript when the stream completes normally", async () => {
    window.localStorage.setItem(STORAGE_KEY, "conv-1");
    const initial = makeConversationDetail({ messages: [makeChatMessage()] });
    const refreshed = makeConversationDetail({
      messages: [
        makeChatMessage({ id: "msg-1" }),
        makeChatMessage({
          id: "msg-2",
          role: "assistant",
          content: "The total revenue is 42.",
        }),
      ],
    });
    fetchConversationMock
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(refreshed);
    stubStream((callbacks) => {
      callbacks.onMeta({ conversation_id: "conv-1" });
      callbacks.onDelta({ content: "partial" });
      callbacks.onDone();
    });

    const { result } = renderHook(() => useChat());
    await tick(); // Restore loads the initial history.
    expect(result.current.messages).toEqual(initial.messages);

    act(() => {
      result.current.send("What is the total revenue?");
    });
    await tick();

    expect(fetchConversationMock).toHaveBeenCalledTimes(2);
    expect(fetchConversationMock).toHaveBeenLastCalledWith("conv-1");
    expect(result.current.messages).toEqual(refreshed.messages);
    expect(result.current.liveEntries).toEqual([]);
    expect(result.current.isStreaming).toBe(false);
    expect(result.current.streamError).toBeNull();
  });

  it("keeps the visible transcript when the post-stream reload fails", async () => {
    window.localStorage.setItem(STORAGE_KEY, "conv-1");
    const initial = makeConversationDetail({ messages: [makeChatMessage()] });
    fetchConversationMock
      .mockResolvedValueOnce(initial)
      .mockRejectedValueOnce(new Error("refresh failed"));
    stubStream((callbacks) => {
      callbacks.onMeta({ conversation_id: "conv-1" });
      callbacks.onDelta({ content: "live answer" });
    });

    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.send("Follow-up question");
    });
    await tick();

    expect(result.current.messagesError).toBe("refresh failed");
    // The history is untouched (the reload failed) but the optimistic user
    // message of the failed send stays visible.
    expect(result.current.messages).toHaveLength(2);
    expect(result.current.messages[0]).toEqual(initial.messages[0]);
    expect(result.current.messages[1]?.role).toBe("user");
    expect(result.current.messages[1]?.content).toBe("Follow-up question");
    expect(result.current.messages[1]?.id).toMatch(/^pending-user-/);
    expect(result.current.liveEntries).toEqual([
      { kind: "text", content: "live answer" },
    ]);
  });

  it("surfaces a fatal error event and skips the reload", async () => {
    stubStream((callbacks) => {
      callbacks.onMeta({ conversation_id: "conv-err" });
      callbacks.onError({ message: "LLM exploded" });
    });

    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.send("Hello");
    });
    await tick();

    expect(result.current.streamError).toBe("LLM exploded");
    expect(result.current.isStreaming).toBe(false);
    expect(fetchConversationMock).not.toHaveBeenCalled(); // Fatal: no reload.
  });

  it("surfaces a send failure as a stream error", async () => {
    streamChatMock.mockRejectedValueOnce(new Error("network down"));

    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.send("Hello");
    });
    await tick();

    expect(result.current.streamError).toBe("network down");
    expect(result.current.isStreaming).toBe(false);
    expect(fetchConversationMock).not.toHaveBeenCalled();
  });

  it("keeps working when localStorage writes throw (quota/private mode)", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("Storage full");
    });
    stubStream((callbacks) => {
      callbacks.onMeta({ conversation_id: "conv-9" });
    });

    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.send("Hello");
    });
    await tick();

    expect(result.current.selectedId).toBe("conv-9");
    expect(result.current.streamError).toBeNull();
  });
});

describe("useChat — abort semantics", () => {
  it("stop() aborts the stream and keeps the partial transcript visible", async () => {
    stubInFlightStream();

    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.send("Hello");
    });
    await tick();
    expect(result.current.isStreaming).toBe(true);
    expect(result.current.liveEntries).toEqual([
      { kind: "text", content: "partial answer" },
    ]);

    act(() => {
      result.current.stop();
    });
    await tick();

    expect(result.current.isStreaming).toBe(false);
    expect(result.current.liveEntries).toEqual([
      { kind: "text", content: "partial answer" },
    ]);
    expect(fetchConversationMock).not.toHaveBeenCalled(); // Aborted: no reload.
  });

  it("aborts the in-flight stream when switching conversations", async () => {
    stubInFlightStream();

    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.send("Hello");
    });
    await tick();
    const signal = streamChatMock.mock.calls[0]?.[2];

    act(() => {
      result.current.selectConversation("conv-2");
    });
    await tick();

    expect(signal?.aborted).toBe(true);
    expect(result.current.liveEntries).toEqual([]); // Cleared by the switch.
    expect(result.current.selectedId).toBe("conv-2");
    expect(result.current.isStreaming).toBe(false);
  });

  it("aborts the in-flight stream on unmount", async () => {
    stubInFlightStream();

    const { result, unmount } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.send("Hello");
    });
    await tick();
    const signal = streamChatMock.mock.calls[0]?.[2];

    unmount();

    expect(signal?.aborted).toBe(true);
  });
});

describe("useChat — dashboard event forwarding (M4)", () => {
  /** Frozen dashboard row for the SSE `dashboard` event (spec 02 §M4). */
  function makeDashboard(overrides: Partial<Dashboard> = {}): Dashboard {
    return {
      id: "dash-1",
      title: "Sales dashboard",
      conversation_id: "conv-1",
      widgets: [
        {
          id: "widget-1",
          type: "bar",
          title: "Sales per month",
          data: [{ label: "Jan", value: 120 }],
          config: null,
        },
      ],
      created_at: CREATED_AT,
      updated_at: CREATED_AT,
      ...overrides,
    };
  }

  it("forwards every validated dashboard event to the onDashboard option", async () => {
    const event1 = {
      action: "created" as const,
      dashboard: makeDashboard({ id: "dash-1" }),
    };
    const event2 = {
      action: "widget_removed" as const,
      dashboard: makeDashboard({ id: "dash-1", widgets: [] }),
    };
    const onDashboard = vi.fn();
    stubStream((callbacks) => {
      callbacks.onMeta({ conversation_id: "conv-1" });
      callbacks.onDashboard(event1);
      callbacks.onDashboard(event2);
      callbacks.onDone();
    });

    const { result } = renderHook(() => useChat({ onDashboard }));
    await tick();

    act(() => {
      result.current.send("Create a dashboard");
    });
    await tick();

    expect(onDashboard).toHaveBeenCalledTimes(2);
    expect(onDashboard).toHaveBeenNthCalledWith(1, event1);
    expect(onDashboard).toHaveBeenNthCalledWith(2, event2);
    // The dashboard events do not disturb the stream lifecycle.
    expect(result.current.isStreaming).toBe(false);
    expect(result.current.streamError).toBeNull();
  });

  it("keeps the stream healthy when no onDashboard option is provided", async () => {
    stubStream((callbacks) => {
      callbacks.onMeta({ conversation_id: "conv-1" });
      callbacks.onDashboard({
        action: "updated",
        dashboard: makeDashboard(),
      });
      callbacks.onDone();
    });

    const { result } = renderHook(() => useChat());
    await tick();

    act(() => {
      result.current.send("Hello");
    });
    await tick();

    expect(result.current.isStreaming).toBe(false);
    expect(result.current.streamError).toBeNull();
  });

  it("uses the latest onDashboard callback across re-renders", async () => {
    const first = vi.fn();
    const second = vi.fn();
    stubStream((callbacks) => {
      callbacks.onMeta({ conversation_id: "conv-1" });
      callbacks.onDashboard({
        action: "created",
        dashboard: makeDashboard(),
      });
      callbacks.onDone();
    });

    const view = renderHook(({ onDashboard }) => useChat({ onDashboard }), {
      initialProps: { onDashboard: first },
    });
    await tick();
    view.rerender({ onDashboard: second });

    act(() => {
      view.result.current.send("Hello");
    });
    await tick();

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});