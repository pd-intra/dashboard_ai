/**
 * useDashboards hook (spec 02 §M4, roadmap M4): the dashboard list state of
 * the /chat page — load on mount, error state, manual refresh, SSE
 * `dashboard` event merging (created prepends + selects, updated replaces +
 * selects, widget_removed replaces silently), selection with fallback to the
 * newest activity when the selected dashboard disappears, and the
 * rename/delete actions with their error handling.
 *
 * lib/api is mocked: no real network is ever touched. Fake timers make the
 * deferred mount fetch deterministic (same pattern as useChat.test.ts).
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

function makeDashboard(overrides: Partial<Dashboard> = {}): Dashboard {
  return {
    id: "dash-1",
    title: "Sales dashboard",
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
 * Runs the fake timers and flushes the chained microtasks of the deferred
 * mount fetch (setTimeout(0) -> promise -> state updates).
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

    const { result } = renderHook(() => useDashboards());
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
    const { result } = renderHook(() => useDashboards());
    await tick();

    expect(result.current.dashboards).toEqual([]);
    expect(result.current.selected).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it("exposes the error when the list fetch fails", async () => {
    listDashboardsMock.mockRejectedValueOnce(new Error("Backend unavailable"));

    const { result } = renderHook(() => useDashboards());
    await tick();

    expect(result.current.error).toBe("Backend unavailable");
    expect(result.current.loading).toBe(false);
    expect(result.current.dashboards).toEqual([]);
  });

  it("clears a previous error on a successful refresh", async () => {
    listDashboardsMock.mockRejectedValueOnce(new Error("flaky"));

    const { result } = renderHook(() => useDashboards());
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
    const { result } = renderHook(() => useDashboards());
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

    const { result } = renderHook(() => useDashboards());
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

    const { result } = renderHook(() => useDashboards());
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

    const { result } = renderHook(() => useDashboards());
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

    const { result } = renderHook(() => useDashboards());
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

    const { result } = renderHook(() => useDashboards());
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

    const { result } = renderHook(() => useDashboards());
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

    const { result } = renderHook(() => useDashboards());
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

    const { result } = renderHook(() => useDashboards());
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

    const { result } = renderHook(() => useDashboards());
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

    const { result } = renderHook(() => useDashboards());
    await tick();

    let error: string | null = null;
    await act(async () => {
      error = await result.current.remove("dash-1");
    });

    expect(error).toBe("Dashboard not found");
    expect(result.current.dashboards).toEqual([first]);
  });
});