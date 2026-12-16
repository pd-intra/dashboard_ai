/**
 * DashboardGrid (spec 02 §M4, the /chat dashboards column): loading / error /
 * empty states, the multi-dashboard picker, inline rename (submit, cancel,
 * empty-title guard, error surfacing), delete with confirm dialog, widget
 * rendering through WidgetChart, and grid resilience (one broken widget does
 * not break the others).
 *
 * recharts is stubbed inline (same stub as WidgetChart.test.tsx): jsdom has
 * no ResizeObserver and chart internals are not what these tests assert.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import DashboardGrid from "@/components/DashboardGrid";
import type { Dashboard, Widget } from "@/lib/widgets";

vi.mock("recharts", () => {
  interface StubProps {
    children?: unknown;
    dataKey?: string;
    name?: string;
    nameKey?: string;
    type?: string;
    data?: readonly unknown[];
  }

  const makeStub = (componentName: string) =>
    function RechartsStub(props: StubProps) {
      const { children, dataKey, name, nameKey, type, data } = props;
      return createElement(
        "div",
        {
          "data-testid": componentName,
          ...(dataKey !== undefined ? { "data-datakey": dataKey } : {}),
          ...(name !== undefined ? { "data-series-name": name } : {}),
          ...(nameKey !== undefined ? { "data-namekey": nameKey } : {}),
          ...(type !== undefined ? { "data-type": type } : {}),
          ...(data !== undefined ? { "data-rows": String(data.length) } : {}),
        },
        children as string,
      );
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

/** Frozen row shapes (fixtures.ts only covers documents). */
const CREATED_AT = "2026-01-15T12:30:00.000Z";
const UPDATED_AT = "2026-01-16T09:00:00.000Z";

function makeWidget(overrides: Partial<Widget> = {}): Widget {
  return {
    id: "widget-1",
    type: "bar",
    title: "Sales per month",
    data: [{ label: "Jan", value: 120 }],
    config: null,
    ...overrides,
  };
}

function makeDashboard(overrides: Partial<Dashboard> = {}): Dashboard {
  return {
    id: "dash-1",
    title: "Sales dashboard",
    conversation_id: "conv-1",
    widgets: [makeWidget()],
    created_at: CREATED_AT,
    updated_at: UPDATED_AT,
    ...overrides,
  };
}

interface RenderOptions {
  dashboards?: Dashboard[];
  loading?: boolean;
  error?: string | null;
  selected?: Dashboard | null;
  onSelect?: (id: string) => void;
  onRename?: (id: string, title: string) => Promise<string | null>;
  onDelete?: (id: string) => Promise<string | null>;
}

function renderGrid(options: RenderOptions = {}) {
  const onSelect = options.onSelect ?? vi.fn();
  const onRename = options.onRename ?? vi.fn(async () => null);
  const onDelete = options.onDelete ?? vi.fn(async () => null);
  render(
    <DashboardGrid
      dashboards={options.dashboards ?? []}
      loading={options.loading ?? false}
      error={options.error ?? null}
      selected={
        options.selected !== undefined ? options.selected : (options.dashboards?.[0] ?? null)
      }
      onSelect={onSelect}
      onRename={onRename}
      onDelete={onDelete}
    />,
  );
  return { onSelect, onRename, onDelete };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("DashboardGrid — states", () => {
  it("shows the loading status while the first fetch is in flight", () => {
    renderGrid({ loading: true });

    expect(screen.getByRole("status")).toHaveTextContent("Loading dashboards…");
  });

  it("shows the list error when the fetch failed", () => {
    renderGrid({ error: "Backend unavailable" });

    expect(screen.getByRole("alert")).toHaveTextContent("Backend unavailable");
  });

  it("hides the error while still loading", () => {
    renderGrid({ loading: true, error: "Backend unavailable" });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("invites the user to build one when no dashboard exists", () => {
    renderGrid({ dashboards: [], selected: null });

    expect(
      screen.getByText("No dashboards yet — ask the agent to build one."),
    ).toBeInTheDocument();
  });

  it("shows the empty-widget hint for a dashboard without widgets", () => {
    renderGrid({
      dashboards: [makeDashboard({ widgets: [] })],
      selected: makeDashboard({ widgets: [] }),
    });

    expect(
      screen.getByText("This dashboard has no widgets yet."),
    ).toBeInTheDocument();
  });
});

describe("DashboardGrid — selected dashboard", () => {
  it("renders the title, the widget count and the widget cards", () => {
    const dashboard = makeDashboard({
      widgets: [makeWidget(), makeWidget({ id: "widget-2", title: "Costs" })],
    });
    renderGrid({ dashboards: [dashboard], selected: dashboard });

    expect(screen.getByRole("heading", { name: /Sales dashboard/ })).toBeInTheDocument();
    expect(screen.getByText(/2 widgets/)).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Sales per month" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Costs" })).toBeInTheDocument();
  });

  it("uses the singular widget count for one widget", () => {
    const dashboard = makeDashboard({ widgets: [makeWidget()] });
    renderGrid({ dashboards: [dashboard], selected: dashboard });

    expect(screen.getByText(/1 widget$/)).toBeInTheDocument();
  });

  it("keeps rendering the valid widgets when one widget is broken", () => {
    const broken = makeWidget({
      id: "widget-bad",
      title: "Broken widget",
      config: { xKey: "month" },
    });
    renderGrid({
      dashboards: [makeDashboard({ widgets: [makeWidget(), broken] })],
      selected: makeDashboard({ widgets: [makeWidget(), broken] }),
    });

    // The valid sibling renders, the broken one shows its alert card.
    expect(screen.getByRole("region", { name: "Sales per month" })).toBeInTheDocument();
    expect(screen.getByTestId("BarChart")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      'Invalid widget: x key "month" is not present in the data.',
    );
  });
});

describe("DashboardGrid — picker", () => {
  it("offers a picker with one option per dashboard when several exist", () => {
    const first = makeDashboard({ id: "dash-1" });
    const second = makeDashboard({ id: "dash-2", title: "Ops dashboard" });
    renderGrid({ dashboards: [first, second], selected: first });

    const select = screen.getByRole("combobox", { name: "Select dashboard" });
    expect(select).toHaveValue("dash-1");
    expect(screen.getAllByRole("option")).toHaveLength(2);
  });

  it("hides the picker when a single dashboard exists", () => {
    renderGrid({ dashboards: [makeDashboard()] });

    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("calls onSelect with the chosen id", () => {
    const first = makeDashboard({ id: "dash-1" });
    const second = makeDashboard({ id: "dash-2", title: "Ops dashboard" });
    const { onSelect } = renderGrid({ dashboards: [first, second], selected: first });

    fireEvent.change(screen.getByRole("combobox", { name: "Select dashboard" }), {
      target: { value: "dash-2" },
    });

    expect(onSelect).toHaveBeenCalledWith("dash-2");
  });
});

describe("DashboardGrid — rename", () => {
  it("edits the title inline and submits it", async () => {
    const dashboard = makeDashboard();
    const onRename = vi.fn(async () => null);
    renderGrid({ dashboards: [dashboard], selected: dashboard, onRename });

    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    const input = screen.getByRole("textbox", { name: "Dashboard title" });
    expect(input).toHaveValue("Sales dashboard");

    fireEvent.change(input, { target: { value: "Revenue dashboard" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(onRename).toHaveBeenCalledWith("dash-1", "Revenue dashboard");
    });
    // Success: the inline form closes again.
    await waitFor(() => {
      expect(screen.queryByRole("textbox", { name: "Dashboard title" })).not.toBeInTheDocument();
    });
  });

  it("disables Save while the draft title is empty", () => {
    const dashboard = makeDashboard();
    renderGrid({ dashboards: [dashboard], selected: dashboard });

    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Dashboard title" }), {
      target: { value: "   " },
    });

    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("surfaces the rename error message and keeps the form open", async () => {
    const dashboard = makeDashboard();
    const onRename = vi.fn(async () => "Dashboard not found");
    renderGrid({ dashboards: [dashboard], selected: dashboard, onRename });

    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Dashboard title" }), {
      target: { value: "Revenue dashboard" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Dashboard not found");
    });
    expect(
      screen.getByRole("textbox", { name: "Dashboard title" }),
    ).toBeInTheDocument();
  });

  it("cancels the rename on Escape without calling onRename", () => {
    const dashboard = makeDashboard();
    const onRename = vi.fn(async () => null);
    renderGrid({ dashboards: [dashboard], selected: dashboard, onRename });

    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    const input = screen.getByRole("textbox", { name: "Dashboard title" });
    fireEvent.change(input, { target: { value: "Half-edited" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(
      screen.queryByRole("textbox", { name: "Dashboard title" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Sales dashboard/ })).toBeInTheDocument();
    expect(onRename).not.toHaveBeenCalled();
  });

  it("closes the form without an API call when the title did not change", () => {
    const dashboard = makeDashboard();
    const onRename = vi.fn(async () => null);
    renderGrid({ dashboards: [dashboard], selected: dashboard, onRename });

    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(onRename).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("textbox", { name: "Dashboard title" }),
    ).not.toBeInTheDocument();
  });
});

describe("DashboardGrid — delete", () => {
  it("does not delete when the confirm dialog is cancelled", () => {
    vi.spyOn(window, "confirm").mockReturnValue(false);
    const dashboard = makeDashboard();
    const onDelete = vi.fn(async () => null);
    renderGrid({ dashboards: [dashboard], selected: dashboard, onDelete });

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    expect(window.confirm).toHaveBeenCalledWith(
      'Delete dashboard "Sales dashboard"? This removes all its widgets.',
    );
    expect(onDelete).not.toHaveBeenCalled();
  });

  it("deletes after the confirm dialog is accepted", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const dashboard = makeDashboard();
    const onDelete = vi.fn(async () => null);
    renderGrid({ dashboards: [dashboard], selected: dashboard, onDelete });

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() => {
      expect(onDelete).toHaveBeenCalledWith("dash-1");
    });
  });

  it("surfaces the delete error message", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const dashboard = makeDashboard();
    const onDelete = vi.fn(async () => "Dashboard not found");
    renderGrid({ dashboards: [dashboard], selected: dashboard, onDelete });

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Dashboard not found");
    });
  });
});