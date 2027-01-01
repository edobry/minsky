import { isDeepStrictEqual } from "node:util";
import { latestWorkPace, readWorkComparison } from "@minsky/domain/capacity/work-pace-history";
import { NOTICE_OUTBOX_FILE_NAME } from "@minsky/domain/capacity/notice-outbox";
import { HOUR_MS } from "@minsky/domain/capacity/pace-measure";
import { privateSqliteFile } from "@minsky/domain/capacity/private-sqlite-file";
import { WEEK_MINUTES } from "@minsky/domain/capacity/reset-use";
import {
  PACE_CHECKPOINT_SCHEMA,
  readPaceCheckpoint,
} from "@minsky/domain/capacity/service-pace-journal";
import { readServicePace } from "@minsky/domain/capacity/service-pace-reader";
import { localAccount } from "./codex-identity";
import { resetBinding } from "./reset-store";

export async function codexOwner() {
  const account = await localAccount();
  return account ? resetBinding(account) : null;
}

const checkpointFile = (dir: string) =>
  privateSqliteFile(dir, NOTICE_OUTBOX_FILE_NAME, PACE_CHECKPOINT_SCHEMA);

interface ReportSource {
  stateDir: string;
  owner: () => Promise<string | null>;
  now: () => number;
}

interface WorkingWindow {
  at: number;
  resetAt: number;
}

/** Preview a working deadline only for the requested signed week. Never record
 * it as a reset, operator instruction, or authority to start work. */
export async function readCodexPaceReport(source: ReportSource, goal?: WorkingWindow) {
  const owner = await source.owner();
  if (!owner || !/^[a-f0-9]{64}$/.test(owner)) return null;
  const file = checkpointFile(source.stateDir);
  if (!(await file.exists())) return null;
  const started = source.now();
  // A newer decision can commit during the identity check. Take the entire synchronous
  // snapshot after the last await, including when the owner stays the same.
  if ((await source.owner()) !== owner) return null;
  using db = file.openReadOnly();
  const at = source.now();
  if (!Number.isSafeInteger(started) || at < started) return null;
  const { report, decision, assessment, compared, row } = db.transaction(() => {
    const report = readServicePace(
      db,
      () => ({ program: "codex", subject: owner }),
      () => at
    );
    const decision = latestWorkPace(db, owner);
    const state = decision && readPaceCheckpoint(db);
    const assessment =
      decision && state && readWorkComparison(db, state.revision, decision.summary.revision);
    const compared =
      decision &&
      state?.comparison.anchors.some(
        (a) =>
          isDeepStrictEqual(a.policy, decision.direction) &&
          !a.window.holds.includes("controls-unverified")
      );
    const row = state?.comparison.readings.entries.find(
      ({ row: r }) =>
        r.program === "codex" && r.subject === owner && r.allowance.durationMinutes === WEEK_MINUTES
    )?.row;
    return { report, decision, assessment, compared, row };
  })();
  if (!report) return null;
  const checkedAt = source.now();
  if (!Number.isSafeInteger(checkedAt) || checkedAt < at) return null;
  const weekly = report.windows.filter((w) => w.durationMinutes === WEEK_MINUTES);
  const week = weekly.length === 1 ? weekly[0] : null;
  function reason() {
    if (!decision || !report) return null;
    if (!assessment || decision.recordedAt > report.recordedAt) return "pending-comparison";
    if (assessment.reason) return assessment.reason;
    if (week?.resetAt != null && decision.resetAt !== week.resetAt) return "week-changed";
    if (checkedAt >= decision.until || checkedAt >= assessment.expiresAt) return "expired";
    if (!week || week.coverage !== "current" || !week.expiresAt || checkedAt >= week.expiresAt)
      return "observation-changed";
    if (!compared || ["unverified", "observe"].includes(week.mode)) return "controls-unverified";
    return null;
  }
  const withdrawalReason = reason();
  const pending = withdrawalReason !== null;
  const instruction = pending ? null : (decision?.summary ?? null);
  if (
    !pending &&
    report.windows.some(
      (w) => w.coverage === "current" && (!w.expiresAt || checkedAt >= w.expiresAt)
    )
  )
    return null;
  // The comparison conservatively uses the shorter of the control and observation leases.
  // Only recover arithmetic for a still-valid meter. Never restore the working direction.
  if (
    pending &&
    assessment?.meterUntil &&
    checkedAt < assessment.meterUntil &&
    week &&
    decision &&
    row?.coverage === "current" &&
    row.usedPercent !== null &&
    row.observedAt === week.observedAt &&
    row.resetAt === decision.resetAt &&
    week.resetAt === decision.resetAt &&
    checkedAt < decision.resetAt
  ) {
    const balance = 100 - row.usedPercent;
    const { reservePoints, stopLinePercent } = decision.direction;
    const remaining = Math.max(0, Math.min(100 - reservePoints, stopLinePercent) - row.usedPercent);
    week.coverage = "current";
    week.expiresAt = assessment.meterUntil;
    week.balancePoints = balance;
    week.remaining = remaining;
    week.ordinaryPerHour = (remaining * HOUR_MS) / (decision.resetAt - at);
  }
  const work =
    !pending &&
    goal &&
    week?.resetAt === goal.resetAt &&
    week.coverage === "current" &&
    week.expiresAt !== null &&
    checkedAt < week.expiresAt &&
    week.remaining !== null &&
    week.mode === "available" &&
    Number.isSafeInteger(goal.at) &&
    goal.at > checkedAt &&
    goal.at <= goal.resetAt
      ? { until: goal.at, pointsPerHour: (week.remaining * HOUR_MS) / (goal.at - checkedAt) }
      : null;
  if (pending) {
    if (!report.coverage.manual.includes("direction")) report.coverage.manual.push("direction");
    for (const window of report.windows) {
      if (window.basis === "work-deadline" || window.basis === "operator-estimate") {
        window.basis = "renewal";
        window.until = window.resetAt;
      }
      if (window.mode === "paused") continue;
      window.mode = "held";
      window.pointsPerHour = 0;
      window.band = null;
    }
  }
  return { ...report, calculatedAt: at, checkedAt, work, instruction, withdrawalReason };
}
