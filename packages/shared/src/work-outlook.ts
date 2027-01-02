/**
 * A common time axis for separate limits. Browser-safe: the readers decide whether
 * a balance is usable. A forecast can rule out a route but never authorize it.
 */
import { LAST_READING_MAX_AGE_MS } from "./constants";

const CODEX = "codex";
const CLAUDE = "claude";
const UNKNOWN = "unknown";
const USED_UP = "used-up";
const RUNS_OUT = "runs-out";
const ON_PACE = "on-pace";
const AVAILABLE = "available";
const SHARED = "shared";
const MODEL = "model";
const PREFERENCE = [CODEX, CLAUDE, "gemini", "other", "grok"] as const;
const MAX_TIME = 8_640_000_000_000_000;
// The private readers accept at most sixteen distinct limits in one coherent frame.
const MAX_WINDOWS = 16;

export type WorkRoute = (typeof PREFERENCE)[number];
interface Window {
  /** Applicable limits for one route. Older shared-only readers omit scope. */
  readonly scope?: typeof SHARED | typeof MODEL;
  readonly durationMinutes: number;
  readonly observedAt: number;
  readonly resetAt: number | null;
  readonly kind: typeof ON_PACE | typeof RUNS_OUT | typeof USED_UP | typeof UNKNOWN;
  readonly runsOutAt: number | null;
}
export interface RouteTiming {
  readonly route: typeof CODEX | typeof CLAUDE;
  readonly assessedAt: number;
  readonly windows: readonly Window[];
}

export interface WorkInput {
  readonly route: WorkRoute;
  readonly state: typeof AVAILABLE | "low" | "empty" | "held" | typeof UNKNOWN;
  readonly timing?: RouteTiming | null;
}

export interface WorkLane {
  readonly route: WorkRoute;
  readonly state: WorkInput["state"];
  readonly kind: Window["kind"];
  /** First projected exhaustion or the first renewal requiring a new assessment. */
  readonly until: number | null;
  readonly resetAt: number | null;
  readonly durationMinutes: number | null;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function instant(value: unknown): value is number {
  return positive(value) && value <= MAX_TIME;
}

function parseWindow(value: unknown, assessedAt: number): Window | null {
  if (!record(value)) return null;
  const { scope, durationMinutes, observedAt, resetAt, kind, runsOutAt } = value;
  if (scope !== undefined && scope !== SHARED && scope !== MODEL) return null;
  const identity: Pick<Window, "scope"> = scope === undefined ? {} : { scope };
  if (
    !positive(durationMinutes) ||
    !instant(observedAt) ||
    observedAt > assessedAt ||
    (resetAt !== null && !instant(resetAt)) ||
    (kind !== UNKNOWN && kind !== USED_UP && kind !== RUNS_OUT && kind !== ON_PACE) ||
    (kind !== UNKNOWN && (resetAt === null || resetAt <= assessedAt))
  )
    return null;
  if (kind === RUNS_OUT) {
    if (
      !instant(runsOutAt) ||
      resetAt === null ||
      runsOutAt <= observedAt ||
      runsOutAt >= resetAt
    ) {
      return null;
    }
    return { ...identity, durationMinutes, observedAt, resetAt, kind, runsOutAt };
  }
  if (runsOutAt !== null) return null;
  return { ...identity, durationMinutes, observedAt, resetAt, kind, runsOutAt };
}

/** A missing or incompatible prediction must never cost the owner a balance. */
export function parseRouteTiming(value: unknown): RouteTiming | null {
  if (!record(value)) return null;
  const { route, assessedAt, windows } = value;
  if (
    (route !== CODEX && route !== CLAUDE) ||
    !instant(assessedAt) ||
    !Array.isArray(windows) ||
    !windows.length ||
    windows.length > MAX_WINDOWS
  )
    return null;

  const parsed: Window[] = [];
  const seen = new Set<string>();
  for (const row of windows) {
    const window = parseWindow(row, assessedAt);
    const first = parsed[0];
    if (!window || (first && first.observedAt !== window.observedAt)) return null;
    const constraint = `${window.scope ?? SHARED}:${window.durationMinutes}`;
    if (seen.has(constraint)) return null;
    seen.add(constraint);
    parsed.push(window);
  }
  return { route, assessedAt, windows: parsed };
}

function unmeasured(route: WorkRoute, state: WorkInput["state"] = UNKNOWN): WorkLane {
  return { route, state, kind: UNKNOWN, until: null, resetAt: null, durationMinutes: null };
}

/** Exhaustion takes priority over a check at renewal. Ties have a stable label. */
function precedes(current: WorkLane, incoming: Window, until: number) {
  if (current.until !== until) return current.until !== null && current.until < until;
  if (current.kind !== incoming.kind) return current.kind === RUNS_OUT;
  return current.durationMinutes !== null && current.durationMinutes < incoming.durationMinutes;
}

function impossibleRenewal(w: Window) {
  return w.resetAt !== null && w.resetAt - w.observedAt > w.durationMinutes * 60_000;
}

function laneFor({ route, state, timing }: WorkInput, nowMs: number): WorkLane {
  const measured = parseRouteTiming(timing);
  if (!measured || measured.route !== route) {
    // An invalid estimate cannot erase a known balance, but a contradictory exhaustion
    // signal for this route must not be turned into a recommendation.
    const disputed =
      timing?.route === route &&
      Array.isArray(timing.windows) &&
      timing.windows.some((w) => w?.kind === USED_UP);
    return unmeasured(route, disputed && state === AVAILABLE ? UNKNOWN : state);
  }
  const { windows, assessedAt } = measured;
  if (assessedAt > nowMs) return unmeasured(route);

  // Confirmed exhaustion survives the forecast's age limit, up to the actual renewal.
  const blocked = windows
    .filter((w) => w.kind === USED_UP && w.resetAt !== null && w.resetAt > nowMs)
    .sort(
      (a, b) => (b.resetAt ?? 0) - (a.resetAt ?? 0) || a.durationMinutes - b.durationMinutes
    )[0];
  if (blocked)
    return {
      route,
      state: "empty",
      kind: USED_UP,
      until: null,
      // A five-hour limit cannot establish a hold date several days away.
      resetAt: impossibleRenewal(blocked) ? null : blocked.resetAt,
      durationMinutes: blocked.durationMinutes,
    };

  // Only low and available balances can support a positive interval on the timeline.
  if (state !== AVAILABLE && state !== "low") return unmeasured(route, state);

  let first: WorkLane | undefined;
  let incomplete = false;
  for (const w of windows) {
    if (
      nowMs - w.observedAt > LAST_READING_MAX_AGE_MS ||
      (w.resetAt !== null && w.resetAt <= nowMs) ||
      (w.runsOutAt !== null && w.runsOutAt <= nowMs)
    ) {
      // A stale or elapsed prediction cannot stand in for a current observation.
      return unmeasured(route);
    }
    if (w.kind === UNKNOWN || impossibleRenewal(w)) {
      incomplete = true;
      continue;
    }
    const until = w.runsOutAt ?? w.resetAt;
    if (until === null) return unmeasured(route, state);
    if (first && precedes(first, w, until)) continue;
    first = {
      route,
      state,
      kind: w.kind,
      until,
      resetAt: w.resetAt,
      durationMinutes: w.durationMinutes,
    };
  }
  return incomplete || !first ? unmeasured(route, state) : first;
}

/** One lane per source. Order of arrival, duplicate inputs and the number of models cannot
 * create headroom. Alternatives assume a compatible assignment and never extend the forecast. */
export function workOutlook(inputs: readonly WorkInput[], nowMs: number) {
  // Older consumers do not request a Grok reading. Keep their coverage denominator intact.
  const routes = PREFERENCE.filter((r) => r !== "grok" || inputs.some((i) => i.route === r));
  const lanes = routes.map((route) => {
    const entries = inputs.filter((input) => input.route === route);
    const entry = entries.length === 1 ? entries[0] : undefined;
    return entry && instant(nowMs) ? laneFor(entry, nowMs) : unmeasured(route);
  });
  // Compare evidence through the first binding limit, never percentages. Stable sort retains
  // preference for ties. Untimed choices follow measured ones without a fabricated duration.
  const available = lanes
    .filter((l) => l.state === AVAILABLE)
    .sort((a, b) => (b.until ?? 0) - (a.until ?? 0))
    .map((l) => l.route);
  return { primary: available[0] ?? null, alternatives: available.slice(1), lanes };
}
