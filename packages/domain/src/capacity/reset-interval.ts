import { LAST_READING_MAX_AGE_MS } from "@minsky/shared/constants";
import type { AllowanceKey } from "./types";
import { parsePlanType } from "./plan-evidence";
import { SAME_RENEWAL_MS, WEEK_MINUTES } from "./reset-use";

/** One authorized Codex reading. The caller supplies the verified binding, never a display name. */
export interface ResetFrame extends Pick<AllowanceKey, "limitId" | "scope"> {
  readonly observedAt: number;
  readonly receivedAt: number;
  readonly accountRef: string;
  readonly plan: string | null;
  readonly durationMinutes: number;
  readonly usedPercent: number | null;
  readonly resetAt: number | null;
  readonly availableResetCredits: number | null;
}

type Unresolved = {
  readonly status: "candidate" | "unknown" | "pending" | "natural" | "credit" | "conflict";
  readonly reason: string;
};

export type ResetInterval =
  | Unresolved
  | {
      readonly status: "observed";
      readonly after: number;
      readonly by: number;
      readonly earlyMs: number;
      readonly lateMs: number;
    };

interface Reading {
  readonly observedAt: number;
  readonly plan: string;
  readonly usedPercent: number;
  readonly resetAt: number;
  readonly availableResetCredits: number;
}

// Allow one percentage point of use before the first sample on the whole-percent meter.
const NEAR_ZERO_PERCENT = 1;
const WEEK_MS = WEEK_MINUTES * 60_000;

const unknown = (reason: string): Unresolved => ({ status: "unknown", reason });
const conflict = (reason: string): Unresolved => ({ status: "conflict", reason });
const candidate = (reason: string): Unresolved => ({ status: "candidate", reason });
const instant = (value: number) => Number.isSafeInteger(value) && value >= 0;

function framePlan(value: string | null) {
  // The live Codex reader can identify promax before the history store recognizes that tier.
  return value === "promax" ? value : parsePlanType(value, "openai");
}

function complete(row: ResetFrame): Reading | null {
  const plan = framePlan(row.plan);
  const { observedAt, usedPercent, resetAt, availableResetCredits } = row;
  if (
    plan === null ||
    usedPercent === null ||
    !Number.isFinite(usedPercent) ||
    usedPercent < 0 ||
    usedPercent > 100 ||
    resetAt === null ||
    !instant(resetAt) ||
    resetAt <= observedAt ||
    availableResetCredits === null ||
    !Number.isSafeInteger(availableResetCredits) ||
    availableResetCredits < 0
  ) {
    return null;
  }
  return { observedAt, plan, usedPercent, resetAt, availableResetCredits };
}

/** Same observation, earliest receipt first. Redeliveries can disagree but cannot corroborate. */
function atInstant(rows: readonly ResetFrame[]): Reading | Unresolved {
  let first: Reading | undefined;
  for (const row of rows) {
    if (!instant(row.observedAt) || !instant(row.receivedAt)) return unknown("Invalid timestamp.");
    if (row.observedAt > row.receivedAt) return conflict("Observation follows its own receipt.");
    const reading = complete(row);
    if (!reading) return unknown("Incomplete weekly reading or unverified plan.");
    if (first) {
      if (
        first.plan !== reading.plan ||
        first.usedPercent !== reading.usedPercent ||
        first.resetAt !== reading.resetAt ||
        first.availableResetCredits !== reading.availableResetCredits
      ) {
        return conflict("Weekly readings disagree at the same instant.");
      }
      continue;
    }
    if (
      row.receivedAt - reading.observedAt > LAST_READING_MAX_AGE_MS ||
      row.receivedAt >= reading.resetAt
    ) {
      return unknown("Weekly reading was stale on receipt.");
    }
    if (reading.resetAt > reading.observedAt + WEEK_MS + SAME_RENEWAL_MS) {
      return conflict("Weekly expiry is more than one period ahead.");
    }
    first = reading;
  }
  return first ?? unknown("No weekly reading.");
}

function discontinuity(before: Reading, after: Reading): Unresolved | null {
  if (before.plan !== after.plan) return conflict("Subscription plan changed.");
  if (after.availableResetCredits !== before.availableResetCredits) {
    return {
      status: "credit",
      reason:
        after.availableResetCredits < before.availableResetCredits
          ? "A saved reset may have been used."
          : "The account gained a saved reset.",
    };
  }
  return null;
}

/** After confirmation, an unavailable field is not a retraction. Still inspect
 * every reported value, including in partial readings and same-time corrections. */
function checkLater(
  rows: readonly ResetFrame[],
  first: Reading,
  previous: Reading
): Reading | Unresolved {
  let seen: number | undefined;
  for (const row of rows) {
    if (!instant(row.observedAt) || !instant(row.receivedAt) || row.observedAt > row.receivedAt) {
      return conflict("Invalid time on a later observation.");
    }
    const { resetAt, usedPercent, availableResetCredits } = row;
    if (
      resetAt !== null &&
      (!instant(resetAt) || Math.abs(resetAt - first.resetAt) > SAME_RENEWAL_MS)
    ) {
      return conflict("A later reading contradicts the new weekly expiry.");
    }
    if (usedPercent !== null) {
      if (
        !Number.isFinite(usedPercent) ||
        usedPercent < previous.usedPercent ||
        usedPercent > 100 ||
        (seen !== undefined && seen !== usedPercent)
      ) {
        return conflict("A later reading contradicts usage in the new week.");
      }
      seen = usedPercent;
    }
    const changed = discontinuity(first, {
      ...first,
      plan: row.plan === null ? first.plan : (framePlan(row.plan) ?? ""),
      availableResetCredits: availableResetCredits ?? first.availableResetCredits,
    });
    if (changed) return changed;
  }
  return { ...previous, usedPercent: seen ?? previous.usedPercent };
}

function confirm(old: Reading, first: Reading, second: Reading, deadline: number): ResetInterval {
  if (old.usedPercent <= NEAR_ZERO_PERCENT || first.usedPercent > NEAR_ZERO_PERCENT) {
    return candidate("The changed weekly expiry lacks a clear fall to near zero.");
  }
  if (
    Math.abs(second.resetAt - first.resetAt) > SAME_RENEWAL_MS ||
    second.usedPercent < first.usedPercent ||
    second.usedPercent >= old.usedPercent
  ) {
    return conflict("The next observation does not corroborate the new week.");
  }
  const after = old.observedAt;
  const by = first.observedAt;
  if (by - after > LAST_READING_MAX_AGE_MS || second.observedAt - by > LAST_READING_MAX_AGE_MS) {
    return candidate("The gap between observations is too long to confirm the change.");
  }
  return { status: "observed", after, by, earlyMs: after - deadline, lateMs: by - deadline };
}

/**
 * Bracket the first change after an announcement as (after, by], in epoch milliseconds.
 * Receipt time controls what was known at the cutoff. Observation time bounds the event.
 * Offsets are signed, so a negative lower and positive upper bound straddle the deadline.
 * This measures an account change only. It neither attributes a cause nor authorizes more work.
 */
export function matchResetInterval(
  rows: readonly ResetFrame[],
  accountRef: string,
  announcedAt: number,
  deadline: number,
  now: number
): ResetInterval {
  if (!accountRef.trim() || ![announcedAt, deadline, now].every(instant)) {
    return unknown("Missing account binding or invalid timing.");
  }
  if (deadline < announcedAt) return conflict("Deadline precedes the announcement.");
  if (now < announcedAt) return unknown("Announcement not yet known.");
  // Apply the receipt cutoff before considering any corrections, even to a known timestamp.
  const eligible = rows
    .filter(
      (row) =>
        row.accountRef === accountRef &&
        row.limitId === "codex" &&
        row.scope === "none" &&
        row.durationMinutes === WEEK_MINUTES &&
        !(row.receivedAt > now || row.observedAt < announcedAt)
    )
    .sort((a, b) => a.observedAt - b.observedAt || a.receivedAt - b.receivedAt);
  const instants = Map.groupBy(eligible, (row) => row.observedAt);

  let old: Reading | undefined;
  let first: Reading | undefined;
  let result: Extract<ResetInterval, { status: "observed" }> | undefined;
  let previous: Reading | undefined;
  for (const group of instants.values()) {
    if (result && first && previous) {
      const checked = checkLater(group, first, previous);
      if ("status" in checked) return checked;
      previous = checked;
      continue;
    }
    const current = atInstant(group);
    if ("status" in current) return current;
    if (!old) {
      old = current;
      continue;
    }
    const changed = discontinuity(first ?? old, current);
    if (changed) return changed;
    if (first) {
      const observation = confirm(old, first, current, deadline);
      if (observation.status !== "observed") return observation;
      result = observation;
      previous = current;
      continue;
    }
    if (current.observedAt >= old.resetAt - SAME_RENEWAL_MS) {
      return { status: "natural", reason: "The prior week was due to renew." };
    }
    const shift = current.resetAt - old.resetAt;
    if (shift < -SAME_RENEWAL_MS) return conflict("Weekly expiry moved backwards.");
    if (shift > SAME_RENEWAL_MS) {
      if (current.resetAt < old.observedAt + WEEK_MS - SAME_RENEWAL_MS) {
        return conflict("The reported new week began before the old reading.");
      }
      first = current;
      continue;
    }
    if (current.usedPercent < old.usedPercent) {
      return candidate("Usage fell without a clearly changed weekly expiry.");
    }
    old = current;
  }
  if (result) return result;
  if (first) return candidate("Awaiting a second observation of the new week.");
  if (!old || now - old.observedAt > LAST_READING_MAX_AGE_MS || now >= old.resetAt) {
    return unknown("No fresh weekly baseline.");
  }
  return now < deadline
    ? { status: "pending", reason: "Awaiting a change to the current week." }
    : unknown("No change confirmed by the deadline.");
}
