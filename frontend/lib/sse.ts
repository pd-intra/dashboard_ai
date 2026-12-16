/**
 * POST-based SSE client for POST /api/chat (frozen M3/M4 contract,
 * docs/specs/02-chat-dashboards.md §Streaming).
 *
 * EventSource cannot POST, so the stream is read from `fetch` +
 * ReadableStream. Frames follow the SSE wire format: `event:` / `data:`
 * lines, CRLF-tolerant line endings, multi-line `data` joined with "\n",
 * and `:` comment lines (server keep-alive) skipped. Every event payload is
 * validated with zod (`lib/chatTypes.ts`) before the matching callback runs.
 *
 * Errors:
 * - network failure / unexpected payload / stream interruption -> `ApiError`
 *   (status 0 when the stream never produced a parseable event);
 * - non-2xx responses (e.g. 404 unknown conversation, 422 validation) ->
 *   `ApiError` carrying the backend `detail` message;
 * - the fatal `error` SSE event is delivered via `onError`, not thrown;
 * - aborting via `signal` resolves silently (the caller owns the decision).
 */

import { z } from "zod";

import {
  chatDeltaEventSchema,
  chatDoneEventSchema,
  chatErrorEventSchema,
  chatMetaEventSchema,
  chatToolCallEventSchema,
  chatToolResultEventSchema,
  dashboardEventSchema,
  type ChatDeltaEvent,
  type ChatErrorEvent,
  type ChatMetaEvent,
  type ChatToolCallEvent,
  type ChatToolResult,
  type DashboardEvent,
} from "./chatTypes";
import { API_BASE, ApiError, readErrorDetail } from "./api";

/** Callbacks invoked for each validated SSE event, in arrival order. */
export interface ChatStreamCallbacks {
  /** `meta` — always the first event; carries the conversation id. */
  onMeta: (event: ChatMetaEvent) => void;
  /** `delta` — one chunk of assistant text. */
  onDelta: (event: ChatDeltaEvent) => void;
  /** `tool_call` — the agent is invoking a tool. */
  onToolCall: (event: ChatToolCallEvent) => void;
  /** `tool_result` — outcome of a tool invocation. */
  onToolResult: (event: ChatToolResult) => void;
  /** `dashboard` — a dashboard tool changed a dashboard (M4). */
  onDashboard: (event: DashboardEvent) => void;
  /** `error` — fatal stream error (the agent could not answer). */
  onError: (event: ChatErrorEvent) => void;
  /** `done` — terminal event: the stream completed successfully. */
  onDone: () => void;
}

export interface ChatRequest {
  /** Current conversation id; null starts a new conversation. */
  conversationId: string | null;
  /** User message (must be non-empty; the backend rejects empty ones). */
  message: string;
}

/** One parsed SSE frame: the `event:` name and the joined `data:` lines. */
export interface SseFrame {
  event: string;
  data: string;
}

/**
 * Incremental SSE frame parser (WHATWG event stream semantics). Feed decoded
 * text chunks; complete frames come out of `feed()`; call `flush()` once at
 * end of stream to tolerate a missing trailing blank line.
 */
export class SseFrameParser {
  private buffer = "";
  private eventName: string | null = null;
  private dataLines: string[] = [];

  /** Consumes a text chunk and returns every frame completed by it. */
  feed(chunk: string): SseFrame[] {
    this.buffer += chunk;
    const frames: SseFrame[] = [];
    for (;;) {
      const lineEnd = this.findLineEnd();
      if (lineEnd === null) {
        break;
      }
      const line = this.buffer.slice(0, lineEnd.index);
      this.buffer = this.buffer.slice(lineEnd.index + lineEnd.length);
      const frame = this.consumeLine(line);
      if (frame !== null) {
        frames.push(frame);
      }
    }
    return frames;
  }

  /** End of stream: dispatch a trailing partial line and any pending frame. */
  flush(): SseFrame[] {
    const frames: SseFrame[] = [];
    if (this.buffer !== "") {
      const line = this.buffer;
      this.buffer = "";
      const frame = this.consumeLine(line);
      if (frame !== null) {
        frames.push(frame);
      }
    }
    const pending = this.pendingFrame();
    if (pending !== null) {
      frames.push(pending);
    }
    return frames;
  }

  /**
   * Locates the next line terminator (CRLF, LF or CR). A trailing CR is
   * treated as incomplete: the next chunk may turn it into CRLF.
   */
  private findLineEnd(): { index: number; length: number } | null {
    const lf = this.buffer.indexOf("\n");
    const cr = this.buffer.indexOf("\r");
    if (cr !== -1 && (lf === -1 || cr < lf)) {
      if (cr === this.buffer.length - 1) {
        return null; // Could be the first half of a CRLF split across chunks.
      }
      return { index: cr, length: this.buffer[cr + 1] === "\n" ? 2 : 1 };
    }
    if (lf !== -1) {
      return { index: lf, length: 1 };
    }
    return null;
  }

  /** Processes one complete line; returns a frame when the line dispatches. */
  private consumeLine(line: string): SseFrame | null {
    if (line === "") {
      // Blank line: dispatch the accumulated frame (only when data was seen).
      const frame = this.pendingFrame();
      this.reset();
      return frame;
    }
    if (line.startsWith(":")) {
      return null; // Comment line (keep-alive) — skipped.
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1); // One leading space after the colon is stripped.
    }
    if (field === "event") {
      this.eventName = value;
    } else if (field === "data") {
      this.dataLines.push(value);
    }
    // "id" / "retry" and unknown fields are ignored (not needed for MVP).
    return null;
  }

  /** The frame accumulated so far, or null when nothing was collected. */
  private pendingFrame(): SseFrame | null {
    if (this.eventName === null || this.dataLines.length === 0) {
      return null;
    }
    return {
      event: this.eventName,
      data: this.dataLines.join("\n"),
    };
  }

  private reset(): void {
    this.eventName = null;
    this.dataLines = [];
  }
}

/** Parses and validates one frame's data payload against its event schema. */
function validateFrame<T>(frame: SseFrame, schema: z.ZodType<T>): T {
  let payload: unknown;
  try {
    payload = JSON.parse(frame.data);
  } catch {
    throw new ApiError(0, `Malformed "${frame.event}" event payload (not JSON).`);
  }
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new ApiError(0, `Unexpected "${frame.event}" event payload.`);
  }
  return parsed.data;
}

/** What to do after a frame was dispatched: keep reading, or stop. */
type FrameOutcome = "continue" | "stop";

function dispatchFrame(
  frame: SseFrame,
  callbacks: ChatStreamCallbacks,
): FrameOutcome {
  switch (frame.event) {
    case "meta":
      callbacks.onMeta(validateFrame(frame, chatMetaEventSchema));
      return "continue";
    case "delta":
      callbacks.onDelta(validateFrame(frame, chatDeltaEventSchema));
      return "continue";
    case "tool_call":
      callbacks.onToolCall(validateFrame(frame, chatToolCallEventSchema));
      return "continue";
    case "tool_result":
      callbacks.onToolResult(validateFrame(frame, chatToolResultEventSchema));
      return "continue";
    case "dashboard":
      callbacks.onDashboard(validateFrame(frame, dashboardEventSchema));
      return "continue";
    case "error":
      // Fatal event: delivered to the caller, the stream ends here.
      callbacks.onError(validateFrame(frame, chatErrorEventSchema));
      return "stop";
    case "done":
      validateFrame(frame, chatDoneEventSchema);
      callbacks.onDone();
      return "stop";
    default:
      // Unknown event name: ignored (forward compatibility for later phases).
      return "continue";
  }
}

/** True when `err` is the AbortError thrown by fetch for an aborted request. */
function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

/**
 * Sends one chat message to POST /api/chat and streams the agent reply.
 *
 * Resolves when the stream terminates (`done` / fatal `error` event, stream
 * close) or when `signal` aborts the request (abort resolves silently).
 * Rejects with an `ApiError` on network failure, non-2xx response (backend
 * `detail` included) or a payload that violates the frozen contract.
 */
export async function streamChat(
  request: ChatRequest,
  callbacks: ChatStreamCallbacks,
  signal?: AbortSignal,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/api/chat`, {
      method: "POST",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({
        conversation_id: request.conversationId,
        message: request.message,
      }),
      signal,
    });
  } catch (err) {
    if (isAbortError(err)) {
      return; // Aborted before the response arrived: nothing to report.
    }
    throw new ApiError(0, `Cannot reach the API at ${API_BASE}`);
  }

  if (!res.ok) {
    // Plain JSON 4xx (e.g. 404 unknown conversation, 422 empty message).
    const detail = await readErrorDetail(res);
    throw new ApiError(
      res.status,
      detail ?? `Chat request failed with status ${res.status}`,
    );
  }

  if (res.body === null) {
    throw new ApiError(
      res.status,
      "Chat stream unavailable: the response has no body.",
    );
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseFrameParser();

  try {
    for (;;) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch (err) {
        if (isAbortError(err)) {
          return;
        }
        throw new ApiError(0, "Chat stream interrupted.");
      }
      if (result.done) {
        break;
      }
      const frames = parser.feed(decoder.decode(result.value, { stream: true }));
      for (const frame of frames) {
        if (dispatchFrame(frame, callbacks) === "stop") {
          await reader.cancel().catch(() => undefined);
          return;
        }
      }
    }
    // Stream closed: flush the decoder and any trailing frame. A close
    // without `done` is tolerated — the caller reloads the persisted
    // conversation, which is the source of truth.
    const tail = decoder.decode();
    for (const frame of parser.feed(tail)) {
      if (dispatchFrame(frame, callbacks) === "stop") {
        return;
      }
    }
    for (const frame of parser.flush()) {
      if (dispatchFrame(frame, callbacks) === "stop") {
        return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}
