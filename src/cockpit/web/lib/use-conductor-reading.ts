import { useEffect, useRef } from "react";
import { focusManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseAssessment, readingIssue, type Snapshot } from "./conductor";
import { WEEK } from "./conductor-allowance";
import type { BoostNotice, ReadingReason, ReadingResult, WorkerActivity } from "./conductor-claude";

type Source = "Claude" | "Codex";
/** A worker response with the time of the shared weekly balance from the same read. */
export type WeekActivity = WorkerActivity & { weekObservedAt: number };
type Receipt = {
  at: number;
  last?: Snapshot | null;
  outlook?: ReadingResult["outlook"];
  refresh?: ReadingResult["refresh"];
  resetOutlook?: ReadingResult["resetOutlook"];
  resetDay?: ReadingResult["resetDay"];
  refilledAt?: number;
  paceHistory?: ReadingResult["paceHistory"];
  snapshot: Snapshot | null;
  reason: ReadingReason | null;
  checksStopped?: boolean;
  // Only a successful read carries one, so it never outlives the reading beside it.
  notice?: BoostNotice;
  workerActivity?: WeekActivity;
};

const weekMs = WEEK * 60_000;

// The response may be later than the quota sample, but both must fall in the shared week
// that is current when the read arrives. A pair rejected here stays rejected as time passes.
function matchWeek(
  activity: WorkerActivity | undefined,
  { rows }: Snapshot,
  at: number
): WeekActivity | undefined {
  if (!activity) return undefined;
  const { lastInferenceAt, resetAt } = activity;
  const start = resetAt - weekMs;
  const week = rows.find((row) => row.scope === "all" && row.durationMinutes === WEEK);
  if (!week || week.left === null || week.observedAt == null || readingIssue(week, at))
    return undefined;
  const current = week.resetAt === resetAt && at >= start && at < resetAt;
  const inWeek = week.observedAt >= start && lastInferenceAt >= start && lastInferenceAt <= at;
  return current && inWeek ? { ...activity, weekObservedAt: week.observedAt } : undefined;
}

export function useConductorReading(
  source: Source,
  load: ((signal?: AbortSignal, visit?: boolean) => Promise<ReadingResult>) | null,
  now: () => number,
  refreshMs: number
) {
  const visit = useRef(true);
  const client = useQueryClient();
  const queryKey = ["conductor", source];
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }): Promise<Receipt> => {
      const visibleVisit = source === "Claude" && visit.current && focusManager.isFocused();
      visit.current = false;
      const result = await load?.(signal, visibleVisit);
      signal.throwIfAborted();
      const at = now();
      const empty = { at, snapshot: null, reason: "unavailable" } as const;
      if (!result) return empty;
      if (result.status === "unavailable") {
        const { reason } = result;
        // Claude can retain an observation across transport trouble. Codex needs
        // a new account match on every read. Neither survives loss of access.
        const transient = reason === "network" || (source === "Claude" && reason === "unavailable");
        const prior = transient ? client.getQueryData<Receipt>(queryKey) : null;
        return {
          at,
          snapshot: source === "Claude" ? (prior?.snapshot ?? null) : null,
          last: prior?.snapshot ?? prior?.last,
          reason,
          refresh: result.refresh,
          resetDay: result.resetDay,
        };
      }
      try {
        const parsed = parseAssessment(result.text, at);
        if (parsed.source !== source) return empty;
        return {
          at,
          refresh: result.refresh,
          snapshot: parsed,
          resetOutlook: source === "Codex" ? result.resetOutlook : undefined,
          resetDay: result.resetDay,
          refilledAt: result.refilledAt,
          paceHistory: source === "Codex" ? result.paceHistory : undefined,
          outlook: result.outlook,
          reason: null,
          checksStopped: source === "Claude" && result.checksStopped === true,
          ...(source === "Claude" && result.notice && { notice: result.notice }),
          workerActivity:
            source === "Claude" ? matchWeek(result.workerActivity, parsed, at) : undefined,
        };
      } catch {
        // intentional-swallow: a malformed response cannot supply display fields.
        return empty;
      }
    },
    enabled: load !== null,
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: source === "Claude" ? false : "always",
    refetchOnReconnect: "always",
    refetchInterval: load === null ? false : refreshMs,
    refetchIntervalInBackground: false,
  });
  const enabled = !!load;
  const refetch = query.refetch;
  useEffect(() => {
    if (source !== "Claude" || !enabled) return;
    return focusManager.subscribe((focused) => {
      if (!focused) return;
      // Cancel even a pending first read without cached data. A focus
      // refetch alone can reuse that passive request and lose the visit.
      void client.cancelQueries({ queryKey: ["conductor", source], exact: true });
      visit.current = true;
      void refetch();
    });
  }, [client, enabled, source, refetch]);
  const activity = load && !query.isError ? query.data?.workerActivity : undefined;
  const frame = activity ? now() : 0;
  const inFrame = activity && activity.lastInferenceAt <= frame && frame < activity.resetAt;
  return {
    workerActivity: inFrame ? activity : undefined,
    refresh: query.data?.refresh,
    resetOutlook: load && !query.isError ? query.data?.resetOutlook : undefined,
    resetDay: load && !query.isError ? query.data?.resetDay : undefined,
    refilledAt: load && !query.isError ? query.data?.refilledAt : undefined,
    paceHistory: load && !query.isError ? query.data?.paceHistory : undefined,
    outlook: load && !query.isError ? query.data?.outlook : undefined,
    last: load && !query.isError ? query.data?.last : null,
    checksStopped: query.data?.checksStopped === true,
    notice: query.data?.notice ?? null,
    loading: load !== null && query.isPending,
    at: query.data?.at ?? 0,
    snapshot: load && !query.isError ? (query.data?.snapshot ?? null) : null,
    reason:
      load === null
        ? null
        : query.isError
          ? ("unavailable" as const)
          : (query.data?.reason ?? null),
  };
}
