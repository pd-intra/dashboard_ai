/**
 * Zod schemas for the M4 widget/dashboard contracts (lib/widgets.ts,
 * spec 02 §Widget contract): the frozen widget type whitelist, the flat
 * row dataset bounds (1..500 rows, string keys, scalar values only),
 * the loose config object, and the dashboard / list-response envelopes.
 * Tests assert the contract, not backend internals.
 */

import { describe, expect, it } from "vitest";

import {
  dashboardListResponseSchema,
  dashboardSchema,
  widgetConfigSchema,
  widgetDataRowSchema,
  widgetInputSchema,
  widgetSchema,
  widgetTypeSchema,
} from "@/lib/widgets";

/** A valid flat row of the frozen contract. */
const ROW = { label: "Jan", value: 120 };

function widgetInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "bar",
    title: "Sales per month",
    data: [ROW],
    config: null,
    ...overrides,
  };
}

function widget(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: "widget-1", ...widgetInput(overrides) };
}

function dashboard(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "dash-1",
    title: "Sales dashboard",
    conversation_id: "conv-1",
    widgets: [widget()],
    created_at: "2026-01-15T12:30:00.000Z",
    updated_at: "2026-01-15T12:31:00.000Z",
    ...overrides,
  };
}

describe("widgetTypeSchema (spec 02 frozen whitelist)", () => {
  it.each(["bar", "line", "pie", "area", "kpi", "table"] as const)(
    "accepts the %s widget type",
    (type) => {
      expect(widgetTypeSchema.safeParse(type).success).toBe(true);
      expect(widgetSchema.safeParse(widget({ type })).success).toBe(true);
    },
  );

  it.each(["donut", "scatter", "BAR", ""])(
    "rejects the non-contract widget type %s",
    (type) => {
      expect(widgetTypeSchema.safeParse(type).success).toBe(false);
      expect(widgetSchema.safeParse(widget({ type })).success).toBe(false);
    },
  );
});

describe("widgetDataRowSchema (flat rows, scalar values)", () => {
  it("accepts scalar values of every allowed kind", () => {
    const result = widgetDataRowSchema.safeParse({
      text: "Jan",
      count: 120,
      ratio: 0.5,
      flag: true,
      missing: null,
    });
    expect(result.success).toBe(true);
  });

  it("accepts an empty row object", () => {
    expect(widgetDataRowSchema.safeParse({}).success).toBe(true);
  });

  it("rejects nested object values", () => {
    expect(widgetDataRowSchema.safeParse({ nested: { a: 1 } }).success).toBe(
      false,
    );
  });

  it("rejects array values", () => {
    expect(widgetDataRowSchema.safeParse({ list: [1, 2] }).success).toBe(false);
  });

  it("rejects rows that are not plain objects (string-key records only)", () => {
    // JSON keys are always strings, so the z.record(string, ...) constraint
    // is violated only by non-plain-object rows: they must be rejected.
    expect(widgetDataRowSchema.safeParse([1, 2]).success).toBe(false);
    expect(widgetDataRowSchema.safeParse(new Map()).success).toBe(false);
    expect(widgetDataRowSchema.safeParse(42).success).toBe(false);
    expect(widgetDataRowSchema.safeParse(null).success).toBe(false);
  });
});

describe("widgetInputSchema (POST/PUT bodies: no id)", () => {
  it("accepts a full widget input", () => {
    expect(
      widgetInputSchema.safeParse({
        type: "bar",
        title: "Sales per month",
        data: [ROW],
        config: { xKey: "label", yKey: "value" },
      }).success,
    ).toBe(true);
  });

  it("accepts a missing or null config (all hints optional)", () => {
    expect(widgetInputSchema.safeParse({ type: "kpi", title: "T", data: [ROW] }).success).toBe(true);
    expect(widgetInputSchema.safeParse(widgetInput({ config: null })).success).toBe(true);
    expect(widgetInputSchema.safeParse(widgetInput({ config: {} })).success).toBe(true);
  });

  it("rejects a widget input without data", () => {
    const input = widgetInput();
    delete input.data;
    expect(widgetInputSchema.safeParse(input).success).toBe(false);
  });

  it("rejects a widget input without title", () => {
    const input = widgetInput();
    delete input.title;
    expect(widgetInputSchema.safeParse(input).success).toBe(false);
  });

  it("strips a stray id instead of accepting it (server-assigned)", () => {
    const result = widgetInputSchema.safeParse({ id: "widget-1", ...widgetInput() });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty("id");
    }
  });

  it("rejects empty data (1..500 rows)", () => {
    expect(widgetInputSchema.safeParse(widgetInput({ data: [] })).success).toBe(
      false,
    );
  });

  it("accepts exactly 500 rows", () => {
    const data = Array.from({ length: 500 }, (_, i) => ({ i }));
    expect(widgetInputSchema.safeParse(widgetInput({ data })).success).toBe(
      true,
    );
  });

  it("rejects more than 500 rows", () => {
    const data = Array.from({ length: 501 }, (_, i) => ({ i }));
    expect(widgetInputSchema.safeParse(widgetInput({ data })).success).toBe(
      false,
    );
  });

  it("rejects rows with nested values", () => {
    expect(
      widgetInputSchema.safeParse(widgetInput({ data: [{ a: { b: 1 } }] }))
        .success,
    ).toBe(false);
  });
});

describe("widgetConfigSchema (loose object, typed known keys)", () => {
  it("accepts every known hint key", () => {
    expect(
      widgetConfigSchema.safeParse({
        xKey: "label",
        yKey: "value",
        color: "#2563eb",
        unit: "€",
        columns: ["label", "value"],
        valueKey: "value",
      }).success,
    ).toBe(true);
  });

  it("rejects a non-string xKey / yKey / color / unit / valueKey", () => {
    expect(widgetConfigSchema.safeParse({ xKey: 42 }).success).toBe(false);
    expect(widgetConfigSchema.safeParse({ yKey: 42 }).success).toBe(false);
    expect(widgetConfigSchema.safeParse({ color: 42 }).success).toBe(false);
    expect(widgetConfigSchema.safeParse({ unit: 42 }).success).toBe(false);
    expect(widgetConfigSchema.safeParse({ valueKey: 42 }).success).toBe(false);
  });

  it("rejects a columns that is not an array of strings", () => {
    expect(widgetConfigSchema.safeParse({ columns: "x" }).success).toBe(false);
    expect(widgetConfigSchema.safeParse({ columns: [1, 2] }).success).toBe(
      false,
    );
  });

  it("passes unknown config keys through untouched", () => {
    const result = widgetConfigSchema.safeParse({
      xKey: "label",
      palette: ["#fff", "#000"],
      note: "from the agent",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({
        xKey: "label",
        palette: ["#fff", "#000"],
        note: "from the agent",
      });
    }
  });

  it("rejects a non-object config", () => {
    expect(widgetConfigSchema.safeParse("x").success).toBe(false);
    expect(widgetConfigSchema.safeParse(42).success).toBe(false);
  });
});

describe("widgetSchema (persisted widgets)", () => {
  it("accepts a persisted widget with its id", () => {
    expect(widgetSchema.safeParse(widget()).success).toBe(true);
  });

  it("rejects a widget without an id", () => {
    expect(widgetSchema.safeParse(widgetInput()).success).toBe(false);
  });

  it("rejects a non-string id", () => {
    expect(widgetSchema.safeParse(widget({ id: 7 })).success).toBe(false);
  });
});

describe("dashboardSchema (ordered widget list)", () => {
  it("accepts a full dashboard", () => {
    expect(dashboardSchema.safeParse(dashboard()).success).toBe(true);
  });

  it("accepts a dashboard without widgets (empty list)", () => {
    expect(
      dashboardSchema.safeParse(dashboard({ widgets: [] })).success,
    ).toBe(true);
  });

  it.each(["id", "title", "conversation_id", "widgets", "created_at", "updated_at"])(
    "rejects a dashboard missing %s",
    (field) => {
      const payload = dashboard();
      delete payload[field];
      expect(dashboardSchema.safeParse(payload).success).toBe(false);
    },
  );

  it("accepts a legacy dashboard without a conversation (null)", () => {
    // Legacy rows predate conversation ownership: they still parse (the
    // wire contract emits the key with null), a scoped fetch never returns
    // them and the panel ignores them.
    expect(
      dashboardSchema.safeParse(dashboard({ conversation_id: null })).success,
    ).toBe(true);
  });

  it("rejects a dashboard whose widgets are not widgets (id missing)", () => {
    expect(
      dashboardSchema.safeParse(
        dashboard({ widgets: [widgetInput()] }), // No id: input, not persisted.
      ).success,
    ).toBe(false);
  });

  it("rejects a dashboard with non-string timestamps", () => {
    expect(
      dashboardSchema.safeParse(dashboard({ created_at: 1736942200 })).success,
    ).toBe(false);
  });
});

describe("dashboardListResponseSchema (GET /api/dashboards)", () => {
  it("accepts the {dashboards: [...]} envelope", () => {
    expect(
      dashboardListResponseSchema.safeParse({ dashboards: [dashboard()] })
        .success,
    ).toBe(true);
  });

  it("accepts an empty list", () => {
    expect(dashboardListResponseSchema.safeParse({ dashboards: [] }).success).toBe(
      true,
    );
  });

  it("rejects the documents/conversations envelope (wrong convention)", () => {
    expect(
      dashboardListResponseSchema.safeParse({ documents: [] }).success,
    ).toBe(false);
    expect(
      dashboardListResponseSchema.safeParse({ conversations: [] }).success,
    ).toBe(false);
  });

  it("rejects a non-array dashboards field", () => {
    expect(
      dashboardListResponseSchema.safeParse({ dashboards: "nope" }).success,
    ).toBe(false);
  });
});