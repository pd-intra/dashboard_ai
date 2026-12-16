/**
 * useDashboards hook (spec 02 §M4, roadmap M4): the dashboard list state of
 * the /chat page — conversation-scoped load (the panel swaps with the
 * selected conversation; a new chat is empty and fetches nothing), error
 * state, manual refresh, SSE `dashboard` event merging (created prepends +
 * selects, updated replaces + selects, widget_removed replaces silently,
 * events of another conversation are ignored), selection with fallback to
 * the newest activity when the selected dashboard disappears, and the
 * rename/delete actions with their error handling.
 *
 * lib/api is mocked: no real network is ever touched. Fake timers make the
 * effect-started fetch deterministic (same pattern as useChat.test.ts).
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

import { useDashboards } from "@/hooks/useDashboards";
import {
  deleteDashboard,
  listDashboards,
  updateDashboard,
} from "@/lib/api";
import type { Dashboard } from "@/lib/widgets";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    listDashboards: vi.fn(),
    updateDashboard: vi.fn(),
    deleteDashboard: vi.fn(),
  };
});

const listDashboardsMock = vi.mocked(listDashboards);
const updateDashboardMock = vi.mocked(updateDashboard);
const deleteDashboardMock = vi.mocked(deleteDashboard);

/** Frozen dashboard row shape (fixtures.ts only covers documents). */
const CREATED_AT = "2026-01-15T12:30:00.000Z";

/** The conversation the tests scope the panel to (frozen contract field). */
const CONVERSATION_ID = "conv-1";

function makeDashboard(overrides: Partial<Dashboard> = {}): Dashboard {
  return {
    id: "dash-1",
    title: "Sales dashboard",
    conversation_id: CONVERSATION_ID,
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

/**
 * Runs the fake timers and flushes the chained microtasks of the list fetch
 * (effect -> promise -> state updates).
 */
async function tick(ms = 1): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 12; i += 1) {
      await Promise.resolve();
    }
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  listDashboardsMock.mockReset();
  updateDashboardMock.mockReset();
  deleteDashboardMock.mockReset();
  listDashboardsMock.mockResolvedValue([]);
  deleteDashboardMock.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("useDashboards — initial load", () => {
  it("loads the list on mount, clears loading, and selects the first row", async () => {
    const dashboards = [
      makeDashboard(),
      makeDashboard({ id: "dash-2", title: "Ops dashboard" }),
    ];
    listDashboardsMock.mockResolvedValue(dashboards);

    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    expect(result.current.loading).toBe(true);
    expect(result.current.dashboards).toEqual([]);

    await tick();

    expect(listDashboardsMock).toHaveBeenCalledTimes(1);
    expect(result.current.dashboards).toEqual(dashboards);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
    // No user pick yet: the selection follows the newest activity (row 1).
    expect(result.current.selected).toEqual(dashboards[0]);
  });

  it("exposes an empty list and a null selection when nothing exists", async () => {
    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    await tick();

    expect(result.current.dashboards).toEqual([]);
    expect(result.current.selected).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it("exposes the error when the list fetch fails", async () => {
    listDashboardsMock.mockRejectedValueOnce(new Error("Backend unavailable"));

    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    await tick();

    expect(result.current.error).toBe("Backend unavailable");
    expect(result.current.loading).toBe(false);
    expect(result.current.dashboards).toEqual([]);
  });

  it("clears a previous error on a successful refresh", async () => {
    listDashboardsMock.mockRejectedValueOnce(new Error("flaky"));

    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    await tick();
    expect(result.current.error).toBe("flaky");

    listDashboardsMock.mockResolvedValueOnce([makeDashboard()]);
    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.error).toBeNull();
    expect(result.current.dashboards).toHaveLength(1);
  });

  it("refresh() re-fetches the list on demand", async () => {
    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    await tick();
    expect(listDashboardsMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.refresh();
    });
    expect(listDashboardsMock).toHaveBeenCalledTimes(2);
  });
});

describe("useDashboards — applyDashboardEvent (SSE dashboard events)", () => {
  it("prepends a created dashboard and selects it", async () => {
    const existing = makeDashboard({ id: "dash-1" });
    listDashboardsMock.mockResolvedValue([existing]);
    const created = makeDashboard({ id: "dash-2", title: "Ops dashboard" });

    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    await tick();

    act(() => {
      result.current.applyDashboardEvent({ action: "created", dashboard: created });
    });

    expect(result.current.dashboards).toEqual([created, existing]);
    expect(result.current.selected).toEqual(created);
  });

  it("replaces an updated dashboard in place and selects it", async () => {
    const first = makeDashboard({ id: "dash-1", title: "Sales dashboard" });
    const second = makeDashboard({ id: "dash-2", title: "Ops dashboard" });
    listDashboardsMock.mockResolvedValue([first, second]);

    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    await tick();

    const updatedSecond = makeDashboard({
      id: "dash-2",
      title: "Ops dashboard v2",
    });
    act(() => {
      result.current.applyDashboardEvent({
        action: "updated",
        dashboard: updatedSecond,
      });
    });

    // Position preserved (not moved to the top), row replaced, selected.
    expect(result.current.dashboards).toEqual([first, updatedSecond]);
    expect(result.current.selected).toEqual(updatedSecond);
  });

  it("replaces on widget_removed without changing the selection", async () => {
    const first = makeDashboard({ id: "dash-1" });
    const second = makeDashboard({ id: "dash-2", title: "Ops dashboard" });
    listDashboardsMock.mockResolvedValue([first, second]);

    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    await tick();
    expect(result.current.selected).toEqual(first);

    const shrunkSecond = makeDashboard({ id: "dash-2", title: "Ops dashboard", widgets: [] });
    act(() => {
      result.current.applyDashboardEvent({
        action: "widget_removed",
        dashboard: shrunkSecond,
      });
    });

    expect(result.current.dashboards).toEqual([first, shrunkSecond]);
    // No implicit selection change for widget_removed.
    expect(result.current.selected).toEqual(first);
  });
});

describe("useDashboards — selection", () => {
  it("selects a dashboard by id from the picker", async () => {
    const first = makeDashboard({ id: "dash-1" });
    const second = makeDashboard({ id: "dash-2", title: "Ops dashboard" });
    listDashboardsMock.mockResolvedValue([first, second]);

    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    await tick();

    act(() => {
      result.current.select("dash-2");
    });

    expect(result.current.selected).toEqual(second);
  });

  it("falls back to the first row when the selected dashboard is deleted", async () => {
    const first = makeDashboard({ id: "dash-1" });
    const second = makeDashboard({ id: "dash-2", title: "Ops dashboard" });
    listDashboardsMock.mockResolvedValue([first, second]);

    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    await tick();

    act(() => {
      result.current.select("dash-2");
    });
    expect(result.current.selected).toEqual(second);

    deleteDashboardMock.mockResolvedValue(undefined);
    await act(async () => {
      const error = await result.current.remove("dash-2");
      expect(error).toBeNull();
    });

    // The pick pointed at a deleted dashboard: fall back to the first row.
    expect(result.current.selected).toEqual(first);
  });

  it("ignores a selection of an unknown id (falls back to the first row)", async () => {
    const first = makeDashboard({ id: "dash-1" });
    listDashboardsMock.mockResolvedValue([first]);

    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    await tick();

    act(() => {
      result.current.select("does-not-exist");
    });

    expect(result.current.selected).toEqual(first);
  });
});

describe("useDashboards — rename", () => {
  it("renames via updateDashboard and replaces the row in place", async () => {
    const first = makeDashboard({ id: "dash-1" });
    const second = makeDashboard({ id: "dash-2", title: "Ops dashboard" });
    listDashboardsMock.mockResolvedValue([first, second]);
    const renamed = makeDashboard({ id: "dash-2", title: "Revenue ops" });
    updateDashboardMock.mockResolvedValue(renamed);

    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    await tick();

    let error: string | null = null;
    await act(async () => {
      error = await result.current.rename("dash-2", "Revenue ops");
    });

    expect(error).toBeNull();
    expect(updateDashboardMock).toHaveBeenCalledWith("dash-2", {
      title: "Revenue ops",
    });
    expect(result.current.dashboards).toEqual([first, renamed]);
  });

  it("returns the error message and keeps the list when the rename fails", async () => {
    const first = makeDashboard({ id: "dash-1" });
    listDashboardsMock.mockResolvedValue([first]);
    updateDashboardMock.mockRejectedValueOnce(new Error("Dashboard not found"));

    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    await tick();

    let error: string | null = null;
    await act(async () => {
      error = await result.current.rename("dash-1", "New title");
    });

    expect(error).toBe("Dashboard not found");
    expect(result.current.dashboards).toEqual([first]);
  });
});

describe("useDashboards — remove", () => {
  it("deletes via deleteDashboard and drops the row", async () => {
    const first = makeDashboard({ id: "dash-1" });
    const second = makeDashboard({ id: "dash-2", title: "Ops dashboard" });
    listDashboardsMock.mockResolvedValue([first, second]);
    deleteDashboardMock.mockResolvedValue(undefined);

    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    await tick();

    let error: string | null = null;
    await act(async () => {
      error = await result.current.remove("dash-2");
    });

    expect(error).toBeNull();
    expect(deleteDashboardMock).toHaveBeenCalledWith("dash-2");
    expect(result.current.dashboards).toEqual([first]);
  });

  it("returns the error message and keeps the list when the delete fails", async () => {
    const first = makeDashboard({ id: "dash-1" });
    listDashboardsMock.mockResolvedValue([first]);
    deleteDashboardMock.mockRejectedValueOnce(new Error("Dashboard not found"));

    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    await tick();

    let error: string | null = null;
    await act(async () => {
      error = await result.current.remove("dash-1");
    });

    expect(error).toBe("Dashboard not found");
    expect(result.current.dashboards).toEqual([first]);
  });
});

describe("useDashboards — conversation scoping (spec 02 §Tools)", () => {
  /** Renders the hook with a switchable conversation scope. */
  function renderScopable() {
    return renderHook(
      ({ conversationId }: { conversationId: string | null }) =>
        useDashboards(conversationId),
      { initialProps: { conversationId: CONVERSATION_ID } },
    );
  }

  it("fetches the list scoped to the selected conversation", async () => {
    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    await tick();

    expect(listDashboardsMock).toHaveBeenCalledWith(CONVERSATION_ID);
    expect(result.current.loading).toBe(false);
  });

  it("a new chat (null scope) shows an empty panel and fetches nothing", async () => {
    listDashboardsMock.mockResolvedValue([makeDashboard()]);

    const { result } = renderHook(() => useDashboards(null));
    await tick();

    expect(listDashboardsMock).not.toHaveBeenCalled();
    expect(result.current.loading).toBe(false);
    expect(result.current.dashboards).toEqual([]);
    expect(result.current.selected).toBeNull();

    // A manual refresh has nothing scoped to load either.
    await act(async () => {
      await result.current.refresh();
    });
    expect(listDashboardsMock).not.toHaveBeenCalled();
  });

  it("switching conversations swaps the panel (old rows never linger)", async () => {
    const conv1 = [makeDashboard({ id: "dash-1", title: "Conv 1 dashboard" })];
    const conv2 = [makeDashboard({ id: "dash-2", title: "Conv 2 dashboard" })];
    listDashboardsMock.mockImplementation((conversationId?: string) =>
      Promise.resolve(conversationId === CONVERSATION_ID ? conv1 : conv2),
    );

    const { result, rerender } = renderScopable();
    await tick();
    expect(result.current.dashboards).toEqual(conv1);

    rerender({ conversationId: "conv-2" });
    // The previous scope's list is dropped as soon as the conversation
    // changes — it must not stay visible while the new fetch is in flight.
    expect(result.current.dashboards).toEqual([]);
    await tick();
    expect(result.current.dashboards).toEqual(conv2);
    expect(result.current.selected).toEqual(conv2[0]);
  });

  it("switching conversations resets the user's dashboard pick", async () => {
    const conv1 = [
      makeDashboard({ id: "dash-1", title: "A" }),
      makeDashboard({ id: "dash-2", title: "B" }),
    ];
    const conv2 = [makeDashboard({ id: "dash-3", title: "C" })];
    listDashboardsMock.mockImplementation((conversationId?: string) =>
      Promise.resolve(conversationId === CONVERSATION_ID ? conv1 : conv2),
    );

    const { result, rerender } = renderScopable();
    await tick();
    act(() => {
      result.current.select("dash-2");
    });
    expect(result.current.selected?.id).toBe("dash-2");

    rerender({ conversationId: "conv-2" });
    await tick();
    // The pick belonged to the old conversation: the new scope falls back
    // to its newest activity.
    expect(result.current.selected?.id).toBe("dash-3");
  });

  it("drops a stale list response when the conversation changed meanwhile", async () => {
    let resolveSlow: ((value: Dashboard[]) => void) | null = null;
    const slow = new Promise<Dashboard[]>((resolve) => {
      resolveSlow = resolve;
    });
    listDashboardsMock.mockImplementation((conversationId?: string) =>
      conversationId === CONVERSATION_ID
        ? slow
        : Promise.resolve([makeDashboard({ id: "dash-9", title: "Conv 2" })]),
    );

    const { result, rerender } = renderScopable();
    // The conv-1 fetch is still pending when the scope changes…
    rerender({ conversationId: "conv-2" });
    await tick();
    expect(result.current.dashboards.map((d) => d.id)).toEqual(["dash-9"]);

    // …the late conv-1 response must not overwrite the new scope.
    await act(async () => {
      resolveSlow?.([makeDashboard({ id: "dash-1", title: "Conv 1" })]);
    });
    await tick();
    expect(result.current.dashboards.map((d) => d.id)).toEqual(["dash-9"]);
  });

  it("ignores SSE events owned by another conversation (or by none)", async () => {
    const mine = makeDashboard({ id: "dash-1" });
    listDashboardsMock.mockResolvedValue([mine]);

    const { result } = renderHook(() => useDashboards(CONVERSATION_ID));
    await tick();

    // Another conversation's dashboard: never enters this panel.
    act(() => {
      result.current.applyDashboardEvent({
        action: "created",
        dashboard: makeDashboard({
          id: "dash-2",
          conversation_id: "conv-2",
          title: "Elsewhere",
        }),
      });
    });
    expect(result.current.dashboards).toEqual([mine]);
    expect(result.current.selected).toEqual(mine);

    // A legacy row without a conversation: likewise ignored.
    act(() => {
      result.current.applyDashboardEvent({
        action: "created",
        dashboard: makeDashboard({
          id: "dash-3",
          conversation_id: null,
          title: "Legacy",
        }),
      });
    });
    expect(result.current.dashboards).toEqual([mine]);
  });

  it("keeps a new chat's panel empty when SSE events arrive", async () => {
    const { result } = renderHook(() => useDashboards(null));
    await tick();

    // The event is buffered (an adoption could still replay it into a
    // scope) but never shown: a chat that stays a new chat keeps its
    // empty panel.
    act(() => {
      result.current.applyDashboardEvent({
        action: "created",
        dashboard: makeDashboard({ conversation_id: CONVERSATION_ID }),
      });
    });
    expect(result.current.dashboards).toEqual([]);
    expect(result.current.selected).toBeNull();
  });

  it("replays events buffered before the scope settled (adoption race)", async () => {
    // The persisted list does not include the just-built dashboard yet.
    listDashboardsMock.mockResolvedValue([]);

    const { result, rerender } = renderHook(
      ({ conversationId }: { conversationId: string | null }) =>
        useDashboards(conversationId),
      { initialProps: { conversationId: null as string | null } },
    );

    // Same tick as the `meta` adoption: the event lands while the scope
    // is still null (the selection state has not re-rendered yet).
    act(() => {
      result.current.applyDashboardEvent({
        action: "created",
        dashboard: makeDashboard({ id: "dash-7", title: "Just built" }),
      });
    });
    expect(result.current.dashboards).toEqual([]); // Nothing shown while null.

    rerender({ conversationId: CONVERSATION_ID });
    await tick();

    // The buffered event is replayed into the (empty) persisted list and
    // becomes the selected dashboard.
    expect(result.current.dashboards.map((d) => d.id)).toEqual(["dash-7"]);
    expect(result.current.selected?.id).toBe("dash-7");
    expect(listDashboardsMock).toHaveBeenCalledTimes(1);
  });

  it("drops buffered events of another conversation on replay", async () => {
    listDashboardsMock.mockResolvedValue([]);

    const { result, rerender } = renderHook(
      ({ conversationId }: { conversationId: string | null }) =>
        useDashboards(conversationId),
      { initialProps: { conversationId: null as string | null } },
    );

    act(() => {
      result.current.applyDashboardEvent({
        action: "created",
        dashboard: makeDashboard({
          id: "dash-8",
          conversation_id: "conv-2",
          title: "Elsewhere",
        }),
      });
    });

    rerender({ conversationId: CONVERSATION_ID });
    await tick();

    // The buffered event belongs to conv-2, not to the adopted scope:
    // it never enters the panel (and stays out of the way on later replays).
    expect(result.current.dashboards).toEqual([]);
    expect(result.current.selected).toBeNull();
  });
});