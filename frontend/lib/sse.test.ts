/**
 * POST-based SSE client (lib/sse.ts) against the frozen M3/M4 contract
 * (docs/specs/02-chat-dashboards.md §Streaming): wire-format frame parsing
 * (CRLF tolerance, multi-line data, comments, flush), the M4 `dashboard`
 * event dispatch (extra "type" key stripped by zod), and streamChat
 * behaviour (callback ordering, zod validation errors, non-2xx details,
 * silent aborts). global fetch is stubbed: no real network is ever touched.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { API_BASE, ApiError } from "@/lib/api";
import {
  SseFrameParser,
  streamChat,
  type ChatStreamCallbacks,
} from "@/lib/sse";

const encoder = new TextEncoder();

/** One chunk of the fake stream: text or an error to reject the read with. */
type StreamChunk = string | Error;

interface FakeReader {
  read: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  releaseLock: ReturnType<typeof vi.fn>;
}

/** Builds a Response-like object whose body yields the given chunks. */
function stubStream(
  chunks: StreamChunk[],
  options: { status?: number; body?: ReadableStream | null } = {},
): { response: Response; reader: FakeReader } {
  const status = options.status ?? 200;
  let index = 0;
  const reader: FakeReader = {
    read: vi.fn(async () => {
      if (index >= chunks.length) {
        return { done: true, value: undefined };
      }
      const chunk = chunks[index++];
      if (chunk instanceof Error) {
        throw chunk;
      }
      return { done: false, value: encoder.encode(chunk) };
    }),
    cancel: vi.fn(async () => undefined),
    releaseLock: vi.fn(),
  };
  const response = {
    ok: status >= 200 && status < 300,
    status,
    body:
      options.body === null ? null : { getReader: () => reader },
    json: async () => ({}),
  } as unknown as Response;
  return { response, reader };
}

/** Builds a plain non-streaming Response-like object (for error bodies). */
function stubJsonResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (body instanceof Error) {
        throw body;
      }
      return body;
    },
  } as unknown as Response;
}

/** An error that quacks like the AbortError fetch throws on abort. */
function abortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

/** Callbacks that record every invocation (and its payload) in order. */
function recordingCallbacks() {
  const calls: Array<{ event: string; payload?: unknown }> = [];
  const callbacks: ChatStreamCallbacks = {
    onMeta: (event) => calls.push({ event: "meta", payload: event }),
    onDelta: (event) => calls.push({ event: "delta", payload: event }),
    onToolCall: (event) => calls.push({ event: "tool_call", payload: event }),
    onToolResult: (event) =>
      calls.push({ event: "tool_result", payload: event }),
    onDashboard: (event) => calls.push({ event: "dashboard", payload: event }),
    onError: (event) => calls.push({ event: "error", payload: event }),
    onDone: () => calls.push({ event: "done" }),
  };
  return { calls, callbacks };
}

/** SSE wire text for one frame. */
function frame(event: string, data: string): string {
  return `event: ${event}\ndata: ${data}\n\n`;
}

describe("SseFrameParser", () => {
  it("parses a complete named frame", () => {
    const parser = new SseFrameParser();
    expect(parser.feed("event: delta\ndata: hello\n\n")).toEqual([
      { event: "delta", data: "hello" },
    ]);
  });

  it("parses multiple frames from one chunk", () => {
    const parser = new SseFrameParser();
    expect(
      parser.feed("event: delta\ndata: a\n\nevent: delta\ndata: b\n\n"),
    ).toEqual([
      { event: "delta", data: "a" },
      { event: "delta", data: "b" },
    ]);
  });

  it("buffers lines split across chunks", () => {
    const parser = new SseFrameParser();
    expect(parser.feed("event: del")).toEqual([]);
    expect(parser.feed("ta\ndata: hel")).toEqual([]);
    expect(parser.feed("lo\n")).toEqual([]);
    expect(parser.feed("\n")).toEqual([{ event: "delta", data: "hello" }]);
  });

  it("tolerates CRLF line endings", () => {
    const parser = new SseFrameParser();
    expect(parser.feed("event: delta\r\ndata: hello\r\n\r\n")).toEqual([
      { event: "delta", data: "hello" },
    ]);
  });

  it("treats a trailing CR as an incomplete CRLF split across chunks", () => {
    const parser = new SseFrameParser();
    expect(parser.feed("event: delta\r")).toEqual([]);
    expect(parser.feed("\ndata: hello\r\n\r\n")).toEqual([
      { event: "delta", data: "hello" },
    ]);
  });

  it("dispatches a CR-only framed line on flush (trailing CR held)", () => {
    const parser = new SseFrameParser();
    // The final CR of the blank line is held as a possible CRLF half.
    expect(parser.feed("event: delta\rdata: hello\r\r")).toEqual([]);
    expect(parser.flush()).toEqual([{ event: "delta", data: "hello" }]);
  });

  it("joins multi-line data with newlines", () => {
    const parser = new SseFrameParser();
    expect(parser.feed("event: delta\ndata: first\ndata: second\n\n")).toEqual(
      [{ event: "delta", data: "first\nsecond" }],
    );
  });

  it("skips comment lines (keep-alive)", () => {
    const parser = new SseFrameParser();
    expect(parser.feed(": keep-alive\n\nevent: delta\ndata: x\n\n")).toEqual([
      { event: "delta", data: "x" },
    ]);
  });

  it("strips exactly one leading space after the colon", () => {
    const parser = new SseFrameParser();
    expect(parser.feed("event:delta\ndata:  spaced\n\n")).toEqual([
      { event: "delta", data: " spaced" },
    ]);
  });

  it("ignores id/retry and unknown fields", () => {
    const parser = new SseFrameParser();
    expect(
      parser.feed("id: 5\nretry: 100\nfoo: bar\nevent: delta\ndata: x\n\n"),
    ).toEqual([{ event: "delta", data: "x" }]);
  });

  it("does not dispatch on a blank line without an event name", () => {
    const parser = new SseFrameParser();
    expect(parser.feed("data: orphan\n\n")).toEqual([]);
  });

  it("does not dispatch on a blank line without data", () => {
    const parser = new SseFrameParser();
    expect(parser.feed("event: delta\n\n")).toEqual([]);
  });

  it("flush dispatches a pending frame missing its trailing blank line", () => {
    const parser = new SseFrameParser();
    expect(parser.feed("event: delta\ndata: tail")).toEqual([]);
    expect(parser.flush()).toEqual([{ event: "delta", data: "tail" }]);
  });

  it("flush on an empty parser returns nothing", () => {
    const parser = new SseFrameParser();
    expect(parser.flush()).toEqual([]);
  });
});

describe("streamChat — request shape", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("POSTs the frozen body shape with SSE headers to /api/chat", async () => {
    fetchMock.mockResolvedValueOnce(stubStream([]).response);
    const controller = new AbortController();

    await streamChat(
      { conversationId: "conv-9", message: "Hello" },
      recordingCallbacks().callbacks,
      controller.signal,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${API_BASE}/api/chat`);
    expect(init.method).toBe("POST");
    expect(init.cache).toBe("no-store");
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    });
    expect(init.body).toBe(
      JSON.stringify({ conversation_id: "conv-9", message: "Hello" }),
    );
    expect(init.signal).toBe(controller.signal);
  });

  it("sends conversation_id null for a new conversation", async () => {
    fetchMock.mockResolvedValueOnce(stubStream([]).response);

    await streamChat(
      { conversationId: null, message: "Hello" },
      recordingCallbacks().callbacks,
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      conversation_id: null,
      message: "Hello",
    });
  });
});

describe("streamChat — event delivery", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("delivers meta → deltas → tools → done in arrival order", async () => {
    fetchMock.mockResolvedValueOnce(
      stubStream([
        frame("meta", '{"conversation_id":"conv-1"}'),
        frame("delta", '{"content":"The total"}'),
        frame("tool_call", '{"name":"search_documents"}'),
        frame(
          "tool_result",
          '{"name":"search_documents","ok":true,"summary":"3 matching chunks"}',
        ),
        frame("delta", '{"content":" revenue is 42."}'),
        frame("done", "{}"),
      ]).response,
    );
    const { calls, callbacks } = recordingCallbacks();

    await expect(
      streamChat({ conversationId: null, message: "Hi" }, callbacks),
    ).resolves.toBeUndefined();

    expect(calls).toEqual([
      { event: "meta", payload: { conversation_id: "conv-1" } },
      { event: "delta", payload: { content: "The total" } },
      { event: "tool_call", payload: { name: "search_documents" } },
      {
        event: "tool_result",
        payload: {
          name: "search_documents",
          ok: true,
          summary: "3 matching chunks",
        },
      },
      { event: "delta", payload: { content: " revenue is 42." } },
      { event: "done" },
    ]);
  });

  it("cancels the reader and releases the lock when done stops the stream", async () => {
    const { response, reader } = stubStream([frame("done", "{}")]);
    fetchMock.mockResolvedValueOnce(response);
    const { callbacks } = recordingCallbacks();

    await streamChat({ conversationId: null, message: "Hi" }, callbacks);

    expect(reader.cancel).toHaveBeenCalledTimes(1);
    expect(reader.releaseLock).toHaveBeenCalledTimes(1);
  });

  it("delivers the fatal error event and stops before later frames", async () => {
    fetchMock.mockResolvedValueOnce(
      stubStream([
        frame("meta", '{"conversation_id":"conv-1"}'),
        frame("error", '{"message":"LLM exploded"}'),
        frame("done", "{}"),
      ]).response,
    );
    const { calls, callbacks } = recordingCallbacks();

    await streamChat({ conversationId: null, message: "Hi" }, callbacks);

    expect(calls).toEqual([
      { event: "meta", payload: { conversation_id: "conv-1" } },
      { event: "error", payload: { message: "LLM exploded" } },
    ]);
  });

  it("ignores unknown event names (forward compatibility)", async () => {
    fetchMock.mockResolvedValueOnce(
      stubStream([
        frame("future_event", '{"something":true}'),
        frame("done", "{}"),
      ]).response,
    );
    const { calls, callbacks } = recordingCallbacks();

    await streamChat({ conversationId: null, message: "Hi" }, callbacks);

    expect(calls).toEqual([{ event: "done" }]);
  });

  it("skips keep-alive comments without invoking callbacks", async () => {
    fetchMock.mockResolvedValueOnce(
      stubStream([
        ": keep-alive\n\n",
        ": ping\n\n",
        frame("done", "{}"),
      ]).response,
    );
    const { calls, callbacks } = recordingCallbacks();

    await streamChat({ conversationId: null, message: "Hi" }, callbacks);

    expect(calls).toEqual([{ event: "done" }]);
  });

  it("tolerates a stream close without a done event", async () => {
    fetchMock.mockResolvedValueOnce(
      stubStream([
        frame("meta", '{"conversation_id":"conv-1"}'),
        frame("delta", '{"content":"partial"}'),
      ]).response,
    );
    const { calls, callbacks } = recordingCallbacks();

    await expect(
      streamChat({ conversationId: null, message: "Hi" }, callbacks),
    ).resolves.toBeUndefined();

    // The close itself is tolerated: no done, no error.
    expect(calls.map((call) => call.event)).toEqual(["meta", "delta"]);
  });

  it("flushes a trailing frame missing its blank line at stream end", async () => {
    fetchMock.mockResolvedValueOnce(
      stubStream([
        frame("meta", '{"conversation_id":"conv-1"}'),
        // No trailing blank line: the frame only leaves via flush().
        'event: delta\ndata: {"content":"tail"}',
      ]).response,
    );
    const { calls, callbacks } = recordingCallbacks();

    await streamChat({ conversationId: null, message: "Hi" }, callbacks);

    expect(calls).toEqual([
      { event: "meta", payload: { conversation_id: "conv-1" } },
      { event: "delta", payload: { content: "tail" } },
    ]);
  });
});

describe("streamChat — dashboard events (M4)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Frozen DashboardView payload (spec 02 §Widget contract). */
  const DASHBOARD = {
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
    created_at: "2026-01-15T12:30:00.000Z",
    updated_at: "2026-01-16T09:00:00.000Z",
  };

  /** Wire JSON of a `dashboard` frame, with the extra "type" key the backend echoes. */
  function dashboardFrameData(
    action: string,
    dashboard: unknown = DASHBOARD,
  ): string {
    return JSON.stringify({ type: "dashboard", action, dashboard });
  }

  it("dispatches a created dashboard with the extra type key stripped", async () => {
    fetchMock.mockResolvedValueOnce(
      stubStream([
        frame("meta", '{"conversation_id":"conv-1"}'),
        frame("dashboard", dashboardFrameData("created")),
        frame("done", "{}"),
      ]).response,
    );
    const { calls, callbacks } = recordingCallbacks();

    await streamChat({ conversationId: null, message: "Hi" }, callbacks);

    expect(calls).toEqual([
      { event: "meta", payload: { conversation_id: "conv-1" } },
      {
        event: "dashboard",
        // zod strips the unknown "type" key: the callback sees {action, dashboard}.
        payload: { action: "created", dashboard: DASHBOARD },
      },
      { event: "done" },
    ]);
    const dashboardCall = calls.find((call) => call.event === "dashboard");
    expect(dashboardCall?.payload).not.toHaveProperty("type");
  });

  it("dispatches updated and widget_removed actions", async () => {
    fetchMock.mockResolvedValueOnce(
      stubStream([
        frame("dashboard", dashboardFrameData("updated")),
        frame("dashboard", dashboardFrameData("widget_removed")),
        frame("done", "{}"),
      ]).response,
    );
    const { calls, callbacks } = recordingCallbacks();

    await streamChat({ conversationId: "conv-1", message: "Hi" }, callbacks);

    expect(calls.map((call) => call.event)).toEqual([
      "dashboard",
      "dashboard",
      "done",
    ]);
    expect(calls[0].payload).toEqual({
      action: "updated",
      dashboard: DASHBOARD,
    });
    expect(calls[1].payload).toEqual({
      action: "widget_removed",
      dashboard: DASHBOARD,
    });
  });

  it("interleaves dashboard events with deltas in arrival order", async () => {
    fetchMock.mockResolvedValueOnce(
      stubStream([
        frame("delta", '{"content":"Created it."}'),
        frame("dashboard", dashboardFrameData("created")),
        frame("delta", '{"content":"Want a rename?"}'),
        frame("done", "{}"),
      ]).response,
    );
    const { calls, callbacks } = recordingCallbacks();

    await streamChat({ conversationId: null, message: "Hi" }, callbacks);

    expect(calls.map((call) => call.event)).toEqual([
      "delta",
      "dashboard",
      "delta",
      "done",
    ]);
  });

  it("rejects with a status-0 ApiError on an unknown dashboard action", async () => {
    fetchMock.mockResolvedValueOnce(
      stubStream([
        frame("dashboard", dashboardFrameData("deleted")),
        frame("done", "{}"),
      ]).response,
    );
    const { calls, callbacks } = recordingCallbacks();

    const error = await streamChat(
      { conversationId: null, message: "Hi" },
      callbacks,
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 0,
      message: 'Unexpected "dashboard" event payload.',
    });
    // The fatal payload stops the stream: done is never dispatched.
    expect(calls).toEqual([]);
  });

  it("rejects a dashboard frame whose dashboard payload is invalid", async () => {
    fetchMock.mockResolvedValueOnce(
      stubStream([
        // Widgets missing their id: not a persisted DashboardView.
        frame(
          "dashboard",
          dashboardFrameData("created", {
            id: "dash-1",
            title: "Sales dashboard",
            widgets: [{ type: "kpi", title: "No id", data: [{ value: 1 }] }],
            created_at: "2026-01-15T12:30:00.000Z",
            updated_at: "2026-01-16T09:00:00.000Z",
          }),
        ),
      ]).response,
    );
    const { callbacks } = recordingCallbacks();

    const error = await streamChat(
      { conversationId: null, message: "Hi" },
      callbacks,
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 0,
      message: 'Unexpected "dashboard" event payload.',
    });
  });
});

describe("streamChat — error handling", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("rejects with a status-0 ApiError on a zod-invalid payload", async () => {
    fetchMock.mockResolvedValueOnce(
      stubStream([frame("delta", '{"content":42}')]).response,
    );
    const { callbacks } = recordingCallbacks();

    const error = await streamChat(
      { conversationId: null, message: "Hi" },
      callbacks,
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(0);
    expect((error as ApiError).message).toBe(
      'Unexpected "delta" event payload.',
    );
  });

  it("rejects with a status-0 ApiError on a non-JSON payload", async () => {
    fetchMock.mockResolvedValueOnce(
      stubStream([frame("delta", "not json")]).response,
    );
    const { callbacks } = recordingCallbacks();

    const error = await streamChat(
      { conversationId: null, message: "Hi" },
      callbacks,
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(0);
    expect((error as ApiError).message).toBe(
      'Malformed "delta" event payload (not JSON).',
    );
  });

  it("surfaces the backend detail on a non-2xx response", async () => {
    fetchMock.mockResolvedValueOnce(
      stubJsonResponse(404, { detail: "Conversation not found" }),
    );
    const { callbacks } = recordingCallbacks();

    const error = await streamChat(
      { conversationId: "gone", message: "Hi" },
      callbacks,
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(404);
    expect((error as ApiError).message).toBe("Conversation not found");
  });

  it("falls back to a generic message when the error body is not JSON", async () => {
    fetchMock.mockResolvedValueOnce(
      stubJsonResponse(500, new Error("not json")),
    );
    const { callbacks } = recordingCallbacks();

    const error = await streamChat(
      { conversationId: null, message: "Hi" },
      callbacks,
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(500);
    expect((error as ApiError).message).toBe(
      "Chat request failed with status 500",
    );
  });

  it("rejects with a status-0 ApiError when the network fails", async () => {
    fetchMock.mockRejectedValueOnce(new Error("network down"));
    const { callbacks } = recordingCallbacks();

    const error = await streamChat(
      { conversationId: null, message: "Hi" },
      callbacks,
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(0);
    expect((error as ApiError).message).toBe(
      `Cannot reach the API at ${API_BASE}`,
    );
  });

  it("rejects when the successful response has no body", async () => {
    fetchMock.mockResolvedValueOnce(
      stubStream([], { body: null }).response,
    );
    const { callbacks } = recordingCallbacks();

    const error = await streamChat(
      { conversationId: null, message: "Hi" },
      callbacks,
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).message).toBe(
      "Chat stream unavailable: the response has no body.",
    );
  });

  it("rejects with a status-0 ApiError when the stream breaks", async () => {
    fetchMock.mockResolvedValueOnce(
      stubStream([
        frame("meta", '{"conversation_id":"conv-1"}'),
        new Error("connection reset"),
      ]).response,
    );
    const { callbacks } = recordingCallbacks();

    const error = await streamChat(
      { conversationId: null, message: "Hi" },
      callbacks,
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(0);
    expect((error as ApiError).message).toBe("Chat stream interrupted.");
  });
});

describe("streamChat — abort semantics", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("resolves silently when aborted before the response arrives", async () => {
    fetchMock.mockRejectedValueOnce(abortError());
    const { calls, callbacks } = recordingCallbacks();

    await expect(
      streamChat(
        { conversationId: null, message: "Hi" },
        callbacks,
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();

    expect(calls).toEqual([]);
  });

  it("resolves silently when the stream is aborted mid-read", async () => {
    fetchMock.mockResolvedValueOnce(
      stubStream([
        frame("delta", '{"content":"partial"}'),
        abortError(),
        frame("done", "{}"),
      ]).response,
    );
    const { calls, callbacks } = recordingCallbacks();

    await expect(
      streamChat(
        { conversationId: null, message: "Hi" },
        callbacks,
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();

    // The partial delta arrived before the abort; nothing else is processed.
    expect(calls).toEqual([
      { event: "delta", payload: { content: "partial" } },
    ]);
  });
});
