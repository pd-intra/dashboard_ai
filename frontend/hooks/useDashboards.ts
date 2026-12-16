"use client";

/**
 * useDashboards — dashboard list state for the /chat page (spec 02 §M4).
 *
 * The panel is scoped to the selected conversation (frozen contract, spec 02
 * §Tools): the list comes from GET /api/dashboards?conversation_id=<id> and
 * is swapped whenever the conversation changes — switching conversations
 * shows the other conversation's dashboards, and a new chat (no selection)
 * starts with an empty panel and fetches nothing. No polling: dashboards
 * only change through the chat agent or this page's actions. The SSE
 * `dashboard` events of the chat stream are merged via
 * `applyDashboardEvent` — but only events owned by the currently selected
 * conversation (events of other conversations or legacy rows never merge);
 * events arriving before the scope settles are buffered and replayed into
 * the first scoped fetch (the adoption race: `meta` and the dashboard event
 * can land in the same tick). The dashboard becomes the selected one on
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
  /** True until the first list fetch of the current conversation settles. */
  loading: boolean;
  /** Error from the most recent failed list fetch (null = healthy). */
  error: string | null;
  /** Selected dashboard (null = none exists yet). */
  selected: Dashboard | null;
  /** Selects a dashboard by id (no-op for unknown ids). */
  select: (id: string) => void;
  /** Force an immediate list refresh of the current conversation. */
  refresh: () => Promise<void>;
  /** Merges an SSE `dashboard` event into the list and selection. */
  applyDashboardEvent: (event: DashboardEvent) => void;
  /** Renames a dashboard. Resolves with an error message, or null on success. */
  rename: (id: string, title: string) => Promise<string | null>;
  /** Deletes a dashboard. Resolves with an error message, or null on success. */
  remove: (id: string) => Promise<string | null>;
}

/**
 * Merges one SSE event into a dashboard list (pure): the dashboard is added
 * (prepended — newest activity first) or replaced by id.
 */
function mergeDashboardEvent(
  list: Dashboard[],
  event: DashboardEvent,
): Dashboard[] {
  const index = list.findIndex(
    (dashboard) => dashboard.id === event.dashboard.id,
  );
  if (index === -1) {
    return [event.dashboard, ...list];
  }
  const next = [...list];
  next[index] = event.dashboard;
  return next;
}

export function useDashboards(
  conversationId: string | null,
): UseDashboardsResult {
  const [dashboards, setDashboards] = useState<Dashboard[]>([]);
  // A new chat has nothing to load: start settled so the empty state shows
  // immediately instead of a loading flash.
  const [loading, setLoading] = useState(conversationId !== null);
  const [error, setError] = useState<string | null>(null);
  /**
   * User-chosen dashboard id. null = follow the newest activity (first row
   * of the server-ordered list). Kept in state so the picker re-renders.
   * Reset on every conversation switch (the pick belongs to the old scope).
   */
  const [preferredId, setPreferredId] = useState<string | null>(null);
  /** Last conversation id the scoped state was built for (reset trigger). */
  const [scopedId, setScopedId] = useState(conversationId);

  // Conversation scoping (spec 02 §Tools): when the selection changes the
  // panel swaps — the previous conversation's rows are dropped during the
  // render itself (React's documented "adjusting state when props change"
  // pattern) so they can never paint, even for a frame. The fetch for the
  // new scope runs in the effect below.
  if (scopedId !== conversationId) {
    setScopedId(conversationId);
    setDashboards([]);
    setPreferredId(null);
    setError(null);
    setLoading(conversationId !== null);
  }

  const mountedRef = useRef(false);
  /** Mirrors conversationId for the stable callbacks below (latest wins). */
  const conversationIdRef = useRef<string | null>(conversationId);
  /** Guards against stale list responses (later conversation change wins). */
  const fetchSeqRef = useRef(0);
  /**
   * SSE events that arrived before the scope settled — typically in the
   * same tick as the conversation adoption (`meta` then `dashboard`), where
   * the selection state has not re-rendered yet. Replayed into the first
   * scoped fetch result; a scope that stays null keeps the empty panel.
   */
  const pendingEventsRef = useRef<DashboardEvent[]>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const scopedId = conversationIdRef.current;
    if (scopedId === null) {
      return; // New chat: nothing scoped to load (the panel stays empty).
    }
    const seq = ++fetchSeqRef.current;
    try {
      const list = await listDashboards(scopedId);
      if (fetchSeqRef.current !== seq || !mountedRef.current) {
        return; // A newer conversation change superseded this response.
      }
      // Replay the events buffered before the scope settled: they belong to
      // this conversation and the persisted list may not include them yet.
      // Matching events are consumed; foreign ones stay buffered.
      const buffered = pendingEventsRef.current;
      pendingEventsRef.current = buffered.filter(
        (event) => event.dashboard.conversation_id !== scopedId,
      );
      let next = list;
      let replayedSelection: string | null = null;
      for (const event of buffered) {
        if (event.dashboard.conversation_id !== scopedId) {
          continue;
        }
        next = mergeDashboardEvent(next, event);
        if (event.action === "created" || event.action === "updated") {
          replayedSelection = event.dashboard.id;
        }
      }
      setDashboards(next);
      if (replayedSelection !== null) {
        setPreferredId(replayedSelection);
      }
      setError(null);
    } catch (err) {
      if (fetchSeqRef.current !== seq || !mountedRef.current) {
        return;
      }
      setError(
        getErrorMessage(err, "Failed to load the dashboards."),
      );
    } finally {
      if (fetchSeqRef.current === seq && mountedRef.current) {
        setLoading(false);
      }
    }
  }, []);

  // Sync the scope with the external system (the list API): mirror the
  // selection for the stable callbacks, invalidate any in-flight response
  // of the previous scope (later change wins), and fetch the new scope.
  // No state is set in the effect body: the render-phase reset above owns
  // the swap and refresh's async continuations own the result. A new chat
  // (null) fetches nothing — the panel stays empty.
  useEffect(() => {
    conversationIdRef.current = conversationId;
    fetchSeqRef.current += 1;
    if (conversationId === null) {
      return;
    }
    void refresh();
  }, [conversationId, refresh]);

  const select = useCallback((id: string) => {
    setPreferredId(id);
  }, []);

  const applyDashboardEvent = useCallback((event: DashboardEvent) => {
    const scopedId = conversationIdRef.current;
    if (scopedId === null) {
      // Adoption race: the event can land in the same tick as the
      // conversation adoption (the selection state has not re-rendered
      // yet). Buffer it; the scoped fetch replays it. A chat that stays a
      // new chat shows its empty panel either way.
      pendingEventsRef.current.push(event);
      return;
    }
    // Scope filter (spec 02 §Tools): the panel lists only the selected
    // conversation's dashboards, so an event owned by another conversation
    // (or by no conversation — a legacy row) never merges.
    if (event.dashboard.conversation_id !== scopedId) {
      return;
    }
    setDashboards((prev) => mergeDashboardEvent(prev, event));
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