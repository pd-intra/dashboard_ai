/**
 * ChatPanel component (spec 02 §Frontend rendering): persisted + live
 * transcript bubbles, tool indicator chips (pending -> outcome, red on
 * failure), the aria-live region, composer keyboard behaviour (Enter sends,
 * Shift+Enter and IME composition insert a newline), Stop button, and the
 * loading / error / missing-conversation states. Pure props — no network.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";

import ChatPanel from "@/components/ChatPanel";
import type { ChatMessage } from "@/lib/chatTypes";

const CREATED_AT = "2026-01-15T12:30:00.000Z";

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: "msg-1",
    role: "user",
    content: "What is the total revenue?",
    created_at: CREATED_AT,
    ...overrides,
  };
}

type ChatPanelProps = ComponentProps<typeof ChatPanel>;

function renderPanel(overrides: Partial<ChatPanelProps> = {}) {
  const onSend = vi.fn();
  const onStop = vi.fn();
  const onNewChat = vi.fn();
  render(
    <ChatPanel
      messages={[]}
      liveEntries={[]}
      messagesLoading={false}
      messagesError={null}
      conversationMissing={false}
      streamError={null}
      isStreaming={false}
      onSend={onSend}
      onStop={onStop}
      onNewChat={onNewChat}
      {...overrides}
    />,
  );
  return { onSend, onStop, onNewChat };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ChatPanel — transcript", () => {
  it("renders the chat section and the keyboard hint", () => {
    renderPanel();

    expect(screen.getByRole("region", { name: "Chat" })).toBeInTheDocument();
    expect(
      screen.getByText("Enter to send, Shift+Enter for a new line."),
    ).toBeInTheDocument();
  });

  it("shows the empty state for a fresh conversation", () => {
    renderPanel();

    expect(
      screen.getByText(
        "Ask a question about your ingested documents to get started.",
      ),
    ).toBeInTheDocument();
  });

  it("renders persisted messages as bubbles, user and assistant styled apart", () => {
    renderPanel({
      messages: [
        makeMessage({ content: "What is the total revenue?" }),
        makeMessage({
          id: "msg-2",
          role: "assistant",
          content: "The total revenue is 42.",
        }),
      ],
    });

    // User bubble: a plain <p> carrying the dark shell.
    const userBubble = screen.getByText("What is the total revenue?");
    expect(userBubble.tagName).toBe("P");
    expect(userBubble.className).toContain("bg-neutral-900"); // User: dark.

    // Assistant text renders as markdown, so the light bubble shell sits on
    // the wrapper around the rendered text.
    const assistantText = screen.getByText("The total revenue is 42.");
    const assistantBubble = assistantText.closest("[class~='bg-neutral-100']");
    expect(assistantBubble).not.toBeNull(); // Assistant: light.
  });

  it("preserves line breaks inside a bubble", () => {
    renderPanel({
      messages: [
        makeMessage({ role: "assistant", content: "line one\nline two" }),
      ],
    });

    // getByText normalizes whitespace; the raw text keeps the line break.
    const bubble = screen.getByText(/line one/);
    expect(bubble.textContent).toBe("line one\nline two");
  });

  it("renders live text inside the polite live region", () => {
    renderPanel({
      liveEntries: [{ kind: "text", content: "Streaming answer…" }],
    });

    const text = screen.getByText("Streaming answer…");
    expect(text.closest('[aria-live="polite"]')).not.toBeNull();
  });

  it("hides the empty state once a live transcript exists", () => {
    renderPanel({
      liveEntries: [{ kind: "text", content: "partial" }],
    });

    expect(
      screen.queryByText(
        "Ask a question about your ingested documents to get started.",
      ),
    ).not.toBeInTheDocument();
  });
});

describe("ChatPanel — tool indicators", () => {
  it("shows a pending chip between tool_call and tool_result", () => {
    renderPanel({
      liveEntries: [
        { kind: "tool", name: "search_documents", result: null },
      ],
    });

    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Searching documents…");
  });

  it("shows the pending chip label for list_documents", () => {
    renderPanel({
      liveEntries: [{ kind: "tool", name: "list_documents", result: null }],
    });

    expect(screen.getByRole("status")).toHaveTextContent("Listing documents…");
  });

  it("shows a compact ok outcome once the result arrived", () => {
    renderPanel({
      liveEntries: [
        {
          kind: "tool",
          name: "search_documents",
          result: {
            name: "search_documents",
            ok: true,
            summary: "3 matching chunks",
          },
        },
      ],
    });

    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(
      "Searched documents — ok: 3 matching chunks",
    );
    expect(status.className).not.toContain("text-red-700");
  });

  it("marks a failed tool outcome in red", () => {
    renderPanel({
      liveEntries: [
        {
          kind: "tool",
          name: "list_documents",
          result: {
            name: "list_documents",
            ok: false,
            summary: "permission denied",
          },
        },
      ],
    });

    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(
      "Listed documents — failed: permission denied",
    );
    expect(status.className).toContain("text-red-700");
  });
});

describe("ChatPanel — states", () => {
  it("shows the loading status and hides the empty state while loading", () => {
    renderPanel({ messagesLoading: true });

    expect(screen.getByRole("status")).toHaveTextContent(
      "Loading conversation…",
    );
    expect(
      screen.queryByText(
        "Ask a question about your ingested documents to get started.",
      ),
    ).not.toBeInTheDocument();
  });

  it("shows the history error as an alert", () => {
    renderPanel({ messagesError: "Failed to load the conversation." });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Failed to load the conversation.",
    );
  });

  it("shows the stream error as an alert", () => {
    renderPanel({ streamError: "Chat request failed with status 500" });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Chat request failed with status 500",
    );
  });

  it("shows the missing-conversation state with an escape hatch", () => {
    const { onNewChat } = renderPanel({ conversationMissing: true });

    expect(
      screen.getByText("This conversation no longer exists."),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(
        "Ask a question about your ingested documents to get started.",
      ),
    ).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Start a new conversation" }),
    );
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });

  it("disables the composer and changes the placeholder when missing", () => {
    renderPanel({ conversationMissing: true });

    const textarea = screen.getByLabelText("Chat message");
    expect(textarea).toBeDisabled();
    expect(textarea).toHaveAttribute(
      "placeholder",
      "This conversation is unavailable.",
    );
  });
});

describe("ChatPanel — composer", () => {
  it("shows the default placeholder and an enabled Send button for a draft", () => {
    renderPanel();

    const textarea = screen.getByLabelText("Chat message");
    expect(textarea).toHaveAttribute(
      "placeholder",
      "Ask a question about your ingested documents…",
    );
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();

    fireEvent.change(textarea, { target: { value: "Hello" } });
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("sends the draft on Enter and clears the textarea", () => {
    const { onSend } = renderPanel();

    const textarea = screen.getByLabelText("Chat message");
    fireEvent.change(textarea, { target: { value: "Hello" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith("Hello");
    expect(textarea).toHaveValue("");
  });

  it("does not send on Shift+Enter (newline instead)", () => {
    const { onSend } = renderPanel();

    const textarea = screen.getByLabelText("Chat message");
    fireEvent.change(textarea, { target: { value: "Hello" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });

    expect(onSend).not.toHaveBeenCalled();
    expect(textarea).toHaveValue("Hello");
  });

  it("does not send while an IME composition is active", () => {
    const { onSend } = renderPanel();

    const textarea = screen.getByLabelText("Chat message");
    fireEvent.change(textarea, { target: { value: "Hello" } });
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });

    expect(onSend).not.toHaveBeenCalled();
  });

  it("does not send a blank draft on Enter", () => {
    const { onSend } = renderPanel();

    const textarea = screen.getByLabelText("Chat message");
    fireEvent.change(textarea, { target: { value: "   " } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(onSend).not.toHaveBeenCalled();
  });

  it("sends via the Send button and clears the draft", () => {
    const { onSend } = renderPanel();

    const textarea = screen.getByLabelText("Chat message");
    fireEvent.change(textarea, { target: { value: "Hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(onSend).toHaveBeenCalledWith("Hello");
    expect(textarea).toHaveValue("");
  });

  it("replaces Send with Stop while streaming and disables the composer", () => {
    const { onStop } = renderPanel({ isStreaming: true });

    const textarea = screen.getByLabelText("Chat message");
    expect(textarea).toBeDisabled();
    expect(textarea).toHaveAttribute("placeholder", "Waiting for the reply…");
    expect(
      screen.queryByRole("button", { name: "Send" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });
});