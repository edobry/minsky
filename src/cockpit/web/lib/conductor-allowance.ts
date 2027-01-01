import { fableUsable, isAged, readingIssue, type PlanRow } from "./conductor";

export const WEEK = 10080;
export const FIVE_HOURS = 300;
// The timestamp sets horizontal position only. Keep each window in the same row across columns.
export const windowOrder = [WEEK, FIVE_HOURS] as const;
// The same near-limit boundary as capacity/claude-refresh. That collector imports host code.
export const NEAR_EMPTY = 100 - 95;
const shared = "all";
const fable = "model:fable";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// A live estimate must never round up to another minute of usable time.
export function timeLeft(ms: number) {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 1) return "<1 min";
  if (ms < HOUR) return `${minutes} min`;
  const hours = Math.floor(ms / HOUR);
  if (hours >= 24) return `${Math.floor(hours / 24)}d${hours % 24 ? ` ${hours % 24}h` : ""}`;
  return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
}
export const clockOptions = { hour: "numeric", minute: "2-digit", hourCycle: "h23" } as const;
export const localTime = new Intl.DateTimeFormat(undefined, { weekday: "short", ...clockOptions });
export const localDateTime = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  ...clockOptions,
});

const rateNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const oneJob = rateNumber.format(1);

// The chart and the provider rows must distinguish a small contribution from zero.
export function formatJobRate(value: number) {
  return value > 0 && value < 0.01 ? `<${rateNumber.format(0.01)}` : rateNumber.format(value);
}

export function perHour(value: number) {
  const count = formatJobRate(value);
  return `${count} ${count === oneJob ? "job/h" : "jobs/h"}`;
}

export function percent(left: number) {
  if (left > 0 && left < 0.01) return "<0.01%";
  if (left < 100 && left > 99.99) return ">99.99%";
  return `${left.toLocaleString(undefined, { maximumFractionDigits: 2 })}%`;
}

export function period(row: PlanRow) {
  if (row.durationMinutes === WEEK) return "week";
  if (row.durationMinutes === FIVE_HOURS) return "5-hour limit";
  return `${row.durationMinutes}-minute limit`;
}

export function issueOf(row: PlanRow, nowMs: number) {
  if (row.resetAt != null && row.resetAt <= nowMs) return "Renewal passed";
  return readingIssue(row, nowMs) ?? (row.left === null ? "Not reported" : undefined);
}

// Rank windows by fraction left only to choose the one to show. Their units differ.
// In particular a five-hour percentage cannot be converted to a weekly Fable amount.
export function allowance(rows: PlanRow[], nowMs: number) {
  const valid = rows.filter((row) => !issueOf(row, nowMs));
  const applicable = rows.filter(
    (row) => !row.scope || row.scope === shared || row.scope === "none"
  );
  const comparable = applicable.filter((row) => valid.includes(row));
  const lowest = (a: PlanRow, b: PlanRow) => (a.left ?? Infinity) - (b.left ?? Infinity);
  const current = comparable.filter((row) => !isAged(row, nowMs));
  const lead = current.sort(lowest)[0] ?? comparable.sort(lowest)[0];
  const left = lead?.left ?? null;
  const stale = !!lead && isAged(lead, nowMs);
  const incomplete = !!lead && current.length !== applicable.length;
  const severity =
    stale || left === null
      ? "unknown"
      : left === 0
        ? "empty"
        : left <= NEAR_EMPTY
          ? "low"
          : "normal";
  const fableRows = rows.filter((row) => row.scope === fable || row.scope === shared);
  const weekly = fableRows.filter((row) => row.durationMinutes === WEEK);
  const hasFable = rows.some((row) => row.scope === fable);
  // Keep secondary scarce windows in view. A nonzero short balance cannot
  // establish how much of the weekly ceiling will fit before the next reset.
  const alongside = valid.filter(
    (row) =>
      row !== lead &&
      !isAged(row, nowMs) &&
      (row.scope === shared ||
        (applicable.includes(row) && row.left !== null && row.left <= NEAR_EMPTY) ||
        (hasFable && fableRows.includes(row) && row.durationMinutes !== WEEK))
  );
  const weeklyAmount = fableUsable(weekly, nowMs);
  let note: string | null = null;
  if (hasFable) {
    if (fableRows.some((row) => valid.includes(row) && row.left === 0 && !isAged(row, nowMs))) {
      note = "Fable is paused until renewal";
    } else if (!("unknown" in weeklyAmount) && weekly.some((row) => isAged(row, nowMs))) {
      note = `Last usable Fable ceiling · ${percent(weeklyAmount.usable)} of its week as of ${localDateTime.format(weekly[0]?.observedAt ?? nowMs)}`;
    } else if (
      "unknown" in weeklyAmount ||
      fableRows.some((row) => !valid.includes(row) || isAged(row, nowMs))
    ) {
      note = "Usable Fable allowance unknown";
    } else {
      note = `Fable shares Claude’s limits · up to ${percent(weeklyAmount.usable)} of its own week`;
    }
  }
  return { lead, left, stale, incomplete, severity, note, alongside };
}
