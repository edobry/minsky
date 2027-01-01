import type { AntigravityPlan } from "@minsky/domain/capacity/antigravity";

type Group = AntigravityPlan["groups"][number];
type Duration = 10080 | 300;
type Reason = "sampling" | "no-use" | "changed" | "no-renewal" | "missing" | "unverified" | "gap";
interface WindowTiming {
  durationMinutes: Duration;
  resetAt: number | null;
  remainingFraction: number | null;
  kind: "runs-out" | "on-pace" | "used-up" | "unknown";
  runsOutAt: number | null;
  from: number | null;
  pointsPerHour: number | null;
  reason?: Reason;
}
export interface GroupTiming {
  models: Group["models"];
  observedAt: number;
  windows: WindowTiming[];
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// Match the chart's freshness limit and the normal visible usage read interval.
// Keep at most one historical point per interval, even across many open pages.
const MAX_GAP = 90_000;
const READ_INTERVAL = 30_000;
const WEEK = 10080;
const FIVE_HOURS = 300;

interface Point {
  at: number;
  left: number;
}

interface Series {
  reset: number;
  last: number;
  points: Point[];
}

function date(limit: Group["weekly"]) {
  return limit?.resetsAt ? Date.parse(limit.resetsAt) : null;
}

// A changed weekly boundary in either group invalidates the comparison for
// both. Even a matching pair is insufficient without a stable login marker.
function periods(groups: readonly Group[], now: number): string | null {
  const ends = groups.map((group) => date(group.weekly));
  if (
    ends.length !== 2 ||
    !ends.every((end) => end !== null && end > now && end - now <= WEEK * MINUTE)
  )
    return null;
  return ends.join("/");
}

function measure(
  series: Map<string, Series> | undefined,
  key: string,
  durationMinutes: Duration,
  limit: Group["weekly"],
  now: number,
  boundary: Reason | undefined
): WindowTiming {
  const resetAt = date(limit);
  const remainingFraction = limit?.remainingFraction ?? null;
  const base: WindowTiming = {
    durationMinutes,
    remainingFraction,
    resetAt,
    kind: "unknown",
    from: null,
    pointsPerHour: null,
    runsOutAt: null,
  };

  if (
    !series ||
    remainingFraction === null ||
    resetAt === null ||
    !(resetAt > now && resetAt - now <= durationMinutes * MINUTE) ||
    boundary === "unverified" ||
    remainingFraction === 0
  ) {
    series?.delete(key);
    if (remainingFraction === 0) return { ...base, kind: "used-up" };
    if (remainingFraction === null) return { ...base, reason: "missing" };
    if (resetAt === null) return { ...base, reason: "no-renewal" };
    return { ...base, reason: boundary ?? "changed" };
  }

  const previous = series.get(key);
  // Compare with every observation, including points too close together to
  // keep. An upward correction must never look like spending across a refill.
  if (!previous || previous.reset !== resetAt || remainingFraction > previous.last) {
    series.set(key, {
      reset: resetAt,
      last: remainingFraction,
      points: [{ at: now, left: remainingFraction }],
    });
    return { ...base, reason: boundary ?? (previous ? "changed" : "sampling") };
  }
  previous.last = remainingFraction;
  const points = previous.points.filter((point) => now - point.at <= HOUR);
  const last = points.at(-1);
  if (!last || now - last.at >= READ_INTERVAL) points.push({ at: now, left: remainingFraction });
  previous.points = points;

  const first = points[0];
  if (!first || now - first.at < HOUR / 2) return { ...base, reason: "sampling" };
  const spent = first.left - remainingFraction;
  if (!(spent > 0)) return { ...base, reason: "no-use" };
  const elapsed = now - first.at;
  const pointsPerHour = (100 * spent * HOUR) / elapsed;
  const estimated = now + Math.ceil((remainingFraction * elapsed) / spent);
  if (!(pointsPerHour > 0 && Number.isFinite(pointsPerHour)) || !(estimated > now))
    return { ...base, reason: "no-use" };
  return {
    ...base,
    from: first.at,
    pointsPerHour,
    // A renewal ends the supported interval. It is not an exhaustion.
    kind: estimated < resetAt ? "runs-out" : "on-pace",
    runsOutAt: estimated < resetAt ? estimated : null,
  };
}

/** One meter per owner listener. The wire view contains only rates and their bounds. */
export function createAntigravityTiming() {
  const series = new Map<string, Series>();
  let prior: { at: number; marker: string; weeks: string } | undefined;

  function clear() {
    series.clear();
    prior = undefined;
  }

  function observe(groups: readonly Group[], at: number, marker: string | null) {
    const weeks = periods(groups, at);
    // Keep the timestamp to reject further duplicates. No balance at a repeated
    // or reversed instant may anchor a later comparison.
    const comparable = !prior || at > prior.at ? series : undefined;
    let boundary: Reason | undefined;
    if (!marker || !weeks || !Number.isSafeInteger(at) || at <= 0) {
      clear();
      boundary = "unverified";
    } else {
      if (prior) {
        if (marker !== prior.marker || weeks !== prior.weeks || !comparable) boundary = "changed";
        else if (at - prior.at > MAX_GAP) boundary = "gap";
      }
      // Clear the rate on a clock reversal, but keep the latest instant.
      // Returning to that instant must not seed a new series either.
      const latest = Math.max(at, prior?.at ?? at);
      if (boundary) clear();
      prior = { at: latest, marker, weeks };
    }
    return groups.map(
      ({ models, weekly, fiveHour }): GroupTiming => ({
        models,
        observedAt: at,
        windows: [
          measure(comparable, `${models}-weekly`, WEEK, weekly, at, boundary),
          measure(comparable, `${models}-5h`, FIVE_HOURS, fiveHour, at, boundary),
        ],
      })
    );
  }

  return { observe, clear };
}
