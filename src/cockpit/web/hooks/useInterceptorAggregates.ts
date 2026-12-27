/**
 * useInterceptorAggregates / useInterceptorDetail — the health-and-cost half of
 * the `/interceptors` route (mt#4057 slice 2).
 *
 * Data source: GET /api/widget/interceptor-aggregates/data — see
 * `src/cockpit/widgets/interceptor-aggregates.ts` for the two paths behind it.
 * This is a SECOND fetch alongside `useInterceptors`, deliberately: the static
 * catalog is a build-time artifact that only changes when the repo does, while
 * this moves every few minutes. Joining them server-side would drag the
 * static half onto the live clock for nothing.
 *
 * THE PAGES DO NOT RECOMPUTE ANY FIGURE HERE. Every state and count comes from
 * `@minsky/domain/guard-events/interceptor-state`, which the server-side
 * verification script exercises against the same snapshot — one definition per
 * figure (mt#3754 SC6).
 *
 * Query keys: ["interceptors", "aggregates"] / ["interceptors", "detail", name]
 */
import { useQuery } from "@tanstack/react-query";
import { fetchWidgetPayload } from "../lib/widget-client";
import type {
  InterceptorAggregateRow,
  InterceptorAggregatesSnapshot,
} from "@minsky/domain/guard-events/aggregates";
import type { InterceptorDetailResult as InterceptorDetailPayload } from "../../interceptor-aggregates-cache";
import { allAggregateRows } from "@minsky/domain/guard-events/interceptor-state";

/** Mirrors `InterceptorAggregatesCatalogPayload` in the widget. */
export interface InterceptorAggregatesCatalogPayload {
  status: "pending" | "ready";
  snapshot: InterceptorAggregatesSnapshot | null;
}

/** The server's `InterceptorDetailResult`, under the name this hook's callers use. */
export type { InterceptorDetailPayload };

async function fetchAggregates(): Promise<InterceptorAggregatesCatalogPayload> {
  return fetchWidgetPayload<InterceptorAggregatesCatalogPayload>("interceptor-aggregates");
}

async function fetchDetail(guardName: string): Promise<InterceptorDetailPayload> {
  return fetchWidgetPayload<InterceptorDetailPayload>("interceptor-aggregates", {
    guard: guardName,
  });
}

/**
 * The catalog snapshot.
 *
 * The server computes this only when asked and its last result is older than five
 * minutes, so most polls cost a cache read. The poll keeps an open page current,
 * and picks up a first result that took longer than the server lets a request wait.
 */
export function useInterceptorAggregates() {
  return useQuery({
    queryKey: ["interceptors", "aggregates"],
    queryFn: fetchAggregates,
    staleTime: 60_000,
    refetchInterval: 60_000,
  });
}

/**
 * How soon to ask again after an answer without the snapshot, or a failed
 * request. The server renews the snapshot only when asked. After a failed
 * refresh it waits at least five minutes, and answers without one until then.
 */
const MISSING_SNAPSHOT_RETRY_MS = 15_000;

export function useInterceptorDetail(
  guardName: string | undefined,
  missingRetryMs: number = MISSING_SNAPSHOT_RETRY_MS
) {
  return useQuery({
    queryKey: ["interceptors", "detail", guardName],
    queryFn: () => fetchDetail(guardName as string),
    enabled: Boolean(guardName),
    staleTime: 60_000,
    refetchInterval: (query) => {
      const { data, errorUpdatedAt } = query.state;
      const missing = data ? data.snapshotComputedAt === null : errorUpdatedAt > 0;
      return missing ? missingRetryMs : false;
    },
  });
}

/**
 * Index a ready snapshot by guard name.
 *
 * Returns null while pending or on a failed fetch so a caller cannot mistake
 * "no data yet" for "this guard has no row" — the two render differently.
 */
export function indexSnapshotRows(
  payload: InterceptorAggregatesCatalogPayload | undefined
): Map<string, InterceptorAggregateRow> | null {
  if (!payload || payload.status !== "ready" || !payload.snapshot) return null;
  // Both populations, since a declared name that has never fired still has a
  // canary verdict and still belongs in the health column (mt#4057).
  return new Map(allAggregateRows(payload.snapshot).map((r) => [r.guardName, r]));
}

/** Human-facing figure formatting — ms under a second, seconds above it. */
export function formatMs(ms: number): string {
  if (ms < 1) return `${ms.toFixed(2)}ms`;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}
