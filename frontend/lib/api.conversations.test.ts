/**
 * M3 conversation endpoints (lib/api.ts) against the frozen wire contract
 * (docs/specs/02-chat-dashboards.md §API): GET /api/conversations returns
 * {"conversations": [...]}, GET /api/conversations/{id} returns the detail
 * with its messages (asc), unknown ids are plain-JSON 404s. global fetch is
 * stubbed: no real network is ever touched.
 *
 * Colocated helpers: fixtures.ts only covers documents (not editable here),
 * so the chat fixtures are defined locally (same convention as api.test.ts).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  API_BASE,
  ApiError,
  fetchConversation,
  listConversations,
  readErrorDetail,
} from "@/lib/api";
import type {
  ChatMessage,
  Conversation,
  ConversationDetail,
} from "@/lib/chatTypes";

/** Frozen conversation row shape. */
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

/** Builds a Response-like object without relying on the global Response. */
function stubResponse(status: number, body?: unknown): Response {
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

describe("listConversations", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns the conversations array from the {conversations: [...]} envelope", async () => {
    const conversations = [
      makeConversation(),
      makeConversation({ id: "conv-2", title: "Headcount" }),
    ];
    fetchMock.mockResolvedValueOnce(stubResponse(200, { conversations }));

    await expect(listConversations()).resolves.toEqual(conversations);
    expect(fetchMock).toHaveBeenCalledWith(
      `${API_BASE}/api/conversations`,
      expect.objectContaining({ cache: "no-store" }),
    );
  });

  it("throws an ApiError naming the endpoint on a malformed envelope", async () => {
    fetchMock.mockResolvedValueOnce(stubResponse(200, { conversations: "nope" }));

    await expect(listConversations()).rejects.toThrow(
      "Unexpected API response for /api/conversations",
    );
  });

  it("throws an ApiError when a conversation row violates the schema", async () => {
    fetchMock.mockResolvedValueOnce(
      stubResponse(200, { conversations: [{ id: "conv-1" }] }),
    );

    await expect(listConversations()).rejects.toThrow(ApiError);
  });

  it("throws an ApiError with the detail on a non-2xx response", async () => {
    fetchMock.mockResolvedValueOnce(
      stubResponse(500, { detail: "database on fire" }),
    );

    const error = await listConversations().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(500);
    expect((error as ApiError).message).toBe("database on fire");
  });

  it("throws a status-0 ApiError when the network fails", async () => {
    fetchMock.mockRejectedValueOnce(new Error("network down"));

    const error = await listConversations().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(0);
    expect((error as ApiError).message).toBe(
      `Cannot reach the API at ${API_BASE}`,
    );
  });
});

describe("fetchConversation", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns the detail (conversation + messages) from GET /api/conversations/{id}", async () => {
    const detail = makeConversationDetail({
      messages: [
        makeChatMessage(),
        makeChatMessage({
          id: "msg-2",
          role: "assistant",
          content: "The total revenue is 42.",
        }),
      ],
    });
    fetchMock.mockResolvedValueOnce(stubResponse(200, detail));

    await expect(fetchConversation("conv-1")).resolves.toEqual(detail);
    expect(fetchMock).toHaveBeenCalledWith(
      `${API_BASE}/api/conversations/conv-1`,
      expect.objectContaining({ cache: "no-store" }),
    );
  });

  it("URL-encodes the conversation id", async () => {
    fetchMock.mockResolvedValueOnce(stubResponse(200, makeConversationDetail()));

    await fetchConversation("conv 1/2");

    expect(fetchMock).toHaveBeenCalledWith(
      `${API_BASE}/api/conversations/${encodeURIComponent("conv 1/2")}`,
      expect.anything(),
    );
  });

  it("throws an ApiError with the backend detail on a 404 (unknown conversation)", async () => {
    fetchMock.mockResolvedValueOnce(
      stubResponse(404, { detail: "Conversation not found" }),
    );

    const error = await fetchConversation("gone").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(404);
    expect((error as ApiError).message).toBe("Conversation not found");
  });

  it("throws an ApiError on a payload missing the messages array", async () => {
    fetchMock.mockResolvedValueOnce(
      stubResponse(200, { id: "conv-1", title: "t", created_at: CREATED_AT, updated_at: CREATED_AT }),
    );

    await expect(fetchConversation("conv-1")).rejects.toThrow(
      "Unexpected API response for /api/conversations/conv-1",
    );
  });
});

describe("readErrorDetail", () => {
  it("returns the string detail of a FastAPI error body", async () => {
    await expect(
      readErrorDetail(stubResponse(404, { detail: "Conversation not found" })),
    ).resolves.toBe("Conversation not found");
  });

  it("joins the messages of a 422 validation error array", async () => {
    const body = {
      detail: [
        { loc: ["body", "message"], msg: "Field required", type: "missing" },
        {
          loc: ["body", "conversation_id"],
          msg: "Input should be a valid string",
          type: "string_type",
        },
      ],
    };

    await expect(readErrorDetail(stubResponse(422, body))).resolves.toBe(
      "Field required; Input should be a valid string",
    );
  });

  it("returns null for an empty validation array", async () => {
    await expect(
      readErrorDetail(stubResponse(422, { detail: [] })),
    ).resolves.toBeNull();
  });

  it("returns null when the detail is neither a string nor a validation array", async () => {
    await expect(
      readErrorDetail(stubResponse(500, { detail: 42 })),
    ).resolves.toBeNull();
  });

  it("returns null when the body is missing the detail key", async () => {
    await expect(readErrorDetail(stubResponse(500, {}))).resolves.toBeNull();
  });

  it("returns null when the body is not JSON", async () => {
    await expect(
      readErrorDetail(stubResponse(502, new Error("not json"))),
    ).resolves.toBeNull();
  });

  it("returns null when the body is not an object", async () => {
    await expect(
      readErrorDetail(stubResponse(500, "plain text body")),
    ).resolves.toBeNull();
  });
});