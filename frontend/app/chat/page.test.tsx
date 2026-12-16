/**
 * /chat page (app/chat/page.tsx): header (home link, conversation title,
 * model name from GET /api/settings/llm, LLM settings gear + modal + saved
 * notice), sidebar/ChatPanel wiring, and the M3 roadmap criterion
 * "conversation restored after refresh" (localStorage selection).
 *
 * lib/api and lib/sse are mocked: no real network is ever touched. Real
 * timers (like app/page.test.tsx): the deferred mount work settles via
 * findBy and waitFor queries.
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ChatPage from "@/app/chat/page";
import {
  ApiError,
  fetchConversation,
  fetchLlmSettings,
  listConversations,
  updateLlmSettings,
} from "@/lib/api";
import { streamChat } from "@/lib/sse";
import type {
  ChatMessage,
  Conversation,
  ConversationDetail,
} from "@/lib/chatTypes";
import type { LlmSettings } from "@/lib/types";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    listConversations: vi.fn(),
    fetchConversation: vi.fn(),
    fetchLlmSettings: vi.fn(),
    updateLlmSettings: vi.fn(),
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
const fetchLlmSettingsMock = vi.mocked(fetchLlmSettings);
const updateLlmSettingsMock = vi.mocked(updateLlmSettings);
const streamChatMock = vi.mocked(streamChat);

/** localStorage key of the selected conversation (production constant). */
const STORAGE_KEY = "dashboard_ai:selected_conversation_id";

/** Frozen chat shapes (fixtures.ts only covers documents). */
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

/** Frozen M2 GET /api/settings/llm shape. */
function makeLlmSettings(overrides: Partial<LlmSettings> = {}): LlmSettings {
  return {
    provider: "ollama",
    model: "llama3.2",
    base_url: null,
    api_key_masked: null,
    ...overrides,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  listConversationsMock.mockReset();
  fetchConversationMock.mockReset();
  fetchLlmSettingsMock.mockReset();
  updateLlmSettingsMock.mockReset();
  streamChatMock.mockReset();
  listConversationsMock.mockResolvedValue([]);
  fetchConversationMock.mockResolvedValue(makeConversationDetail());
  fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());
  updateLlmSettingsMock.mockResolvedValue(makeLlmSettings());
  streamChatMock.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("/chat — header", () => {
  it("links back to the home page", async () => {
    render(<ChatPage />);

    const homeLink = await screen.findByRole("link", { name: "← Home" });
    expect(homeLink).toHaveAttribute("href", "/");
  });

  it("shows 'New chat' as the title without a selection", async () => {
    render(<ChatPage />);

    expect(
      await screen.findByRole("heading", { name: "New chat" }),
    ).toBeInTheDocument();
  });

  it("shows the current model name once the settings load", async () => {
    fetchLlmSettingsMock.mockResolvedValue(
      makeLlmSettings({ provider: "openai", model: "gpt-4o-mini" }),
    );
    render(<ChatPage />);

    expect(await screen.findByText("gpt-4o-mini")).toBeInTheDocument();
    expect(screen.getByText(/Model:/)).toBeInTheDocument();
  });

  it("hides the model name when the settings fetch fails", async () => {
    fetchLlmSettingsMock.mockRejectedValue(new Error("Backend down"));
    render(<ChatPage />);

    await screen.findByRole("heading", { name: "New chat" });
    await waitFor(() =>
      expect(fetchLlmSettingsMock).toHaveBeenCalledTimes(1),
    );
    expect(screen.queryByText(/Model:/)).not.toBeInTheDocument();
  });
});

describe("/chat — conversation selection", () => {
  it("lists conversations in the sidebar and loads them on click", async () => {
    listConversationsMock.mockResolvedValue([
      makeConversation({ id: "conv-1", title: "Quarterly revenue" }),
      makeConversation({ id: "conv-2", title: "Headcount" }),
    ]);
    fetchConversationMock.mockResolvedValue(
      makeConversationDetail({
        id: "conv-1",
        title: "Quarterly revenue",
        messages: [makeChatMessage({ content: "Hello from history" })],
      }),
    );
    render(<ChatPage />);

    const row = await screen.findByRole("button", { name: /Quarterly revenue/ });
    fireEvent.click(row);

    expect(
      await screen.findByRole("heading", { name: "Quarterly revenue" }),
    ).toBeInTheDocument();
    expect(fetchConversationMock).toHaveBeenCalledWith("conv-1");
    expect(await screen.findByText("Hello from history")).toBeInTheDocument();
  });

  it("restores the selected conversation after a refresh (localStorage)", async () => {
    window.localStorage.setItem(STORAGE_KEY, "conv-1");
    listConversationsMock.mockResolvedValue([makeConversation()]);
    fetchConversationMock.mockResolvedValue(
      makeConversationDetail({
        messages: [makeChatMessage({ content: "Restored history" })],
      }),
    );
    render(<ChatPage />);

    expect(
      await screen.findByRole("heading", { name: "Quarterly revenue" }),
    ).toBeInTheDocument();
    expect(fetchConversationMock).toHaveBeenCalledWith("conv-1");
    expect(await screen.findByText("Restored history")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Quarterly revenue/ }),
    ).toHaveAttribute("aria-current", "true");
  });

  it("falls back to 'Chat' when the selection is not in the list", async () => {
    window.localStorage.setItem(STORAGE_KEY, "conv-x");
    listConversationsMock.mockResolvedValue([]); // The id is unknown.
    fetchConversationMock.mockResolvedValue(
      makeConversationDetail({ id: "conv-x", title: "Ghost" }),
    );
    render(<ChatPage />);

    expect(await screen.findByRole("heading", { name: "Chat" })).toBeInTheDocument();
  });

  it("starts a new chat from the sidebar button", async () => {
    window.localStorage.setItem(STORAGE_KEY, "conv-1");
    listConversationsMock.mockResolvedValue([makeConversation()]);
    render(<ChatPage />);

    await screen.findByRole("heading", { name: "Quarterly revenue" });
    fireEvent.click(screen.getByRole("button", { name: "+ New chat" }));

    expect(
      await screen.findByRole("heading", { name: "New chat" }),
    ).toBeInTheDocument();
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("shows the unavailable state for a deleted conversation (404)", async () => {
    window.localStorage.setItem(STORAGE_KEY, "gone");
    fetchConversationMock.mockRejectedValue(
      new ApiError(404, "Conversation not found"),
    );
    render(<ChatPage />);

    expect(
      await screen.findByRole("heading", { name: "Conversation unavailable" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("This conversation no longer exists."),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Start a new conversation" }),
    );
    expect(
      await screen.findByRole("heading", { name: "New chat" }),
    ).toBeInTheDocument();
  });
});

describe("/chat — LLM settings", () => {
  it("opens the settings modal from the gear button", async () => {
    render(<ChatPage />);

    fireEvent.click(screen.getByRole("button", { name: "LLM settings" }));

    expect(
      await screen.findByRole("dialog", { name: "LLM settings" }),
    ).toBeInTheDocument();
  });

  it("closes the modal, shows the saved notice, and refreshes the model name", async () => {
    render(<ChatPage />);

    fireEvent.click(screen.getByRole("button", { name: "LLM settings" }));
    await screen.findByLabelText("Model");
    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "llama3.1" },
    });
    // The refresh after the save returns the new model name.
    fetchLlmSettingsMock.mockResolvedValue(
      makeLlmSettings({ model: "llama3.1" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    const notice = await screen.findByText("LLM settings saved.");
    expect(notice).toHaveAttribute("role", "status");
    expect(
      screen.queryByRole("dialog", { name: "LLM settings" }),
    ).not.toBeInTheDocument();
    expect(await screen.findByText("llama3.1")).toBeInTheDocument();
  });
});

describe("/chat — composer wiring", () => {
  it("sends the composer draft to the chat stream", async () => {
    render(<ChatPage />);

    const textarea = await screen.findByLabelText("Chat message");
    fireEvent.change(textarea, {
      target: { value: "What is the total revenue?" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(streamChatMock).toHaveBeenCalledTimes(1));
    expect(streamChatMock).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: null,
        message: "What is the total revenue?",
      }),
      expect.anything(),
      expect.anything(),
    );
  });
});