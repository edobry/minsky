/** Project timing only for the shared limits the owner is currently looking at. */
import { UUID_SHAPE } from "@minsky/domain/capacity/collector";
import type { AllowanceRef, ObservationSummary } from "@minsky/domain/capacity/provider-assessment";
import type { RecentReading } from "@minsky/domain/capacity/recent-history";
import type { Provider } from "@minsky/domain/capacity/types";
import { parseRouteTiming, type RouteTiming } from "@minsky/shared/work-outlook";

type Observation = Pick<
  ObservationSummary,
  "allowance" | "observedAt" | "receivedAt" | "usedPercent" | "resetAt"
>;

type ProjectedWindow = RouteTiming["windows"][number];

interface Frame {
  readonly route: RouteTiming["route"];
  readonly nativeId: string;
  readonly assessedAt: number;
  readonly observations: readonly Observation[];
}

export interface ConductorPace {
  /** One bounded, read-only query for the entire verified subscription. */
  readonly history: (
    provider: Provider,
    nativeId: string,
    assessedAt: number
  ) => Promise<readonly RecentReading[] | null>;
  readonly classify: (
    rows: readonly RecentReading[],
    assessedAt: number,
    allowance: AllowanceRef
  ) => {
    readonly kind: ProjectedWindow["kind"];
    readonly ageMs: number | null;
    readonly durationMinutes: number | null;
    readonly resetAt: number | null;
    readonly runsOutAt?: number;
  };
}

const shared = {
  claude: { provider: "anthropic", scope: "all" },
  codex: { provider: "openai", scope: "none" },
} as const;

function validFrame({ observations, route, assessedAt }: Frame, observedAt: number) {
  if (
    !Number.isSafeInteger(assessedAt) ||
    !Number.isSafeInteger(observedAt) ||
    observedAt <= 0 ||
    observedAt > assessedAt
  ) {
    return false;
  }
  const durations = new Set<number>();
  for (const row of observations) {
    const { limitId, durationMinutes, scope } = row.allowance;
    if (
      limitId !== route ||
      scope !== shared[route].scope ||
      !Number.isSafeInteger(durationMinutes) ||
      durationMinutes <= 0 ||
      durations.has(durationMinutes) ||
      row.observedAt !== observedAt ||
      row.receivedAt === null ||
      !Number.isSafeInteger(row.receivedAt) ||
      row.receivedAt < observedAt ||
      row.receivedAt > assessedAt ||
      row.usedPercent === null ||
      !Number.isFinite(row.usedPercent) ||
      row.usedPercent < 0 ||
      row.usedPercent > 100
    ) {
      return false;
    }
    durations.add(durationMinutes);
  }
  return true;
}

/** A newer sample, tie or unreported extra duration can change which window binds first. */
function sameFrame(frame: Frame, rows: readonly RecentReading[], observedAt: number) {
  // A newer model-only sample can signal a plan change without repeating shared limits.
  if (rows.some((r) => r.observedAt > observedAt)) return false;
  const current = rows.filter(
    (r) =>
      r.limitId === frame.route &&
      r.scope === shared[frame.route].scope &&
      r.observedAt === observedAt
  );
  return (
    current.length === frame.observations.length &&
    frame.observations.every((obs) =>
      current.some(
        (r) =>
          r.durationMinutes === obs.allowance.durationMinutes &&
          // Claude dates each cache read. Postgres keeps the first receipt of this observation.
          (r.receivedAt === obs.receivedAt ||
            (frame.route === "claude" &&
              Number.isSafeInteger(r.receivedAt) &&
              r.receivedAt >= observedAt &&
              obs.receivedAt !== null &&
              r.receivedAt < obs.receivedAt)) &&
          r.usedPercent === obs.usedPercent &&
          r.resetAt === obs.resetAt
      )
    )
  );
}

/** Callers verify the native account before and after this read. No identity crosses the wire. */
export async function readRouteTiming(
  frame: Frame,
  pace: ConductorPace
): Promise<RouteTiming | null> {
  try {
    const { route, nativeId, assessedAt, observations } = frame;
    const observedAt = observations[0]?.observedAt;
    if (!UUID_SHAPE.test(nativeId) || observedAt == null || !validFrame(frame, observedAt)) {
      return null;
    }
    const rows = await pace.history(shared[route].provider, nativeId.toLowerCase(), assessedAt);
    if (!rows || !sameFrame(frame, rows, observedAt)) return null;

    const windows: ProjectedWindow[] = [];
    for (const { allowance, resetAt } of observations) {
      // Include other allowances as plan evidence. Only the requested shared window is projected.
      const result = pace.classify(rows, assessedAt, allowance);
      // Conflicting renewals can leave one window unknown while another is still used up.
      const uncertainReset = result.kind === "unknown" && result.resetAt === null;
      if (
        result.durationMinutes !== allowance.durationMinutes ||
        result.ageMs !== assessedAt - observedAt ||
        (!uncertainReset && result.resetAt !== resetAt)
      ) {
        return null;
      }
      windows.push({
        durationMinutes: allowance.durationMinutes,
        observedAt,
        resetAt: result.resetAt,
        kind: result.kind,
        runsOutAt: result.kind === "runs-out" ? (result.runsOutAt ?? null) : null,
      });
    }
    return parseRouteTiming({ route, assessedAt, windows });
  } catch {
    // intentional-swallow: history diagnostics may identify the account. The limits stand alone.
    return null;
  }
}
