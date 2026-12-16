/**
 * ConversationList component (spec 02 §/chat sidebar): conversation rows
 * with formatted timestamps, selection highlighting (aria-current), and the
 * loading / error / empty states. Pure props — no network involved.
 *
 * Colocated fixtures: fixtures.ts only covers documents (not editable here).
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";

import ConversationList from "@/components/ConversationList";
import { formatDateTime } from "@/lib/format";
import type { Conversation } from "@/lib/chatTypes";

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

type ConversationListProps = ComponentProps<typeof ConversationList>;

function renderList(overrides: Partial<ConversationListProps> = {}) {
  const onSelect = vi.fn();
  const onNewChat = vi.fn();
  render(
    <ConversationList
      conversations={[]}
      selectedId={null}
      loading={false}
      error={null}
      onSelect={onSelect}
      onNewChat={onNewChat}
      {...overrides}
    />,
  );
  return { onSelect, onNewChat };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ConversationList — structure", () => {
  it("renders a navigation labelled 'Conversations' with a New chat action", () => {
    renderList();

    expect(
      screen.getByRole("navigation", { name: "Conversations" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "+ New chat" })).toBeInTheDocument();
  });

  it("calls onNewChat when the New chat button is clicked", () => {
    const { onNewChat } = renderList();

    fireEvent.click(screen.getByRole("button", { name: "+ New chat" }));

    expect(onNewChat).toHaveBeenCalledTimes(1);
  });
});

describe("ConversationList — states", () => {
  it("shows the empty state when there are no conversations", () => {
    renderList();

    expect(screen.getByText("No conversations yet.")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("shows a loading status and hides the empty state while loading", () => {
    renderList({ loading: true });

    expect(screen.getByRole("status")).toHaveTextContent(
      "Loading conversations…",
    );
    expect(screen.queryByText("No conversations yet.")).not.toBeInTheDocument();
  });

  it("shows the fetch error as an alert and hides the empty state", () => {
    renderList({ error: "Backend unavailable" });

    expect(screen.getByRole("alert")).toHaveTextContent("Backend unavailable");
    expect(screen.queryByText("No conversations yet.")).not.toBeInTheDocument();
  });
});

describe("ConversationList — rows", () => {
  it("renders one button per conversation with its title and formatted timestamp", () => {
    const conversations = [
      makeConversation({
        id: "conv-1",
        title: "Quarterly revenue",
        updated_at: "2026-02-01T09:00:00.000Z",
      }),
      makeConversation({
        id: "conv-2",
        title: "Headcount",
        updated_at: "2026-01-15T12:30:00.000Z",
      }),
    ];
    renderList({ conversations });

    expect(screen.getByText("Quarterly revenue")).toBeInTheDocument();
    expect(screen.getByText("Headcount")).toBeInTheDocument();
    expect(screen.getByText(formatDateTime("2026-02-01T09:00:00.000Z"))).toBeInTheDocument();
    expect(screen.getByText(formatDateTime("2026-01-15T12:30:00.000Z"))).toBeInTheDocument();
  });

  it("calls onSelect with the conversation id when a row is clicked", () => {
    const { onSelect } = renderList({
      conversations: [
        makeConversation({ id: "conv-7", title: "Churn analysis" }),
      ],
    });

    fireEvent.click(screen.getByRole("button", { name: /Churn analysis/ }));

    expect(onSelect).toHaveBeenCalledWith("conv-7");
  });

  it("marks the selected conversation with aria-current only", () => {
    renderList({
      conversations: [
        makeConversation({ id: "conv-1", title: "Quarterly revenue" }),
        makeConversation({ id: "conv-2", title: "Headcount" }),
      ],
      selectedId: "conv-1",
    });

    const selected = screen.getByRole("button", { name: /Quarterly revenue/ });
    const other = screen.getByRole("button", { name: /Headcount/ });
    expect(selected).toHaveAttribute("aria-current", "true");
    expect(other).not.toHaveAttribute("aria-current");
  });

  it("exposes the full title for truncated rows", () => {
    renderList({
      conversations: [makeConversation({ title: "A very long conversation title" })],
    });

    expect(screen.getByText("A very long conversation title")).toHaveAttribute(
      "title",
      "A very long conversation title",
    );
  });
});