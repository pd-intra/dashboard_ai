/**
 * M4 dashboard endpoints (lib/api.ts) against the frozen wire contract
 * (docs/specs/02-chat-dashboards.md §API, docs/specs/03-architecture.md):
 * GET /api/dashboards (optionally scoped with ?conversation_id=<id>) ->
 * {"dashboards": [...]}, POST /api/dashboards (201), PUT
 * /api/dashboards/{id} (partial body), DELETE /api/dashboards/{id} (204, no
 * body). global fetch is stubbed: no real network is ever touched.
 *
 * Colocated helpers: fixtures.ts only covers documents (not editable here),
 * so the dashboard fixtures are defined locally (same convention as
 * api.conversations.test.ts).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  API_BASE,
  ApiError,
  createDashboard,
  deleteDashboard,
  listDashboards,
  updateDashboard,
} from "@/lib/api";
import type { Dashboard } from "@/lib/widgets";
import type { WidgetInput } from "@/lib/widgets";

/** Frozen dashboard row shape (spec 02 §Widget contract). */
const CREATED_AT = "2026-01-15T12:30:00.000Z";
const UPDATED_AT = "2026-01-16T09:00:00.000Z";

function makeWidgetInput(overrides: Partial<WidgetInput> = {}): WidgetInput {
  return {
    type: "bar",
    title: "Sales per month",
    data: [
      { label: "Jan", value: 120 },
      { label: "Feb", value: 200 },
    ],
    config: null,
    ...overrides,
  };
}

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
    updated_at: UPDATED_AT,
    ...overrides,
  };
}

/** Builds a Response-like object without relying on the global Response. */
function stubResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (body instanceof Error) {
        throw body;
      }
      return body;
    },
  } as unknown as Response;
}

describe("M4 dashboard endpoints", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("listDashboards", () => {
    it("returns the dashboards array from GET /api/dashboards", async () => {
      const dashboards = [
        makeDashboard(),
        makeDashboard({ id: "dash-2", title: "Ops dashboard" }),
      ];
      fetchMock.mockResolvedValueOnce(stubResponse(200, { dashboards }));

      await expect(listDashboards()).resolves.toEqual(dashboards);
      expect(fetchMock).toHaveBeenCalledWith(
        `${API_BASE}/api/dashboards`,
        expect.objectContaining({ cache: "no-store" }),
      );
    });

    it("returns an empty list when no dashboard exists yet", async () => {
      fetchMock.mockResolvedValueOnce(stubResponse(200, { dashboards: [] }));

      await expect(listDashboards()).resolves.toEqual([]);
    });

    it("scopes the list to a conversation via the query string", async () => {
      fetchMock.mockResolvedValueOnce(stubResponse(200, { dashboards: [] }));

      await listDashboards("conv-1");
      const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${API_BASE}/api/dashboards?conversation_id=conv-1`);
    });

    it("URL-encodes the conversation id", async () => {
      fetchMock.mockResolvedValueOnce(stubResponse(200, { dashboards: [] }));

      await listDashboards("conv 1&2");
      const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(
        `${API_BASE}/api/dashboards?conversation_id=conv%201%262`,
      );
    });

    it("throws an ApiError naming the endpoint on a malformed envelope", async () => {
      fetchMock.mockResolvedValueOnce(stubResponse(200, { dashboards: "nope" }));

      await expect(listDashboards()).rejects.toThrow(
        "Unexpected API response for /api/dashboards",
      );
    });

    it("throws an ApiError when a dashboard row is invalid", async () => {
      // Widgets missing their id: the persisted shape requires ids.
      fetchMock.mockResolvedValueOnce(
        stubResponse(200, {
          dashboards: [
            {
              id: "dash-1",
              title: "Sales dashboard",
              conversation_id: "conv-1",
              widgets: [{ type: "kpi", title: "No id", data: [{ value: 1 }] }],
              created_at: CREATED_AT,
              updated_at: UPDATED_AT,
            },
          ],
        }),
      );

      await expect(listDashboards()).rejects.toThrow(
        "Unexpected API response for /api/dashboards",
      );
    });
  });

  describe("createDashboard", () => {
    it("POSTs the frozen body shape and returns the created dashboard", async () => {
      const created = makeDashboard();
      fetchMock.mockResolvedValueOnce(stubResponse(201, created));
      const widgets = [makeWidgetInput()];

      await expect(createDashboard("Sales dashboard", widgets)).resolves.toEqual(
        created,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${API_BASE}/api/dashboards`);
      expect(init.method).toBe("POST");
      expect(init.headers).toEqual({ "Content-Type": "application/json" });
      expect(JSON.parse(init.body as string)).toEqual({
        title: "Sales dashboard",
        widgets,
      });
    });

    it("maps a FastAPI 422 validation detail to the ApiError message", async () => {
      fetchMock.mockResolvedValueOnce(
        stubResponse(422, {
          detail: [
            {
              loc: ["body", "widgets", 0],
              msg: "Value error, widget[0]: type must be one of the frozen kinds",
              type: "value_error",
            },
          ],
        }),
      );

      const error = await createDashboard("Bad", [makeWidgetInput()]).catch(
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(422);
      expect((error as ApiError).message).toBe(
        "Value error, widget[0]: type must be one of the frozen kinds",
      );
    });

    it("throws an ApiError on an unexpected response shape", async () => {
      fetchMock.mockResolvedValueOnce(stubResponse(201, { not: "a dashboard" }));

      await expect(
        createDashboard("Sales dashboard", [makeWidgetInput()]),
      ).rejects.toThrow(ApiError);
    });
  });

  describe("updateDashboard", () => {
    it("PUTs a partial title change to /api/dashboards/{id}", async () => {
      const renamed = makeDashboard({ title: "Revenue dashboard" });
      fetchMock.mockResolvedValueOnce(stubResponse(200, renamed));

      await expect(
        updateDashboard("dash-1", { title: "Revenue dashboard" }),
      ).resolves.toEqual(renamed);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${API_BASE}/api/dashboards/dash-1`);
      expect(init.method).toBe("PUT");
      expect(JSON.parse(init.body as string)).toEqual({
        title: "Revenue dashboard",
      });
    });

    it("PUTs a whole widget replacement and URL-encodes the id", async () => {
      fetchMock.mockResolvedValueOnce(stubResponse(200, makeDashboard()));
      const widgets = [makeWidgetInput(), makeWidgetInput({ type: "kpi" })];

      await updateDashboard("dash 1", { widgets });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${API_BASE}/api/dashboards/dash%201`);
      expect(JSON.parse(init.body as string)).toEqual({ widgets });
    });

    it("maps a 404 detail to the ApiError message", async () => {
      fetchMock.mockResolvedValueOnce(
        stubResponse(404, { detail: "Dashboard not found" }),
      );

      const error = await updateDashboard("missing", { title: "X" }).catch(
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(404);
      expect((error as ApiError).message).toBe("Dashboard not found");
    });
  });

  describe("deleteDashboard", () => {
    it("DELETEs /api/dashboards/{id} and resolves on 204", async () => {
      fetchMock.mockResolvedValueOnce(stubResponse(204));

      await expect(deleteDashboard("dash-1")).resolves.toBeUndefined();
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${API_BASE}/api/dashboards/dash-1`);
      expect(init.method).toBe("DELETE");
      expect(init.cache).toBe("no-store");
    });

    it("maps a 404 detail to the ApiError message", async () => {
      fetchMock.mockResolvedValueOnce(
        stubResponse(404, { detail: "Dashboard not found" }),
      );

      const error = await deleteDashboard("missing").catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(404);
      expect((error as ApiError).message).toBe("Dashboard not found");
    });

    it("falls back to a generic message when the error body is not JSON", async () => {
      fetchMock.mockResolvedValueOnce(stubResponse(500, new Error("not json")));

      const error = await deleteDashboard("dash-1").catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(500);
      expect((error as ApiError).message).toBe(
        "Delete failed with status 500",
      );
    });
  });
});