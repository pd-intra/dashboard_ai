/**
 * /chat page (app/chat/page.tsx): header (home link, conversation title,
 * model name from GET /api/settings/llm, LLM settings gear + modal + saved
 * notice), sidebar/ChatPanel wiring, the M3 roadmap criterion
 * "conversation restored after refresh" (localStorage selection), and the
 * M4 dashboards column (side-by-side layout, conversation-scoped panel —
 * swapping conversations clears it, a new chat fetches nothing — SSE
 * dashboard events merged into the grid after the meta adoption,
 * rename/delete wiring).
 *
 * lib/api and lib/sse are mocked: no real network is ever touched. Real
 * timers (like app/page.test.tsx): the deferred mount work settles via
 * findBy and waitFor queries. recharts is stubbed (jsdom has no
 * ResizeObserver) — same inline stub as the widget component tests.
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ChatPage from "@/app/chat/page";
import {
  ApiError,
  deleteDashboard,
  fetchConversation,
  fetchLlmSettings,
  listConversations,
  listDashboards,
  updateDashboard,
  updateLlmSettings,
} from "@/lib/api";
import { streamChat } from "@/lib/sse";
import type {
  ChatMessage,
  Conversation,
  ConversationDetail,
} from "@/lib/chatTypes";
import type { LlmSettings } from "@/lib/types";
import type { Dashboard } from "@/lib/widgets";

vi.mock("recharts", () => {
  const makeStub = (componentName: string) =>
    function RechartsStub(props: { children?: unknown }) {
      return createElement("div", { "data-testid": componentName }, props.children as string);
    };
  const componentNames = [
    "Area",
    "AreaChart",
    "Bar",
    "BarChart",
    "CartesianGrid",
    "LabelList",
    "Legend",
    "Line",
    "LineChart",
    "Pie",
    "PieChart",
    "ResponsiveContainer",
    "Tooltip",
    "XAxis",
    "YAxis",
  ];
  return Object.fromEntries(
    componentNames.map((componentName) => [componentName, makeStub(componentName)]),
  );
});

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    listConversations: vi.fn(),
    fetchConversation: vi.fn(),
    fetchLlmSettings: vi.fn(),
    updateLlmSettings: vi.fn(),
    listDashboards: vi.fn(),
    updateDashboard: vi.fn(),
    deleteDashboard: vi.fn(),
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
const listDashboardsMock = vi.mocked(listDashboards);
const updateDashboardMock = vi.mocked(updateDashboard);
const deleteDashboardMock = vi.mocked(deleteDashboard);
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

/** Frozen M4 dashboard row (spec 02 §Widget contract). */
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

beforeEach(() => {
  window.localStorage.clear();
  listConversationsMock.mockReset();
  fetchConversationMock.mockReset();
  fetchLlmSettingsMock.mockReset();
  updateLlmSettingsMock.mockReset();
  listDashboardsMock.mockReset();
  updateDashboardMock.mockReset();
  deleteDashboardMock.mockReset();
  streamChatMock.mockReset();
  listConversationsMock.mockResolvedValue([]);
  fetchConversationMock.mockResolvedValue(makeConversationDetail());
  fetchLlmSettingsMock.mockResolvedValue(makeLlmSettings());
  updateLlmSettingsMock.mockResolvedValue(makeLlmSettings());
  listDashboardsMock.mockResolvedValue([]);
  updateDashboardMock.mockResolvedValue(makeDashboard());
  deleteDashboardMock.mockResolvedValue(undefined);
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

describe("/chat — dashboards column (M4)", () => {
  it("renders the Dashboards column alongside the chat panel", async () => {
    render(<ChatPage />);

    // The column region and the chat composer coexist on the page.
    expect(
      await screen.findByRole("region", { name: "Dashboards" }),
    ).toBeInTheDocument();
    expect(await screen.findByLabelText("Chat message")).toBeInTheDocument();
    // Empty state until the agent builds one.
    expect(
      screen.getByText("No dashboards yet — ask the agent to build one."),
    ).toBeInTheDocument();
  });

  it("loads the conversation's dashboards and renders the selected dashboard", async () => {
    // The panel is scoped: the fetch fires once the selection settles.
    window.localStorage.setItem(STORAGE_KEY, "conv-1");
    const dashboard = makeDashboard();
    listDashboardsMock.mockResolvedValue([dashboard]);
    render(<ChatPage />);

    expect(await screen.findByRole("heading", { name: /Sales dashboard/ })).toBeInTheDocument();
    // The selected dashboard's widgets render through WidgetChart.
    expect(
      screen.getByRole("region", { name: "Sales per month" }),
    ).toBeInTheDocument();
  });

  it("merges a dashboard SSE event from the stream into the grid", async () => {
    const created = makeDashboard({ id: "dash-2", title: "Ops dashboard" });
    streamChatMock.mockImplementation(async (_request, callbacks) => {
      callbacks?.onMeta({ conversation_id: "conv-1" });
      callbacks?.onDashboard({ action: "created", dashboard: created });
      callbacks?.onDone();
    });
    render(<ChatPage />);

    const textarea = await screen.findByLabelText("Chat message");
    fireEvent.change(textarea, { target: { value: "Build me a dashboard" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    // The created dashboard is selected in the grid without any reload.
    expect(
      await screen.findByRole("heading", { name: /Ops dashboard/ }),
    ).toBeInTheDocument();
    // New chat: no mount fetch; the single scoped fetch fires once the
    // `meta` adoption settles, and the SSE event is replayed into it.
    expect(listDashboardsMock).toHaveBeenCalledTimes(1);
  });

  it("swaps the dashboard panel when the conversation changes (M4)", async () => {
    listConversationsMock.mockResolvedValue([
      makeConversation({ id: "conv-1", title: "Quarterly revenue" }),
      makeConversation({ id: "conv-2", title: "Headcount" }),
    ]);
    fetchConversationMock.mockImplementation((id: string) =>
      Promise.resolve(
        makeConversationDetail({
          id,
          title: id === "conv-1" ? "Quarterly revenue" : "Headcount",
        }),
      ),
    );
    // Only conv-1 has a dashboard (frozen contract: scoped query).
    listDashboardsMock.mockImplementation((conversationId?: string) =>
      Promise.resolve(
        conversationId === "conv-1" ? [makeDashboard()] : [],
      ),
    );
    render(<ChatPage />);

    fireEvent.click(
      await screen.findByRole("button", { name: /Quarterly revenue/ }),
    );
    expect(
      await screen.findByRole("heading", { name: /Sales dashboard/ }),
    ).toBeInTheDocument();

    // Switching conversations drops the previous panel immediately…
    fireEvent.click(screen.getByRole("button", { name: /Headcount/ }));
    expect(
      screen.queryByRole("heading", { name: /Sales dashboard/ }),
    ).not.toBeInTheDocument();
    // …and the new scope stays empty (no dashboard lingers).
    expect(
      await screen.findByText(
        "No dashboards yet — ask the agent to build one.",
      ),
    ).toBeInTheDocument();
  });

  it("clears the dashboard panel when starting a new chat (M4)", async () => {
    window.localStorage.setItem(STORAGE_KEY, "conv-1");
    listDashboardsMock.mockResolvedValue([makeDashboard()]);
    render(<ChatPage />);

    await screen.findByRole("heading", { name: /Sales dashboard/ });
    fireEvent.click(screen.getByRole("button", { name: "+ New chat" }));

    // The panel empties and the new chat fetches nothing.
    expect(
      await screen.findByText(
        "No dashboards yet — ask the agent to build one.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: /Sales dashboard/ }),
    ).not.toBeInTheDocument();
    expect(listDashboardsMock).toHaveBeenCalledTimes(1); // conv-1 only.
  });

  it("wires the grid delete button to the delete API after confirmation", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    window.localStorage.setItem(STORAGE_KEY, "conv-1");
    const dashboard = makeDashboard();
    listDashboardsMock.mockResolvedValue([dashboard]);
    render(<ChatPage />);

    await screen.findByRole("heading", { name: /Sales dashboard/ });
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(deleteDashboardMock).toHaveBeenCalledWith("dash-1"));
    // The row disappears from the column once the deletion succeeds.
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: /Sales dashboard/ }),
      ).not.toBeInTheDocument(),
    );
  });

  it("wires the grid rename button to the update API", async () => {
    window.localStorage.setItem(STORAGE_KEY, "conv-1");
    const dashboard = makeDashboard();
    listDashboardsMock.mockResolvedValue([dashboard]);
    updateDashboardMock.mockResolvedValue(
      makeDashboard({ title: "Revenue dashboard" }),
    );
    render(<ChatPage />);

    await screen.findByRole("heading", { name: /Sales dashboard/ });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    const input = screen.getByRole("textbox", { name: "Dashboard title" });
    fireEvent.change(input, { target: { value: "Revenue dashboard" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(updateDashboardMock).toHaveBeenCalledWith("dash-1", {
        title: "Revenue dashboard",
      }),
    );
    expect(
      await screen.findByRole("heading", { name: /Revenue dashboard/ }),
    ).toBeInTheDocument();
  });

  it("surfaces a dashboard list failure in the column", async () => {
    window.localStorage.setItem(STORAGE_KEY, "conv-1");
    listDashboardsMock.mockRejectedValue(new Error("Backend unavailable"));
    render(<ChatPage />);

    const region = await screen.findByRole("region", { name: "Dashboards" });
    await waitFor(() =>
      expect(region).toHaveTextContent("Backend unavailable"),
    );
  });
});