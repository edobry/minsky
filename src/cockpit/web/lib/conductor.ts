import { z } from "zod";
import type { ObservationSummary } from "@minsky/domain/capacity/provider-assessment";

export interface PlanRow {
  label: string;
  durationMinutes?: number;
  scope?: string;
  share?: number | null;
  left: number | null;
  review: number | null;
  run: number | null;
  issue?: string;
  observedAt?: number | null;
  resetAt?: number | null;
  expiresAt?: number;
  afterReset?: number;
}

export interface Snapshot {
  source: string;
  rows: PlanRow[];
  assessedAt?: number;
}

// December 19 in the Conductor RFC. Only the balances come from the snapshot.
// The run and review estimates are editable examples. No reset inventory is known.
export const example: Snapshot = {
  source: "Claude · Fable",
  rows: [
    {
      label: "All models · 5h",
      scope: "all",
      durationMinutes: 300,
      left: 68,
      review: 12,
      run: 14,
      afterReset: 100,
    },
    {
      label: "All models weekly",
      scope: "all",
      durationMinutes: 10080,
      left: 57,
      review: 6,
      run: 6,
      afterReset: 87,
    },
    {
      label: "Fable weekly",
      scope: "model:fable",
      durationMinutes: 10080,
      share: 0.5,
      left: 40,
      review: 12,
      run: 12,
      afterReset: 100,
    },
  ],
};

const hourMs = 3_600_000;
export const scenarioStart = Date.parse("2026-12-19T18:00:00Z");

// The example's clock and renewals are illustrative, separate from the reported balances.
export const exampleWindows: Snapshot = {
  ...example,
  rows: example.rows.map((row) => ({
    ...row,
    observedAt: scenarioStart,
    resetAt: scenarioStart + (row.durationMinutes === 300 ? 1 : 48) * hourMs,
  })),
};

// Age is not a problem with a reading: plans use the last known balances and the
// page says how old they are (`basis`). Only a problem that would make a
// comparison wrong withholds it.
const idleRereadMs = 3_600_000;

/** Past the hourly idle re-read interval, when a newer reading should have arrived. */
export function isOverdue(observedAt: number | null | undefined, nowMs: number) {
  return observedAt != null && nowMs - observedAt > idleRereadMs;
}

export function readingIssue(row: PlanRow, nowMs: number) {
  if (row.issue) return row.issue;
  if (row.resetAt != null && row.resetAt <= nowMs) return "Check renewal";
  return undefined;
}

/** A balance past its 90 second lifetime is the last known one, not the current one. */
export function isAged(row: PlanRow, nowMs: number) {
  return row.expiresAt != null && row.expiresAt <= nowMs;
}

export function ageOf(elapsedMs: number) {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? `${minutes} min ago`
    : `${Math.floor(minutes / 60)} h ${minutes % 60} min ago`;
}

const minuteOf = (ms: number) => Math.floor(ms / 60_000);
const usable = (rows: PlanRow[], nowMs: number) =>
  rows.filter((row) => !readingIssue(row, nowMs) && row.left !== null);

/** Whether the balances behind an answer were observed at visibly different times. */
export function timesDiffer(rows: PlanRow[], nowMs: number) {
  const minutes = usable(rows, nowMs).flatMap((row) =>
    row.observedAt == null ? [] : [minuteOf(row.observedAt)]
  );
  return new Set(minutes).size > 1;
}

// The one line that dates an answer, from the source's own observation times.
// Null while everything used is current. Beside a current balance it speaks only
// for the last-seen ones.
export function basis(rows: PlanRow[], nowMs: number) {
  const used = usable(rows, nowMs);
  const aged = used.filter((row) => isAged(row, nowMs));
  const times = aged.flatMap((row) => (row.observedAt == null ? [] : [row.observedAt]));
  if (!times.length) return null;
  const oldest = Math.min(...times);
  const newest = Math.max(...times);
  const today = new Date(nowMs).toDateString();
  const otherDay = [oldest, newest].some((ms) => new Date(ms).toDateString() !== today);
  const at = (ms: number) =>
    new Date(ms).toLocaleString(undefined, {
      ...(otherDay ? { month: "short", day: "numeric" } : {}),
      hour: "numeric",
      minute: "2-digit",
    });
  const mixed = aged.length < used.length;
  const age = ageOf(nowMs - oldest);
  if (minuteOf(oldest) === minuteOf(newest)) {
    const lead = mixed ? "Last-seen balances are from" : "Based on your balance at";
    return `${lead} ${at(oldest)}, ${age}`;
  }
  const lead = mixed ? "Last-seen balances are from" : "Based on balances last seen";
  return `${lead} between ${at(oldest)} and ${at(newest)}, the oldest ${age}`;
}

// Solve for the average shared draw that would exactly use the observed balance.
// No extrapolation from past usage, and no assumption about the next window.
export function untilReturn(row: PlanRow, hours: number, nowMs: number) {
  if (readingIssue(row, nowMs) || row.resetAt == null || row.left === null || hours <= 0) {
    return { due: null, pointsPerHour: null };
  }
  const remaining = (row.resetAt - nowMs) / hourMs;
  return { due: remaining <= hours, pointsPerHour: row.left / Math.min(hours, remaining) };
}

export function elapsedPercent(row: Pick<PlanRow, "durationMinutes" | "resetAt">, nowMs: number) {
  if (!row.durationMinutes || row.resetAt == null) return null;
  const remaining = (row.resetAt - nowMs) / (row.durationMinutes * 60_000);
  return remaining > 0 && remaining <= 1 ? round(100 * (1 - remaining)) : null;
}

/** The most runs the planner accepts. */
export const maxRuns = 10_000;
// Every count up to this many is still readable as its own column.
const everyCount = 12;

// The workloads the chart draws. A large entered count shows only zero, where the
// first limit is crossed and the count itself, not hundreds of marks.
export function chartCounts(count: number, maximum: number | null) {
  if (count <= everyCount) {
    return Array.from({ length: Math.max(6, count) + 1 }, (_, n) => n);
  }
  const crossing = maximum === null || maximum < 0 ? [1] : [maximum, maximum + 1];
  // A crossing past the planner's limit is described in words, never offered.
  return [...new Set([0, ...crossing, count])].filter((n) => n <= maxRuns).sort((a, b) => a - b);
}

const precision = 1e8;
const round = (n: number) => Math.round(n * precision) / precision || 0;
// Two decimals, never up: a stated amount must not be more than there is.
const roundDown = (n: number) => Math.floor(round(n * 100)) / 100;
// A budget per run below a hundredth keeps eight decimals, so it is not shown as none.
const roundBudget = (n: number) =>
  n < 0.01 ? Math.floor(round(n * precision)) / precision : roundDown(n);
// Far below any estimate that can be typed usefully, far above binary rounding.
const floatNoise = 1e-12;
// What is left after a workload. Binary noise counts as an exact fit; any real
// shortfall keeps its sign, however small, so it never rounds into a fit.
const spare = (n: number) => (Math.abs(n) < floatNoise ? 0 : round(n) || n);

// This is a sensitivity analysis of equal-size runs within the current windows.
// Never combine percentage points across rows or carry them across renewals.
export function project(rows: PlanRow[], count: number, reset = false, nowMs = Date.now()) {
  const projections = rows.map((row) => {
    const { review } = row;
    const run = row.run === 0 ? null : row.run;
    const issue = readingIssue(row, nowMs);
    const left = reset ? row.afterReset : row.left;
    const balanceAt = (n: number) => {
      if (issue || left == null || review === null || (n > 0 && run === null)) return null;
      return spare(left - review - n * (run ?? 0));
    };
    const base = balanceAt(0);
    // The last count whose balance is not negative, searched with `balanceAt`
    // itself. The verdict and the chart read its sign, so this is the only
    // crossing rule. The balance only falls as the count rises.
    const lastFit = () => {
      const fits = (n: number) => (balanceAt(n) ?? -1) >= 0;
      let low = 0;
      let high = 1;
      while (fits(high) && high < Number.MAX_SAFE_INTEGER / 2) {
        low = high;
        high *= 2;
      }
      while (high - low > 1) {
        const middle = Math.floor((low + high) / 2);
        if (fits(middle)) low = middle;
        else high = middle;
      }
      return low;
    };
    const limit = base === null || run === null ? null : base < 0 ? -1 : lastFit();
    const ceiling = base === null || base < 0 || !count ? null : roundBudget(base / count);
    return {
      ...row,
      issue,
      ceiling,
      balance: balanceAt(count),
      balanceAt,
      limit,
    };
  });
  const maximum =
    !rows.length || projections.some((row) => row.limit === null)
      ? null
      : Math.min(...projections.map((row) => row.limit ?? Infinity));
  return { rows: projections, maximum, columns: chartCounts(count, maximum) };
}

const instant = z.int().min(0).max(8_640_000_000_000_000);
const percent = z.number().min(0).max(100);
const reading = z.object({
  allowance: z.object({
    limitId: z.enum(["codex", "claude"]),
    scope: z.enum(["none", "all", "model:fable", "model:opus", "model:sonnet", "model:haiku"]),
    durationMinutes: z.int().positive(),
  }),
  observedAt: instant.nullable(),
  expiresAt: instant.nullable(),
  resetAt: instant.nullable(),
  freshness: z.enum(["fresh", "stale", "unknown"]),
  availability: z.enum(["answered", "offline", "interrupted"]),
  applicability: z.enum(["applies", "uncertain"]),
  reported: z.boolean(),
  usedPercent: percent.nullable(),
  headroomPercent: percent.nullable(),
  share: z.number().min(0).max(1).nullish(),
  demandPercentPoints: percent.nullable(),
  gaps: z.array(z.string()),
});
const assessment = z.object({
  kind: z.literal("assessment"),
  provider: z.enum(["openai", "anthropic"]),
  assessedAt: instant,
  collection: z.object({ status: z.enum(["collected", "cached"]) }),
  observations: z.array(reading).min(1).max(16),
});

function labelOf({ scope, durationMinutes }: ObservationSummary["allowance"]) {
  const model = scope.split(":")[1];
  const name = model
    ? model.slice(0, 1).toUpperCase() + model.slice(1)
    : scope === "none"
      ? "Codex"
      : "All models";
  if (durationMinutes === 10080) return `${name} weekly`;
  return name + (durationMinutes === 300 ? " · 5h" : ` · ${durationMinutes}m`);
}

export const provisionalHorizon = 90_000;

// Only keep known, displayable fields from the locally selected capacity.assess
// result. Never render the supplied explanation, filename, IDs or unknown keys.
export function parseAssessment(text: string, nowMs: number): Snapshot {
  const data = assessment.parse(JSON.parse(text));
  const codex = data.provider === "openai";
  const labels = new Set<string>();

  const rows = data.observations.map((obs): PlanRow => {
    const { allowance, observedAt, headroomPercent: left, resetAt } = obs;
    const label = labelOf(allowance);
    if (
      labels.has(label) ||
      allowance.limitId !== (codex ? "codex" : "claude") ||
      codex !== (allowance.scope === "none") ||
      (left !== null && obs.usedPercent !== null && round(left + obs.usedPercent) !== 100)
    ) {
      throw new Error("Inconsistent assessment");
    }
    labels.add(label);
    // The planning lifetime depends only on the observation, never on the response's
    // freshness label: a fresh and a stale response for the same observation must
    // parse to the same row, or a re-read would remount the planner and drop edits.
    const expiry = Math.min(
      obs.expiresAt ?? 0,
      (observedAt ?? 0) + provisionalHorizon,
      resetAt ?? Infinity
    );
    // A source calling a reading stale is ordinary aging only when its own lifetime had
    // ended by the time it assessed it. Stale while the lifetime still runs contradicts
    // itself and stays an issue; so does any stale label on a reading marked fresh.
    const agedBySource = obs.freshness === "stale" && (obs.expiresAt ?? 0) <= data.assessedAt;
    let issue: string | undefined;
    if (data.collection.status === "cached" || obs.availability !== "answered" || !obs.reported)
      issue = "Unavailable";
    else if (obs.applicability !== "applies") issue = "Specify model";
    else if (
      observedAt === null ||
      observedAt > data.assessedAt ||
      data.assessedAt > nowMs ||
      (obs.freshness === "stale" && !agedBySource)
    )
      issue = "Unverified time";
    // Aging and a passed reset depend on the clock, so they are derived at render time
    // (`readingIssue`), never stored here.
    else if (
      obs.freshness === "unknown" ||
      left === null ||
      obs.usedPercent === null ||
      obs.gaps.some(
        (gap) =>
          gap !== "missing-demand" &&
          gap !== "unknown-demand" &&
          !(gap === "stale-evidence" && agedBySource)
      )
    )
      issue = "Incomplete";

    return {
      label,
      durationMinutes: allowance.durationMinutes,
      scope: allowance.scope,
      share: obs.share,
      left,
      observedAt,
      resetAt,
      expiresAt: expiry,
      run: obs.demandPercentPoints,
      review: null,
      issue,
    };
  });
  return { source: codex ? "Codex" : "Claude", rows, assessedAt: data.assessedAt };
}

export const resetOptions = {
  unknown: "Unknown",
  later: "Available later",
  expires: "Expires first",
  none: "None left",
} as const;
export type ResetTiming = keyof typeof resetOptions;

type Unknown =
  | "no-share"
  | "times-differ"
  | "renewals-differ"
  | "renewal-passed"
  | "unusable"
  | "contradict";

interface WeeklyPair {
  sharedLeft: number;
  fableLeft: number;
  share: number;
  recovered: number;
  restored: number;
  maxBefore: number;
}

// The two weekly readings one Claude assessment needs before anything can be
// said about Fable under the shared week, or the one reason they can't be used.
// Every answer below is built on these checks, so none has a looser path.
function weeklyPair(rows: PlanRow[], nowMs: number): WeeklyPair | { unknown: Unknown } {
  const weekly = rows.filter((row) => row.durationMinutes === 10080);
  const shared = weekly.find((row) => row.scope === "all");
  const fable = weekly.find((row) => row.scope === "model:fable");
  const pair = [shared, fable];
  if (pair.some((row) => row?.resetAt != null && row.resetAt <= nowMs))
    return { unknown: "renewal-passed" };
  if (
    !shared ||
    !fable ||
    shared.left == null ||
    fable.left == null ||
    readingIssue(shared, nowMs) ||
    readingIssue(fable, nowMs) ||
    shared.observedAt == null ||
    fable.observedAt == null ||
    shared.resetAt == null ||
    fable.resetAt == null
  )
    return { unknown: "unusable" };
  if (!fable.share || fable.share > 1) return { unknown: "no-share" };
  if (shared.observedAt !== fable.observedAt) return { unknown: "times-differ" };
  if (shared.resetAt !== fable.resetAt) return { unknown: "renewals-differ" };
  if (elapsedPercent(shared, nowMs) === null) return { unknown: "unusable" };
  const recovered = round((100 - fable.left) * fable.share);
  const restored = round(shared.left + recovered);
  // The reported Fable use would need more shared use than was reported.
  if (restored > 100) return { unknown: "contradict" };
  const maxBefore = Math.min(fable.left, round(shared.left / fable.share));
  return {
    sharedLeft: shared.left,
    fableLeft: fable.left,
    share: fable.share,
    recovered,
    restored,
    maxBefore,
  };
}

/** Why the usable Fable amount can't be worked out, in the page's words. */
export const fableUnknownReasons: Record<Unknown, string> = {
  "no-share": "no Fable share was reported",
  "times-differ": "the two weekly readings were taken at different times",
  "renewals-differ": "the two weekly limits renew at different times",
  "renewal-passed": "a renewal has passed",
  unusable: "a weekly reading is missing or can’t be used",
  contradict: "the readings contradict each other",
};

/** How much of the Fable balance the shared week allows, before any reset. */
export function fableUsable(rows: PlanRow[], nowMs: number) {
  const pair = weeklyPair(rows, nowMs);
  if ("unknown" in pair) return pair;
  const allowed = round(pair.sharedLeft / pair.share);
  const binds =
    allowed < pair.fableLeft
      ? ("shared" as const)
      : allowed > pair.fableLeft
        ? ("fable" as const)
        : ("both" as const);
  return { usable: roundDown(pair.maxBefore), binds };
}

// The second line of a Fable weekly row with something left. Other rows get none,
// and an empty balance has nothing to overstate.
export function fableNote(row: PlanRow, rows: PlanRow[], nowMs: number) {
  if (row.scope !== "model:fable" || row.durationMinutes !== 10080 || !row.left) return null;
  const answer = fableUsable(rows, nowMs);
  if ("unknown" in answer) return `Usable amount unknown: ${fableUnknownReasons[answer.unknown]}.`;
  const { usable, binds } = answer;
  const weekly = rows.filter((row) => row.durationMinutes === 10080);
  const aged = weekly.some(
    (row) => (row.scope === "all" || row.scope === "model:fable") && isAged(row, nowMs)
  );
  const amount = `${
    (binds === "shared" ? "" : "All ") +
    usable.toLocaleString(undefined, { maximumFractionDigits: 2 })
  }% usable${aged ? " at the last reading" : ""}`;
  const limit = {
    shared: "The shared week is the lower limit.",
    fable: "Fable’s own limit is the lower one.",
    both: "Both limits allow the same amount.",
  }[binds];
  return `${amount}. ${limit}`;
}

// One Claude assessment only. A Fable point consumes its share of a shared
// point. The counterfactual assumes an eligible reset before the regular
// renewal, no other consumption and the December offer's recovery rules.
export function compareReset(rows: PlanRow[], demand: number, timing: ResetTiming, nowMs: number) {
  const pair = weeklyPair(rows, nowMs);
  if ("unknown" in pair || !Number.isFinite(demand) || demand < 0 || demand > 100) return null;
  const { sharedLeft, fableLeft, share, recovered, restored, maxBefore } = pair;
  const extra = round(demand * share);
  const before = { shared: sharedLeft, fable: fableLeft };
  const keep =
    demand <= maxBefore
      ? { shared: round(sharedLeft - extra), fable: round(fableLeft - demand) }
      : null;
  const first =
    timing !== "none" && extra <= restored
      ? { shared: round(restored - extra), fable: round(100 - demand) }
      : null;
  const last =
    keep && (timing === "later" || timing === "unknown") ? { shared: restored, fable: 100 } : null;
  return { before, keep, first, last, recovered, extra, maxBefore, timing, share };
}
