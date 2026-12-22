/**
 * Interceptor-aggregates widget (mt#4009, mt#3754 phase 3).
 *
 * The query surface the `/interceptors` route's slice 2 (mt#4057) reads:
 * per-guard fire counts by decision, duration/cost aggregates, override
 * usage, last-fire time, canary-backed health, and calibration state, over
 * the fire-log-derived population.
 *
 * Two paths:
 *  - CATALOG (no query param): the in-process snapshot. A request renews it
 *    when it is older than five minutes, and waits for that; nothing renews it
 *    while no page asks (mt#5955). The answer is `pending` only when no refresh
 *    has succeeded yet and this one failed or is slow.
 *  - DETAIL (`?guard=<name>`): live single-guard window aggregates —
 *    index-served (measured 18.6ms) — plus a live canary read; override /
 *    health / calibration / registry sections come from the same snapshot.
 *
 * @see src/cockpit/interceptor-aggregates-cache.ts — producer + detail reads
 * @see src/cockpit/widgets/interceptors.ts — the STATIC half (mt#4010 slice 1); mt#4057 composes both
 */
import type { WidgetModule, WidgetContext, WidgetData } from "../types";
import { describeWidgetDegradedReason } from "../db-providers";
import { fetchGuardDetail, getInterceptorAggregates } from "../interceptor-aggregates-cache";
import type { InterceptorAggregatesSnapshot } from "@minsky/domain/guard-events/aggregates";

// ---------------------------------------------------------------------------
// Payload shapes — mirrored by the slice-2 frontend consumer (mt#4057).
// ---------------------------------------------------------------------------

export interface InterceptorAggregatesCatalogPayload {
  /** "pending" while there is no snapshot to show yet; "ready" thereafter. */
  status: "pending" | "ready";
  snapshot: InterceptorAggregatesSnapshot | null;
}

export function createInterceptorAggregatesWidget(
  getSnapshot: () => Promise<InterceptorAggregatesSnapshot | null>
): WidgetModule {
  return {
    id: "interceptor-aggregates",
    title: "Interceptor Aggregates",
    // Most polls only read the snapshot. The one that finds it older than five
    // minutes renews it, so an open page never shows older figures for long.
    updateMode: { type: "polling", intervalMs: 60_000 },
    async fetch(ctx: WidgetContext): Promise<WidgetData> {
      try {
        const guardName = ctx.query?.guard;
        if (guardName) {
          const detail = await fetchGuardDetail(guardName);
          return { state: "ok", payload: detail };
        }
        const snapshot = await getSnapshot();
        const payload: InterceptorAggregatesCatalogPayload = snapshot
          ? { status: "ready", snapshot }
          : { status: "pending", snapshot: null };
        return { state: "ok", payload };
      } catch (err) {
        return {
          state: "degraded",
          reason: describeWidgetDegradedReason("interceptor-aggregates", err),
        };
      }
    },
  };
}

export const interceptorAggregatesWidget =
  createInterceptorAggregatesWidget(getInterceptorAggregates);
