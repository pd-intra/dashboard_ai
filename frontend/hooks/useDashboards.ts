"use client";

/**
 * useDashboards — dashboard list state for the /chat page (spec 02 §M4).
 *
 * Loads GET /api/dashboards on mount (no polling: dashboards only change
 * through the chat agent or this page's actions). The SSE `dashboard`
 * events of the chat stream are merged via `applyDashboardEvent`: the
 * dashboard is added/replaced by id and becomes the selected one on
 * `created` / `updated`. The user can pick another dashboard from the
 * picker; the selection falls back to the newest activity (first row) when
 * the selected dashboard disappears (deleted, or never created yet).
 */

import { useCallback, useEffect, useRef, useState } from "react";

import {
  deleteDashboard as deleteDashboardApi,
  getErrorMessage,
  listDashboards,
  updateDashboard as updateDashboardApi,
} from "@/lib/api";
import type { DashboardEvent } from "@/lib/chatTypes";
import type { Dashboard } from "@/lib/widgets";

export interface UseDashboardsResult {
  dashboards: Dashboard[];
  /** True until the first list fetch settles. */
  loading: boolean;
  /** Error from the most recent failed list fetch (null = healthy). */
  error: string | null;
  /** Selected dashboard (null = none exists yet). */
  selected: Dashboard | null;
  /** Selects a dashboard by id (no-op for unknown ids). */
  select: (id: string) => void;
  /** Force an immediate list refresh. */
  refresh: () => Promise<void>;
  /** Merges an SSE `dashboard` event into the list and selection. */
  applyDashboardEvent: (event: DashboardEvent) => void;
  /** Renames a dashboard. Resolves with an error message, or null on success. */
  rename: (id: string, title: string) => Promise<string | null>;
  /** Deletes a dashboard. Resolves with an error message, or null on success. */
  remove: (id: string) => Promise<string | null>;
}

export function useDashboards(): UseDashboardsResult {
  const [dashboards, setDashboards] = useState<Dashboard[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /**
   * User-chosen dashboard id. null = follow the newest activity (first row
   * of the server-ordered list). Kept in state so the picker re-renders.
   */
  const [preferredId, setPreferredId] = useState<string | null>(null);
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const list = await listDashboards();
      if (mountedRef.current) {
        setDashboards(list);
        setError(null);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(
          getErrorMessage(err, "Failed to load the dashboards."),
        );
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, []);

  // Initial fetch, deferred so no state is set synchronously inside the
  // effect body (same pattern as useDocuments/useChat).
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      if (!cancelled) {
        void refresh();
      }
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [refresh]);

  const select = useCallback((id: string) => {
    setPreferredId(id);
  }, []);

  const applyDashboardEvent = useCallback((event: DashboardEvent) => {
    setDashboards((prev) => {
      const index = prev.findIndex(
        (dashboard) => dashboard.id === event.dashboard.id,
      );
      if (index === -1) {
        return [event.dashboard, ...prev];
      }
      const next = [...prev];
      next[index] = event.dashboard;
      return next;
    });
    if (event.action === "created" || event.action === "updated") {
      setPreferredId(event.dashboard.id);
    }
  }, []);

  const rename = useCallback(async (id: string, title: string) => {
    try {
      const updated = await updateDashboardApi(id, { title });
      setDashboards((prev) =>
        prev.map((dashboard) =>
          dashboard.id === updated.id ? updated : dashboard,
        ),
      );
      return null;
    } catch (err) {
      return getErrorMessage(err, "Failed to rename the dashboard.");
    }
  }, []);

  const remove = useCallback(async (id: string) => {
    try {
      await deleteDashboardApi(id);
      setDashboards((prev) => prev.filter((d) => d.id !== id));
      setPreferredId((prev) => (prev === id ? null : prev));
      return null;
    } catch (err) {
      return getErrorMessage(err, "Failed to delete the dashboard.");
    }
  }, []);

  // Effective selection: the user's pick when it still exists, otherwise the
  // newest activity (the server orders the list by updated_at desc).
  const selected =
    dashboards.find((dashboard) => dashboard.id === preferredId) ??
    dashboards[0] ??
    null;

  return {
    dashboards,
    loading,
    error,
    selected,
    select,
    refresh,
    applyDashboardEvent,
    rename,
    remove,
  };
}
