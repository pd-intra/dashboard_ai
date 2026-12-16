"use client";

/**
 * WidgetChart — renders one widget of the frozen M4 contract
 * (docs/specs/02-chat-dashboards.md §Widget contract) with Recharts.
 *
 * Rendering defaults (frozen):
 * - charts (bar/line/area/pie): x = config.xKey ?? first key of data[0],
 *   y = config.yKey ?? first numeric-looking key ?? first key;
 * - kpi: card showing data[0][config.valueKey ?? "value"] + unit suffix;
 * - table: config.columns ?? Object.keys(data[0]).
 *
 * A semantic mismatch (key missing from the data, no columns, a value chart
 * without numeric values) renders a visible per-widget error card — never a
 * crash.
 * Widget data is plain text/numbers only: everything goes through React
 * text nodes (no dangerouslySetInnerHTML anywhere).
 */

import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  LabelList,
} from "recharts";

import type { Widget, WidgetDataRow } from "@/lib/widgets";

/** Default series color for single-series charts (bar/line/area). */
const DEFAULT_SERIES_COLOR = "#2563eb";

/** Built-in palette for pie slices (one color per data row, cycling). */
const PIE_PALETTE = [
  "#2563eb",
  "#16a34a",
  "#d97706",
  "#dc2626",
  "#7c3aed",
  "#0891b2",
  "#db2777",
  "#65a30d",
];

/** Fixed chart height (ResponsiveContainer fills the widget width). */
const CHART_HEIGHT = 260;

/** Formats a scalar widget value for display (null → em dash). */
function formatScalar(value: string | number | boolean | null): string {
  if (value === null) {
    return "—";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return new Intl.NumberFormat("en", { maximumFractionDigits: 10 }).format(
      value,
    );
  }
  return value;
}

/** Appends the configured unit suffix to a formatted display value. */
function withUnit(text: string, unit: string | undefined): string {
  return unit !== undefined && unit !== "" ? `${text} ${unit}` : text;
}

/** The first data row (the schema guarantees at least one row). */
function firstRow(widget: Widget): WidgetDataRow {
  return widget.data[0];
}

interface AxisKeys {
  xKey: string;
  yKey: string;
}

/**
 * Resolves the axis keys of a chart widget against the frozen defaults:
 * x = config.xKey ?? first key of data[0]; y = config.yKey ?? first
 * numeric-looking key of data[0] ?? first key. A configured key that is
 * absent from the data is a semantic mismatch (reason returned).
 */
function resolveAxisKeys(widget: Widget): AxisKeys | { reason: string } {
  const row = firstRow(widget);
  const keys = Object.keys(row);
  if (keys.length === 0) {
    return { reason: "the data rows have no keys." };
  }
  const config = widget.config ?? {};
  const xKey = config.xKey ?? keys[0];
  if (!keys.includes(xKey)) {
    return { reason: `x key "${xKey}" is not present in the data.` };
  }
  const yKey =
    config.yKey ?? keys.find((key) => typeof row[key] === "number") ?? keys[0];
  if (!keys.includes(yKey)) {
    return { reason: `y key "${yKey}" is not present in the data.` };
  }
  return { xKey, yKey };
}

interface KpiResolution {
  valueKey: string;
}

/** Resolves the KPI value key: config.valueKey ?? "value". */
function resolveKpiKey(widget: Widget): KpiResolution | { reason: string } {
  const valueKey = widget.config?.valueKey ?? "value";
  if (!(valueKey in firstRow(widget))) {
    return { reason: `no "${valueKey}" value in the data.` };
  }
  return { valueKey };
}

/**
 * Resolves a value chart (pie, bar, line, area): axis keys plus the frozen
 * "magnitudes" check — a value chart renders only when at least one row
 * carries a numeric value for the resolved y key (no slices, no series,
 * never a blank chart). Single source of truth shared by `findWidgetError`
 * and the chart components, so validation and rendering can never diverge.
 */
function resolveChartKeys(widget: Widget): AxisKeys | { reason: string } {
  const resolution = resolveAxisKeys(widget);
  if ("reason" in resolution) {
    return resolution;
  }
  // Value charts need magnitudes: without any numeric value on the y key
  // there is nothing to plot (spec 02 §Widget contract).
  const hasNumeric = widget.data.some(
    (row) => typeof row[resolution.yKey] === "number",
  );
  return hasNumeric
    ? resolution
    : { reason: `no numeric values for "${resolution.yKey}".` };
}

interface TableResolution {
  columns: string[];
}

/** Resolves the table columns: config.columns ?? keys of data[0]. */
function resolveTableColumns(widget: Widget): TableResolution | { reason: string } {
  const keys = Object.keys(firstRow(widget));
  const columns = widget.config?.columns ?? keys;
  if (columns.length === 0) {
    return { reason: "the data has no columns." };
  }
  const missing = columns.filter((column) => !keys.includes(column));
  if (missing.length > 0) {
    return {
      reason: `column${missing.length > 1 ? "s" : ""} ${missing
        .map((column) => `"${column}"`)
        .join(", ")} ${missing.length > 1 ? "are" : "is"} not present in the data.`,
    };
  }
  return { columns };
}

/**
 * Semantic validation of one widget against the frozen rendering defaults.
 * Returns the human-readable reason when the widget cannot be rendered,
 * null otherwise. Exported for tests (rendering stays crash-free regardless).
 */
export function findWidgetError(widget: Widget): string | null {
  switch (widget.type) {
    case "kpi": {
      const resolution = resolveKpiKey(widget);
      return "reason" in resolution ? resolution.reason : null;
    }
    case "table": {
      const resolution = resolveTableColumns(widget);
      return "reason" in resolution ? resolution.reason : null;
    }
    default: {
      // pie / bar / line / area: every value chart shares the magnitudes check.
      const resolution = resolveChartKeys(widget);
      return "reason" in resolution ? resolution.reason : null;
    }
  }
}

/** Per-widget error card (spec 02: "Invalid widget: <reason>", no crash). */
function WidgetErrorCard({ reason }: { reason: string }) {
  return (
    <div
      role="alert"
      className="rounded-md border border-red-300 bg-red-50 px-3 py-2"
    >
      <p className="text-xs font-medium text-red-700">
        Invalid widget: {reason}
      </p>
    </div>
  );
}

/** Tooltip formatter appending the configured unit to values. */
function makeTooltipFormatter(unit: string | undefined) {
  return (value: string | number | ReadonlyArray<string | number> | undefined) =>
    withUnit(formatScalar(Array.isArray(value) ? value[0] : (value ?? null)), unit);
}

function CartesianWidget({ widget }: { widget: Widget }) {
  const resolution = resolveChartKeys(widget);
  if ("reason" in resolution) {
    return <WidgetErrorCard reason={resolution.reason} />;
  }
  const { xKey, yKey } = resolution;
  const unit = widget.config?.unit;
  const color = widget.config?.color ?? DEFAULT_SERIES_COLOR;
  const formatter = makeTooltipFormatter(unit);

  const axes = (
    <>
      <CartesianGrid strokeDasharray="3 3" stroke="#e5e5e5" vertical={false} />
      <XAxis dataKey={xKey} tick={{ fontSize: 11 }} interval={0} />
      <YAxis tick={{ fontSize: 11 }} width={64} />
      <Tooltip formatter={formatter} />
    </>
  );

  const chartProps = {
    data: widget.data,
    margin: { top: 8, right: 8, left: 0, bottom: 4 },
  };

  let chart;
  if (widget.type === "bar") {
    chart = (
      <BarChart {...chartProps}>
        {axes}
        <Bar dataKey={yKey} name={yKey} fill={color} />
      </BarChart>
    );
  } else if (widget.type === "line") {
    chart = (
      <LineChart {...chartProps}>
        {axes}
        <Line
          type="monotone"
          dataKey={yKey}
          name={yKey}
          stroke={color}
          strokeWidth={2}
          dot={{ r: 3 }}
        />
      </LineChart>
    );
  } else {
    chart = (
      <AreaChart {...chartProps}>
        {axes}
        <Area
          type="monotone"
          dataKey={yKey}
          name={yKey}
          stroke={color}
          fill={color}
          fillOpacity={0.15}
        />
      </AreaChart>
    );
  }

  return <ResponsiveContainer width="100%" height={CHART_HEIGHT}>{chart}</ResponsiveContainer>;
}

function PieWidget({ widget }: { widget: Widget }) {
  const resolution = resolveChartKeys(widget);
  if ("reason" in resolution) {
    return <WidgetErrorCard reason={resolution.reason} />;
  }
  const { xKey, yKey } = resolution;
  const formatter = makeTooltipFormatter(widget.config?.unit);
  // Per-slice colors: a `fill` field on each data entry (recharts v3 reads
  // it; the deprecated <Cell> component is intentionally not used).
  const data = widget.data.map((row, index) => ({
    ...row,
    fill: PIE_PALETTE[index % PIE_PALETTE.length],
  }));

  return (
    <ResponsiveContainer width="100%" height={CHART_HEIGHT}>
      <PieChart>
        <Pie
          data={data}
          dataKey={yKey}
          nameKey={xKey}
          innerRadius={45}
          outerRadius={90}
          paddingAngle={1}
          strokeWidth={1}
        >
          <LabelList dataKey={xKey} position="center" fontSize={10} />
        </Pie>
        <Tooltip formatter={formatter} />
        <Legend wrapperStyle={{ fontSize: 12 }} />
      </PieChart>
    </ResponsiveContainer>
  );
}

function KpiWidget({ widget }: { widget: Widget }) {
  const resolution = resolveKpiKey(widget);
  if ("reason" in resolution) {
    return <WidgetErrorCard reason={resolution.reason} />;
  }
  const value = firstRow(widget)[resolution.valueKey];
  const unit = widget.config?.unit;

  return (
    <div className="flex flex-col gap-1 py-2">
      <span className="text-3xl font-bold tracking-tight text-neutral-900">
        {formatScalar(value)}
        {unit !== undefined && unit !== "" && (
          <span className="ml-1 text-lg font-semibold text-neutral-500">
            {unit}
          </span>
        )}
      </span>
      <span className="text-xs text-neutral-500">{resolution.valueKey}</span>
    </div>
  );
}

function TableWidget({ widget }: { widget: Widget }) {
  const resolution = resolveTableColumns(widget);
  if ("reason" in resolution) {
    return <WidgetErrorCard reason={resolution.reason} />;
  }
  const { columns } = resolution;

  return (
    <div className="max-h-72 overflow-auto rounded-md border border-neutral-200">
      <table className="w-full border-collapse text-left text-xs">
        <thead className="sticky top-0 bg-neutral-50">
          <tr>
            {columns.map((column) => (
              <th
                key={column}
                scope="col"
                className="whitespace-nowrap border-b border-neutral-200 px-3 py-2 font-semibold text-neutral-700"
              >
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {widget.data.map((row, rowIndex) => (
            <tr key={rowIndex} className="odd:bg-white even:bg-neutral-50">
              {columns.map((column) => (
                <td
                  key={column}
                  className="whitespace-nowrap border-b border-neutral-100 px-3 py-1.5 text-neutral-800"
                >
                  {formatScalar(row[column] ?? null)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface WidgetChartProps {
  widget: Widget;
}

/** One dashboard widget: titled card rendering chart / kpi / table. */
export default function WidgetChart({ widget }: WidgetChartProps) {
  return (
    <section
      aria-label={widget.title}
      className="rounded-lg border border-neutral-200 bg-white p-4"
    >
      <h3 className="mb-2 truncate text-sm font-semibold text-neutral-800" title={widget.title}>
        {widget.title}
      </h3>
      {widget.type === "kpi" ? (
        <KpiWidget widget={widget} />
      ) : widget.type === "table" ? (
        <TableWidget widget={widget} />
      ) : widget.type === "pie" ? (
        <PieWidget widget={widget} />
      ) : (
        <CartesianWidget widget={widget} />
      )}
    </section>
  );
}
