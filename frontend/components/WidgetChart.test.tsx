/**
 * WidgetChart (spec 02 §Widget contract): the frozen rendering defaults
 * (chart x/y key resolution, KPI value + unit suffix, table columns),
 * per-widget error cards for semantic mismatches (role=alert,
 * "Invalid widget: <reason>", never a crash), and grid resilience (one
 * invalid widget leaves its siblings rendering).
 *
 * recharts is stubbed inline: jsdom has no ResizeObserver, so the real
 * ResponsiveContainer cannot measure there, and chart internals are not
 * what these tests assert — each stub renders data-testid plus the props
 * under test (dataKey, name, series type, row count).
 */

import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import WidgetChart, { findWidgetError } from "@/components/WidgetChart";
import type { Widget } from "@/lib/widgets";

// recharts is stubbed inline: jsdom has no ResizeObserver, so the real
// ResponsiveContainer cannot measure there, and chart internals are not what
// these tests assert. Each stub renders a data-testid plus the props under
// test (dataKey, name, nameKey, series type, row count).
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

/** Frozen two-row dataset: first key is text, second is numeric. */
const SALES_ROWS = [
  { label: "Jan", value: 120 },
  { label: "Feb", value: 200 },
];

function makeWidget(overrides: Partial<Widget> = {}): Widget {
  return {
    id: "widget-1",
    type: "bar",
    title: "Sales per month",
    data: SALES_ROWS,
    config: null,
    ...overrides,
  };
}

afterEach(cleanup);

describe("findWidgetError (frozen rendering defaults)", () => {
  it("returns null for a valid chart widget", () => {
    expect(findWidgetError(makeWidget())).toBeNull();
  });

  it("reports a configured x key that is absent from the data", () => {
    expect(
      findWidgetError(makeWidget({ config: { xKey: "month" } })),
    ).toBe('x key "month" is not present in the data.');
  });

  it("reports a configured y key that is absent from the data", () => {
    expect(
      findWidgetError(makeWidget({ config: { yKey: "amount" } })),
    ).toBe('y key "amount" is not present in the data.');
  });

  it("reports rows without keys", () => {
    expect(findWidgetError(makeWidget({ data: [{}] }))).toBe(
      "the data rows have no keys.",
    );
  });

  it("accepts a kpi on the default value key", () => {
    expect(findWidgetError(makeWidget({ type: "kpi" }))).toBeNull();
  });

  it("reports a kpi whose value key is missing from the data", () => {
    expect(
      findWidgetError(makeWidget({ type: "kpi", data: [{ label: "Jan" }] })),
    ).toBe('no "value" value in the data.');
    expect(
      findWidgetError(
        makeWidget({ type: "kpi", config: { valueKey: "amount" } }),
      ),
    ).toBe('no "amount" value in the data.');
  });

  it("accepts a kpi on a configured value key present in the data", () => {
    expect(
      findWidgetError(
        makeWidget({ type: "kpi", data: [{ amount: 42 }], config: { valueKey: "amount" } }),
      ),
    ).toBeNull();
  });

  it("accepts a table on the default columns", () => {
    expect(findWidgetError(makeWidget({ type: "table" }))).toBeNull();
  });

  it("reports table columns missing from the data (singular and plural)", () => {
    expect(
      findWidgetError(makeWidget({ type: "table", config: { columns: ["nope"] } })),
    ).toBe('column "nope" is not present in the data.');
    expect(
      findWidgetError(
        makeWidget({ type: "table", config: { columns: ["a", "b"] } }),
      ),
    ).toBe('columns "a", "b" are not present in the data.');
  });

  it("reports a table without columns", () => {
    expect(
      findWidgetError(makeWidget({ type: "table", config: { columns: [] } })),
    ).toBe("the data has no columns.");
  });

  it("accepts a pie once any row carries a numeric value", () => {
    expect(findWidgetError(makeWidget({ type: "pie" }))).toBeNull();
  });

  it("reports a pie without numeric values", () => {
    // No numeric key: the y key falls back to the first key ("label").
    expect(
      findWidgetError(
        makeWidget({ type: "pie", data: [{ label: "Jan", value: "lots" }] }),
      ),
    ).toBe('no numeric values for "label".');
  });

  it.each(["bar", "line", "area"] as const)(
    "accepts a %s chart once any row carries a numeric value",
    (type) => {
      expect(findWidgetError(makeWidget({ type }))).toBeNull();
    },
  );

  it.each(["bar", "line", "area"] as const)(
    "reports a %s chart without numeric values on the y key",
    (type) => {
      // Shared magnitudes check (spec 02): no numeric value on the resolved
      // y key means nothing to plot — the error card, never a blank chart.
      expect(
        findWidgetError(
          makeWidget({ type, data: [{ label: "Jan", value: "lots" }] }),
        ),
      ).toBe('no numeric values for "label".');
      // The explicit yKey is honoured: it points at a text key here.
      expect(
        findWidgetError(
          makeWidget({
            type,
            data: [{ label: "Jan", value: 1 }],
            config: { yKey: "label" },
          }),
        ),
      ).toBe('no numeric values for "label".');
    },
  );
});

describe("WidgetChart — card chrome", () => {
  it("renders the title as the heading and the accessible card name", () => {
    render(<WidgetChart widget={makeWidget()} />);

    const card = screen.getByRole("region", { name: "Sales per month" });
    expect(card).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 3, name: "Sales per month" }),
    ).toBeInTheDocument();
  });
});

describe("WidgetChart — charts (bar / line / area / pie)", () => {
  it("renders a bar chart with the default axis keys (first key x, first numeric key y)", () => {
    render(<WidgetChart widget={makeWidget()} />);

    expect(screen.getByTestId("BarChart")).toHaveAttribute("data-rows", "2");
    expect(screen.getByTestId("XAxis")).toHaveAttribute("data-datakey", "label");
    expect(screen.getByTestId("Bar")).toHaveAttribute("data-datakey", "value");
    expect(screen.getByTestId("Bar")).toHaveAttribute("data-series-name", "value");
  });

  it("honours configured xKey / yKey overrides", () => {
    render(
      <WidgetChart
        widget={makeWidget({
          data: [{ month: "Jan", amount: 120 }],
          config: { xKey: "month", yKey: "amount" },
        })}
      />,
    );

    expect(screen.getByTestId("XAxis")).toHaveAttribute("data-datakey", "month");
    expect(screen.getByTestId("Bar")).toHaveAttribute("data-datakey", "amount");
  });

  it("renders line and area charts as their own chart types", () => {
    const { unmount } = render(<WidgetChart widget={makeWidget({ type: "line" })} />);
    expect(screen.getByTestId("LineChart")).toBeInTheDocument();
    expect(screen.getByTestId("Line")).toHaveAttribute("data-datakey", "value");
    expect(screen.getByTestId("Line")).toHaveAttribute("data-type", "monotone");
    unmount();

    render(<WidgetChart widget={makeWidget({ type: "area" })} />);
    expect(screen.getByTestId("AreaChart")).toBeInTheDocument();
    expect(screen.getByTestId("Area")).toHaveAttribute("data-datakey", "value");
  });

  it("renders a pie chart labelled by x and valued by y", () => {
    render(<WidgetChart widget={makeWidget({ type: "pie" })} />);

    expect(screen.getByTestId("PieChart")).toBeInTheDocument();
    expect(screen.getByTestId("Pie")).toHaveAttribute("data-datakey", "value");
    expect(screen.getByTestId("Pie")).toHaveAttribute("data-namekey", "label");
    expect(screen.getByTestId("Pie")).toHaveAttribute("data-rows", "2");
  });
});

describe("WidgetChart — kpi", () => {
  it("shows the first-row value and its key as caption", () => {
    render(<WidgetChart widget={makeWidget({ type: "kpi" })} />);

    expect(screen.getByText("120")).toBeInTheDocument();
    expect(screen.getByText("value")).toBeInTheDocument();
  });

  it("appends the configured unit suffix", () => {
    render(<WidgetChart widget={makeWidget({ type: "kpi", config: { unit: "€" } })} />);

    expect(screen.getByText("€")).toBeInTheDocument();
  });

  it("formats numbers, booleans and nulls", () => {
    const { unmount } = render(
      <WidgetChart widget={makeWidget({ type: "kpi", data: [{ value: 1234.5 }] })} />,
    );
    expect(screen.getByText("1,234.5")).toBeInTheDocument();
    unmount();

    render(<WidgetChart widget={makeWidget({ type: "kpi", data: [{ value: true }] })} />);
    expect(screen.getByText("true")).toBeInTheDocument();
    unmount();

    render(<WidgetChart widget={makeWidget({ type: "kpi", data: [{ value: null }] })} />);
    expect(screen.getByText("—")).toBeInTheDocument();
  });
});

describe("WidgetChart — table", () => {
  it("renders one column per data key by default", () => {
    render(<WidgetChart widget={makeWidget({ type: "table" })} />);

    expect(screen.getByRole("columnheader", { name: "label" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "value" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "Jan" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "120" })).toBeInTheDocument();
  });

  it("honours configured columns (order and subset)", () => {
    render(
      <WidgetChart
        widget={makeWidget({ type: "table", config: { columns: ["value", "label"] } })}
      />,
    );

    const headers = screen.getAllByRole("columnheader");
    expect(headers.map((header) => header.textContent)).toEqual(["value", "label"]);
  });

  it("formats null cells as an em dash", () => {
    render(
      <WidgetChart
        widget={makeWidget({ type: "table", data: [{ label: "Jan", value: null }] })}
      />,
    );

    expect(screen.getByRole("cell", { name: "—" })).toBeInTheDocument();
  });
});

describe("WidgetChart — semantic mismatch error cards", () => {
  it("renders an alert card instead of crashing on a bad x key", () => {
    render(<WidgetChart widget={makeWidget({ config: { xKey: "month" } })} />);

    expect(screen.getByRole("alert")).toHaveTextContent(
      'Invalid widget: x key "month" is not present in the data.',
    );
    expect(screen.queryByTestId("BarChart")).not.toBeInTheDocument();
  });

  it("renders an alert card for a kpi without its value key", () => {
    render(<WidgetChart widget={makeWidget({ type: "kpi", data: [{ label: "Jan" }] })} />);

    expect(screen.getByRole("alert")).toHaveTextContent(
      'Invalid widget: no "value" value in the data.',
    );
  });

  it("renders an error card for a pie without numeric values", () => {
    // The shared resolveChartKeys helper is the single source of truth: the
    // frozen magnitudes check applies at render time too, so this widget
    // shows the alert card instead of an empty chart (spec 02).
    const widget = makeWidget({
      type: "pie",
      data: [{ label: "Jan", value: "lots" }],
    });
    render(<WidgetChart widget={widget} />);

    expect(screen.getByRole("alert")).toHaveTextContent(
      'Invalid widget: no numeric values for "label".',
    );
    expect(screen.queryByTestId("PieChart")).not.toBeInTheDocument();
  });

  it.each(["bar", "line", "area"] as const)(
    "renders an error card for a %s chart without numeric values",
    (type) => {
      // Same frozen check as the pie: the alert card replaces the chart
      // (spec 02 §Widget contract — never a crash, never a blank chart).
      const chartStubs: Record<"bar" | "line" | "area", string> = {
        bar: "BarChart",
        line: "LineChart",
        area: "AreaChart",
      };
      render(
        <WidgetChart
          widget={makeWidget({ type, data: [{ label: "Jan", value: "lots" }] })}
        />,
      );

      expect(screen.getByRole("alert")).toHaveTextContent(
        'Invalid widget: no numeric values for "label".',
      );
      expect(screen.queryByTestId(chartStubs[type])).not.toBeInTheDocument();
    },
  );

  it.each(["bar", "line", "area", "pie"] as const)(
    "keeps findWidgetError and the render path in agreement for a magnitude-less %s chart",
    (type) => {
      // Guards the single-source-of-truth property: the alert-card reason
      // rendered by WidgetChart is exactly findWidgetError's reason.
      const widget = makeWidget({
        type,
        data: [{ label: "Jan", value: "lots" }],
      });
      render(<WidgetChart widget={widget} />);

      const reason = findWidgetError(widget);
      expect(reason).toBe('no numeric values for "label".');
      expect(screen.getByRole("alert").textContent).toContain(
        `Invalid widget: ${reason}`,
      );
    },
  );

  it("keeps rendering sibling widgets when one widget is invalid", () => {
    // Spec 02: one broken widget must never break the dashboard grid.
    render(
      <>
        <WidgetChart widget={makeWidget({ id: "w-good", title: "Good widget" })} />
        <WidgetChart widget={makeWidget({ id: "w-bad", title: "Bad widget", config: { xKey: "month" } })} />
      </>,
    );

    expect(screen.getByRole("region", { name: "Good widget" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Bad widget" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    // The valid sibling still renders its chart.
    expect(screen.getByTestId("BarChart")).toBeInTheDocument();
  });
});