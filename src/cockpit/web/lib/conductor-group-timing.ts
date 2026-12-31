import { z } from "zod";
import type { WorkLane } from "@minsky/shared/work-outlook";
import { isAged, type PlanRow } from "./conductor";
import { issueOf, WEEK, FIVE_HOURS } from "./conductor-allowance";
import { emptySeries } from "./conductor-series";

const instant = z.int().positive().max(8_640_000_000_000_000);
const minute = 60000;
const timing = z.object({
  observedAt: instant,
  models: z.enum(["Gemini", "Claude and GPT"]),
  windows: z
    .array(
      z.object({
        durationMinutes: z.union([z.literal(WEEK), z.literal(FIVE_HOURS)]),
        resetAt: instant.nullable(),
        remainingFraction: z.number().min(0).max(1).nullable(),
        kind: z.enum(["runs-out", "on-pace", "unknown", "used-up"]),
        runsOutAt: instant.nullable(),
        from: instant.nullable(),
        pointsPerHour: z.number().positive().nullable(),
        reason: z
          .enum(["sampling", "no-use", "changed", "no-renewal", "missing", "unverified", "gap"])
          .optional(),
      })
    )
    .length(2),
});
const explanations = {
  sampling: "Collecting comparable readings. A recent rate needs at least 30 minutes.",
  "no-use": "No measured use in this window. Time to empty is unknown.",
  changed: "The allowance changed. Earlier readings no longer apply.",
  "no-renewal": "No renewal time was reported.",
  missing: "The provider did not report this allowance.",
  unverified: "The readings cannot be linked to the same sign-in.",
  gap: "There was a gap in the readings. A new interval has started.",
};
type Window = z.infer<typeof timing>["windows"][number];
function comparable(w: Window, rows: PlanRow[], observedAt: number, now: number) {
  const row = rows.find((r) => r.durationMinutes === w.durationMinutes);
  if (
    !row ||
    row.observedAt !== observedAt ||
    row.resetAt !== w.resetAt ||
    isAged(row, now) ||
    issueOf(row, now) ||
    w.remainingFraction === null ||
    row.left === null ||
    Math.abs(w.remainingFraction * 100 - row.left) > 1e-8
  )
    return false;
  if (w.kind === "unknown" || w.kind === "used-up")
    return w.runsOutAt === null && w.pointsPerHour === null && w.from === null;
  if (
    w.from === null ||
    observedAt - w.from < 30 * minute ||
    observedAt - w.from > 60 * minute ||
    w.pointsPerHour === null ||
    w.resetAt === null ||
    w.remainingFraction === 0 ||
    w.resetAt <= now ||
    w.resetAt - w.from > w.durationMinutes * minute
  )
    return false;
  return w.kind === "on-pace"
    ? w.runsOutAt === null
    : w.runsOutAt !== null && w.runsOutAt > now && w.runsOutAt < w.resetAt;
}

// The shared recommendation has already made its decision. Only add measured
// time for the displayed group, without changing eligibility or preference.
export function groupProjection(lane: WorkLane, rows: PlanRow[], raw: unknown, now: number) {
  if (lane.route !== "gemini" && lane.route !== "other") return;
  const parsed = timing.safeParse(raw).data;
  if (
    !parsed ||
    parsed.observedAt > now ||
    parsed.models !== (lane.route === "gemini" ? "Gemini" : "Claude and GPT")
  )
    return;
  const { windows, observedAt } = parsed;
  if (
    rows.length !== windows.length ||
    new Set(windows.map((w) => w.durationMinutes)).size !== 2 ||
    !windows.every((w) => comparable(w, rows, observedAt, now))
  )
    return;
  const history = windows.map((w) => {
    const series = emptySeries(w.durationMinutes);
    if (w.from !== null && w.pointsPerHour !== null) {
      series.current = { from: w.from, to: observedAt, value: w.pointsPerHour };
      series.rates.push(series.current);
    }
    return series;
  });
  const pending = windows.find((w) => w.kind === "unknown" && w.reason)?.reason;
  const note = pending ? explanations[pending] : undefined;
  if (
    (lane.state !== "available" && lane.state !== "low") ||
    windows.some((w) => w.kind === "unknown" || w.kind === "used-up")
  )
    return { lane, history, note };
  const ends: (Window & { until: number })[] = [];
  for (const w of windows) {
    const until = w.runsOutAt ?? w.resetAt;
    if (until === null) return { lane, history, note };
    ends.push({ ...w, until });
  }
  const first = ends.sort(
    (a, b) =>
      a.until - b.until ||
      Number(b.kind === "runs-out") - Number(a.kind === "runs-out") ||
      b.durationMinutes - a.durationMinutes
  )[0];
  if (!first) return { lane, history, note };
  const projected: WorkLane = {
    ...lane,
    kind: first.kind,
    until: first.until,
    resetAt: first.resetAt,
    durationMinutes: first.durationMinutes,
  };
  return { lane: projected, history, note };
}
