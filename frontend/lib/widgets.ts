/**
 * Zod schemas and inferred types for the M4 widget/dashboard contracts
 * (docs/specs/02-chat-dashboards.md §Widget contract,
 * docs/specs/03-architecture.md §API).
 *
 * The agent never renders HTML/JS: it emits JSON widget specs validated by
 * the backend (Pydantic) and, here, by zod before the UI renders them. A
 * dashboard is an ordered widget list; every payload crossing the wire
 * (GET /api/dashboards, the SSE `dashboard` event) is validated against
 * these schemas (`lib/api.ts`, `lib/sse.ts`) before it reaches the UI.
 */

import { z } from "zod";

/** Widget kinds the frontend can render (frozen whitelist, spec 02). */
export const widgetTypeSchema = z.enum([
  "bar",
  "line",
  "pie",
  "area",
  "kpi",
  "table",
]);

export type WidgetType = z.infer<typeof widgetTypeSchema>;

/**
 * A widget data value: JSON scalars only (the backend rejects nested
 * objects/arrays and non-finite numbers; JSON.parse never yields them).
 */
export const widgetDataValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);

/** One flat row of a widget dataset: string keys, scalar values. */
export const widgetDataRowSchema = z.record(z.string(), widgetDataValueSchema);

export type WidgetDataRow = z.infer<typeof widgetDataRowSchema>;

/**
 * Widget rendering hints (spec 02 §Widget contract). The known keys are
 * typed; unknown keys pass through (the backend stores any scalar or
 * string-array config entry).
 */
export const widgetConfigSchema = z.looseObject({
  /** Data key used as the x-axis category / pie slice label. */
  xKey: z.string().optional(),
  /** Data key used as the plotted value / pie slice value. */
  yKey: z.string().optional(),
  /** Series color (single-series charts: bar, line, area). */
  color: z.string().optional(),
  /** Unit suffix appended to displayed values (e.g. "€", "%"). */
  unit: z.string().optional(),
  /** Table columns in display order (table widgets only). */
  columns: z.array(z.string()).optional(),
  /** Data key of the KPI value in the first row (kpi widgets only). */
  valueKey: z.string().optional(),
});

export type WidgetConfig = z.infer<typeof widgetConfigSchema>;

/**
 * Widget datasets: 1..500 flat rows (mirrors the backend bounds
 * WIDGET_DATA_MIN_ITEMS / WIDGET_DATA_MAX_ITEMS).
 */
const widgetDataSchema = z.array(widgetDataRowSchema).min(1).max(500);

/**
 * Widget input spec (POST/PUT bodies): no id — the server assigns the id
 * and the position (input order).
 */
export const widgetInputSchema = z.object({
  type: widgetTypeSchema,
  title: z.string(),
  data: widgetDataSchema,
  config: widgetConfigSchema.nullish(),
});

export type WidgetInput = z.infer<typeof widgetInputSchema>;

/** A persisted widget (dashboard views and SSE `dashboard` events). */
export const widgetSchema = widgetInputSchema.extend({
  id: z.string(),
});

export type Widget = z.infer<typeof widgetSchema>;

/** A dashboard: an ordered widget list (spec 02 §Widget contract). */
export const dashboardSchema = z.object({
  id: z.string(),
  title: z.string(),
  /**
   * Owning conversation (frozen contract). Nullable: legacy rows predate
   * conversation ownership and carry `null` — a scoped fetch never returns
   * them, and the panel treats a mismatched id as "not mine".
   */
  conversation_id: z.string().nullable(),
  /** Widgets in display order (the server orders them by position). */
  widgets: z.array(widgetSchema),
  created_at: z.string(),
  updated_at: z.string(),
});

export type Dashboard = z.infer<typeof dashboardSchema>;

/** Response envelope of GET /api/dashboards (newest activity first). */
export const dashboardListResponseSchema = z.object({
  dashboards: z.array(dashboardSchema),
});