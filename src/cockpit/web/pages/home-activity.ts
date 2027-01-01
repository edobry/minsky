import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiFetchJson } from "../lib/api-client";
import { useProject } from "../lib/project-context";
import { fetchWidgetData, type WidgetData } from "../lib/widget-client";
import type { SystemEvent } from "./ActivityPage";

export const STALE_RECENCY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const HISTORY_MINUTES = 90;
export const HISTORY_EVENT_CAP = 100;
const HISTORY_MS = HISTORY_MINUTES * 60_000;

type State = "working" | "idle" | "stale";
type Counts = Record<State | "total", number>;
export interface Work {
  id: string;
  name: string;
  ref: string | null;
  state: State;
  workspaceTime: number | null;
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function time(value: unknown, now: number) {
  const stamp = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(stamp) && stamp <= now ? stamp : null;
}

// Match the existing fleet totals. Other row types (conversations, drives,
// grouped children) are not workspaces and have different detail routes.
function fleetReading(data: WidgetData | undefined, now: number) {
  if (data?.state !== "ok") return null;
  const payload = data.payload;
  if (
    !payload ||
    typeof payload !== "object" ||
    !("agents" in payload) ||
    !Array.isArray(payload.agents)
  )
    return null;
  const counts: Counts = { working: 0, idle: 0, stale: 0, total: 0 };
  const rows: Work[] = [];
  let unknown = 0;
  for (const agent of payload.agents) {
    if (!agent || typeof agent !== "object") {
      unknown++;
      continue;
    }
    if (agent.kind && agent.kind !== "dispatched-agent") continue;
    // The legacy value may be createdAt. Keep it for sorting and the
    // existing 24h status window, never as a measured event on a track.
    const workspaceTime = time(agent.lastActivityAt, now);
    let state: State;
    if (agent.liveness === "healthy") state = "working";
    else if (agent.liveness === "idle") state = "idle";
    else if (agent.liveness === "stale") {
      if (workspaceTime === null) {
        unknown++;
        continue;
      }
      if (now - workspaceTime > STALE_RECENCY_WINDOW_MS) continue;
      state = "stale";
    } else {
      if (
        agent.kind === "dispatched-agent" &&
        agent.liveness !== "orphaned" &&
        agent.liveness !== "exited"
      )
        unknown++;
      continue;
    }
    counts[state]++;
    counts.total++;
    const id = text(agent.sessionId);
    if (!id || id !== agent.sessionId || agent.kind !== "dispatched-agent") {
      unknown++;
      continue;
    }
    const ref = text(agent.taskId) ?? text(agent.shortId);
    rows.push({
      id,
      name: text(agent.taskTitle) ?? text(agent.title) ?? ref ?? "Workspace",
      ref,
      state,
      workspaceTime,
    });
  }
  rows.sort((a, b) => (b.workspaceTime ?? 0) - (a.workspaceTime ?? 0));
  return { counts, rows, unknown };
}

export function countFleet(data: WidgetData | undefined, now = Date.now()) {
  return fleetReading(data, now)?.counts ?? null;
}

/** Percentage along the time axis only. An old or unknown observation is
 * never pinned to either end and cannot be mistaken for a recent event. */
function position(stamp: number | null, now: number, spanMs: number) {
  if (stamp === null || stamp < now - spanMs || stamp > now) return null;
  return Math.round((1 - (now - stamp) / spanMs) * 1000) / 10;
}

/** When the feed hits the event cap, older time in the 90-minute window was
 * not sampled. Shrink the axis to the oldest returned event so that gap is
 * not drawn as silence. */
export function historySample(
  events: SystemEvent[] | undefined,
  now: number,
  total?: number
): { capped: boolean; spanMs: number } {
  if (!Array.isArray(events)) return { capped: false, spanMs: HISTORY_MS };
  const capped =
    events.length >= HISTORY_EVENT_CAP || (typeof total === "number" && total > events.length);
  if (!capped) return { capped: false, spanMs: HISTORY_MS };
  let oldest = now;
  for (const event of events) {
    const at = time(event?.createdAt, now);
    if (at !== null && at < oldest) oldest = at;
  }
  const spanMs = Math.max(60_000, Math.min(HISTORY_MS, now - oldest));
  return { capped: true, spanMs };
}

function marks(events: SystemEvent[] | undefined, now: number, spanMs: number) {
  if (!Array.isArray(events)) return null;
  const byWorkspace = new Map<string, { x: number; age: number }[]>();
  for (const event of events) {
    const id = event?.relatedSessionId;
    if (typeof id !== "string" || !id) continue;
    const at = time(event.createdAt, now);
    if (at === null) continue;
    const x = position(at, now, spanMs);
    if (x === null) continue;
    const mark = { x, age: Math.floor((now - at) / 60_000) };
    const existing = byWorkspace.get(id);
    if (existing) existing.push(mark);
    else byWorkspace.set(id, [mark]);
  }
  return byWorkspace;
}

export function useHomeFleet() {
  const { selectedSlug, queryParam } = useProject();
  const agents = useQuery({
    queryKey: ["agents", selectedSlug],
    queryFn: () => fetchWidgetData("agents", queryParam),
    staleTime: 10_000,
    refetchInterval: 15_000,
  });
  // Subscribe to timestamps too. Identical data on a later poll still moves
  // the clock and may age work out of the window.
  // A newly mounted page can receive a fresh cache entry without a network
  // request. Age it from the instant Home opened, then advance on each read.
  const [openedAt] = useState(() => Date.now());
  const now = Math.max(openedAt, agents.dataUpdatedAt);
  const fleet =
    agents.isError || agents.isPaused || agents.failureCount
      ? null
      : fleetReading(agents.data, now);
  const history = useQuery({
    // The Activity page has no lower bound. Keep its cache separate, and
    // calculate the rolling cutoff on each read without creating a new
    // cache entry every poll. Silence in this sample does not establish inactivity.
    // Project scope also drops events without a matching task. Keep that
    // filter and identify the partial reading in the legend and on each track.
    queryKey: ["activity", "home", HISTORY_MINUTES, selectedSlug],
    queryFn: () =>
      apiFetchJson<{ events: SystemEvent[]; total: number; limit: number }>("/api/activity", {
        limit: String(HISTORY_EVENT_CAP),
        since: new Date(Date.now() - HISTORY_MS).toISOString(),
        ...queryParam,
      }),
    enabled: Boolean(fleet?.rows.length),
    staleTime: 30_000,
    refetchInterval: 30_000,
  });
  const clock = Math.max(now, history.dataUpdatedAt);
  const sample =
    history.isError || history.isPaused || history.failureCount
      ? null
      : historySample(history.data?.events, clock, history.data?.total);
  const events =
    history.isError || history.isPaused || history.failureCount
      ? null
      : marks(history.data?.events, clock, sample?.spanMs ?? HISTORY_MS);
  return {
    fleet,
    events,
    sample,
    loading: agents.isLoading,
    loadingHistory: history.isLoading,
    project: selectedSlug,
  };
}
export type HomeFleetReading = ReturnType<typeof useHomeFleet>;
