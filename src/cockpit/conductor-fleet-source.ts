/** Private server composition. Only the allowlisted fleet series crosses the
 * HTTP boundary. Native plan text and account identifiers never enter it. */
import {
  priceFleet,
  projectFleet,
  type FleetEvidence,
  UNCONVERTED,
  type FleetInput,
  type FleetIntervalInput,
  type RouteBudget,
} from "@minsky/domain/capacity/fleet-pace";
import type { FundingInput } from "@minsky/domain/capacity/fleet-evidence";
import { HOUR_MS } from "@minsky/domain/capacity/pace-measure";
import { WEEK_MINUTES } from "@minsky/domain/capacity/reset-use";
import type { readServicePace } from "@minsky/domain/capacity/service-pace-reader";
import type { PaceReadResult } from "@minsky/domain/capacity/pace-read-types";

type NativeClock =
  | { kind: "pace"; assembledAt: number }
  | Extract<PaceReadResult, { kind: "unknown" }>;

type CodexWindow = Pick<
  NonNullable<ReturnType<typeof readServicePace>>["windows"][number],
  | "scope"
  | "durationMinutes"
  | "coverage"
  | "observedAt"
  | "resetAt"
  | "balancePoints"
  | "expiresAt"
  | "mode"
  | "until"
  | "pointsPerHour"
>;

/** Allowlisted fields from an already owner-checked readCodexPaceReport.
 * The service binds resource to the same enrolled subject as the quote. */
export interface CodexSnapshot {
  readonly resource: string;
  readonly program: string;
  readonly recordedAt: number;
  readonly calculatedAt: number;
  readonly checkedAt: number;
  readonly withdrawalReason: string | null;
  readonly windows: readonly CodexWindow[];
}
export interface PrivateFleetInput extends FleetInput {
  readonly codex?: CodexSnapshot | null;
}

/** Either an independently verified series of budgets or the inputs to
 * compute them. All work evidence comes from the server's trusted reader. */
export type FleetReading = PrivateFleetInput | (FleetEvidence & Pick<PrivateFleetInput, "codex">);

function unavailable(
  s: RouteBudget,
  reason: "missing" | "conflict" | "ineligible" | "stale",
  retain = false
): RouteBudget {
  return {
    ...s,
    periods: retain ? s.periods : [],
    bindingLimit: null,
    available: null,
    residual: null,
    exempt: null,
    reason,
  };
}

function checkedBudget(
  s: RouteBudget,
  data: PrivateFleetInput,
  row: FleetIntervalInput,
  funding: readonly FundingInput[] | undefined
): RouteBudget {
  const report = data.codex;
  if (
    !report ||
    report.program !== "codex" ||
    report.resource !== s.resource ||
    !report.resource ||
    ![report.recordedAt, report.calculatedAt, report.checkedAt].every(
      (t) => Number.isSafeInteger(t) && t > 0
    ) ||
    report.recordedAt > report.calculatedAt ||
    report.calculatedAt > report.checkedAt ||
    report.checkedAt > data.asOf
  )
    return unavailable(s, "missing");
  // Identity is required even for history. The present meter cannot
  // reconstruct earlier periods, whose own dated evidence applies.
  if (row.endAt <= data.asOf) return s;
  if (!report.windows.length) return unavailable(s, "missing");
  const seen = new Set<number>();
  let held = report.withdrawalReason !== null;
  let stale = false;
  for (const w of report.windows) {
    const minutes = w.durationMinutes;
    if (seen.has(minutes) || w.scope !== "none") return unavailable(s, "conflict");
    seen.add(minutes);
    if (
      w.coverage !== "current" ||
      w.observedAt === null ||
      w.observedAt > report.recordedAt ||
      w.resetAt === null ||
      w.balancePoints === null ||
      w.expiresAt === null
    )
      return unavailable(s, "missing");
    const limit = minutes === WEEK_MINUTES ? "week" : minutes === 300 ? "short" : null;
    const matches = s.periods.filter(
      (p) =>
        p.limit === limit &&
        p.scope === "shared" &&
        p.endAt === w.resetAt &&
        p.observedAt === w.observedAt &&
        p.remainingPoints === w.balancePoints &&
        p.endAt - p.startAt === minutes * 60_000
    );
    if (matches.length !== 1) return unavailable(s, "conflict");
    if (
      !Number.isSafeInteger(w.expiresAt) ||
      w.expiresAt < row.endAt ||
      !w.until ||
      !Number.isSafeInteger(w.until) ||
      w.until < row.endAt ||
      w.until > w.resetAt
    )
      stale = true;
    if (
      (w.mode !== "available" && w.mode !== "paced" && w.mode !== "exhausted") ||
      w.pointsPerHour === null ||
      !Number.isFinite(w.pointsPerHour) ||
      w.pointsPerHour < 0
    )
      held = true;
    if (w.pointsPerHour === 0 && s.available?.upper && !(funding && w.mode === "exhausted"))
      held = true;
    if (funding && s.available && !held && !stale) {
      const guide = funding.find(
        (f) => f.guide.window.allowance.durationMinutes === minutes
      )?.guide;
      // The report can precede assembly. Compare points on its calculation
      // clock so reading the same evidence a moment later changes no stock.
      if (
        !guide ||
        guide.remaining === null ||
        !w.until ||
        guide.mode !== w.mode ||
        guide.until !== w.until ||
        w.pointsPerHour !== (guide.remaining * HOUR_MS) / (w.until - report.calculatedAt)
      )
        return unavailable(s, "conflict", true);
    }
  }
  if (seen.size !== s.periods.length) return unavailable(s, "conflict");
  if (stale) return unavailable(s, "stale", true);
  return held ? unavailable(s, "ineligible", true) : s;
}

/** Recompute totals after removing unavailable evidence, including in
 * history. A named mix with an unpriced contributor still has a subtotal. */
export function privateFleet(native: NativeClock, reading: FleetReading | null) {
  if (!reading || reading.asOf !== native.assembledAt) return undefined;
  const mixId = "mix" in reading ? reading.mix.id : reading.mixId;
  if (mixId === UNCONVERTED) return undefined;
  if (
    native.kind === "unknown" &&
    native.reason !== "not-signed-in" &&
    native.reason !== "store-unavailable"
  )
    return undefined;
  const input: PrivateFleetInput =
    "mix" in reading ? { ...priceFleet(reading).input, codex: reading.codex } : reading;
  function independent(setting: FleetIntervalInput["setting"]) {
    if (native.kind !== "unknown" || setting?.kind !== "applied") return setting;
    const e = setting.evidence;
    if (!e || !Array.isArray(e.exceptions)) return null;
    return [e, ...e.exceptions].every(
      (proof) => Array.isArray(proof.dependsOn) && !proof.dependsOn.includes("claude")
    )
      ? setting
      : null;
  }
  const checked = (row: FleetIntervalInput, index: number): FleetIntervalInput => ({
    ...row,
    setting: independent(row.setting),
    sources: row.sources.map((s) => {
      if (s.route === "claude" && native.kind === "unknown") return unavailable(s, "missing");
      if (s.route !== "codex") return s;
      const funding =
        "mix" in reading && row.endAt > input.asOf
          ? reading.outlook[index]?.sources.find((source) => source.route === "codex")?.windows
          : undefined;
      return checkedBudget(s, input, row, funding);
    }),
  });
  return projectFleet({
    ...input,
    history: input.history.map(checked),
    outlook: input.outlook.map(checked),
  })?.fleetPace;
}
