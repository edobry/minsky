/** The enrolled notice check also updates the owner's private comparison.
 * There is no second provider poll, worker grant or notification path here. */
import { isDeepStrictEqual } from "node:util";
import type { Database } from "bun:sqlite";
import { CODEX_FRESH_MS } from "@minsky/domain/capacity/reset-meters";
import {
  latestWorkPace,
  workPaceHistory,
  readWorkComparison,
  recordWorkComparison,
  type WorkAssessment,
} from "@minsky/domain/capacity/work-pace-history";
import { workEvidenceSchema } from "@minsky/domain/capacity/work-pace-instruction";
import { codexObservationView, parseCodexPage } from "@minsky/domain/capacity/codex-observation";
import { NOTICE_OUTBOX_FILE_NAME } from "@minsky/domain/capacity/notice-outbox";
import { HOUR_MS } from "@minsky/domain/capacity/pace-measure";
import { createFilePacePlanStore } from "@minsky/domain/capacity/pace-plan-store";
import { privateSqliteFile } from "@minsky/domain/capacity/private-sqlite-file";
import { readPromotionEvents } from "@minsky/domain/capacity/promotion-store";
import { accountBindingFor } from "@minsky/domain/capacity/promotions";
import {
  RESET_NOTICE_FRESH_MS,
  type ResetNoticeState,
} from "@minsky/domain/capacity/codex-reset-notice";
import type { ResetBasis } from "@minsky/domain/capacity/service-pace-guide";
import { currentResetOffer } from "@minsky/domain/capacity/reset-trigger";
import { WEEK_MINUTES } from "@minsky/domain/capacity/reset-use";
import { collectNoticeAndPace } from "@minsky/domain/capacity/service-pace-collector";
import {
  PACE_CHECKPOINT_SCHEMA,
  readPaceCheckpoint,
} from "@minsky/domain/capacity/service-pace-journal";
import { readStoredAccounts } from "@minsky/domain/capacity/service-pace-inputs";
import { evaluatePace } from "@minsky/domain/capacity/service-pace";
import { checksForCodex } from "@minsky/domain/capacity/service-pace-sources";
import { readServicePace } from "@minsky/domain/capacity/service-pace-reader";
import { checkStoredPace, type PaceTick } from "@minsky/domain/capacity/service-pace-tick";
import { localAccount } from "../src/commands/ops/codex-identity";
import { localCache, readPrivateReset, resetBinding } from "../src/commands/ops/reset-store";
import { readResetCache } from "./codex-reset-io";

type Job = Parameters<typeof collectNoticeAndPace>[0];
type Accounts = Parameters<typeof readStoredAccounts>[0];

export async function codexOwner() {
  const account = await localAccount();
  return account ? resetBinding(account) : null;
}

export function savedAccounts(stateDir: string, claudeAccount: () => Promise<string>): Accounts {
  return {
    claudeOwner: async () => accountBindingFor("anthropic", await claudeAccount()),
    codexOwner,
    plans: (owner) => createFilePacePlanStore(stateDir).history(owner),
    promotions: (owner, index) => readPromotionEvents(stateDir, owner, index),
    observations: () => readPrivateReset("observations", parseCodexPage),
  };
}

export async function savedAnnouncement(
  now: number,
  read: () => Promise<ResetNoticeState | null> = () => readResetCache(localCache())
): Promise<ResetBasis | null> {
  try {
    const state = await read();
    if (!state) return null;
    const offer = currentResetOffer(state, now);
    if (offer?.verifiedUntil) {
      return {
        kind: "deadline" as const,
        at: offer.deadline,
        revision: offer.id,
        observedAt: offer.checkedAt,
        expiresAt: offer.verifiedUntil,
      };
    }
    const { cursor, checkedAt, health, reason, notice } = state;
    if (
      health === "stale" ||
      health === "error" ||
      state.failures !== 0 ||
      checkedAt !== state.lastSuccessAt ||
      checkedAt > now ||
      cursor === null ||
      cursor > checkedAt ||
      cursor + RESET_NOTICE_FRESH_MS <= now
    )
      return null;
    const basis = { observedAt: checkedAt, expiresAt: cursor + RESET_NOTICE_FRESH_MS };
    if (health === "unknown" && reason === "no-schedule" && !notice)
      return { ...basis, kind: "none" };
    if (
      !notice ||
      notice.announcedAt > cursor ||
      notice.firstSeenAt > checkedAt ||
      notice.updatedAt > checkedAt ||
      notice.sourceUrl !== `https://x.com/thsottiaux/status/${notice.id}`
    )
      return null;
    if (reason === "cancelled" && notice.status === "cancelled") {
      // The reducer keeps the original promise and links the later cancellation.
      const replacement = notice.supersededBy;
      if (
        replacement !== null &&
        !state.archive.some(
          (row) =>
            row.id === replacement &&
            row.kind === "cancellation" &&
            row.status === "cancelled" &&
            row.announcedAt > notice.announcedAt &&
            row.announcedAt <= cursor &&
            row.firstSeenAt <= checkedAt &&
            row.updatedAt <= checkedAt &&
            row.sourceUrl === `https://x.com/thsottiaux/status/${replacement}`
        )
      )
        return null;
      return { ...basis, kind: "withdrawn", revision: notice.id };
    }
    if (notice.supersededBy !== null) return null;
    if (reason === "withdrawn" && notice.status === "uncertain")
      return { ...basis, kind: "withdrawn", revision: notice.id };
    if (
      reason === "conflict" ||
      reason === "tracker-dispute" ||
      reason === "time-mismatch" ||
      state.corroboration === "disagreed"
    )
      return { ...basis, kind: "disputed", revision: notice.id };
  } catch {
    // intentional-swallow: a private cache failure must not block a weekly comparison.
  }
  // Unavailable does not establish that no announcement exists.
  return null;
}

const checkpointFile = (dir: string) =>
  privateSqliteFile(dir, NOTICE_OUTBOX_FILE_NAME, PACE_CHECKPOINT_SCHEMA);

type ProtectedHost = Parameters<typeof workPaceHistory>[1] & { stateDir: string };

/** Private in-process operations. The host supplies the current decision, never the caller. */
export async function previewWorkPace(host: ProtectedHost) {
  const file = checkpointFile(host.stateDir);
  if (!(await file.exists())) return null;
  using db = file.openReadOnly();
  return workPaceHistory(db, host).preview();
}

export async function confirmWorkPace(host: ProtectedHost, confirmation: string) {
  const file = checkpointFile(host.stateDir);
  if (!(await file.exists())) return { state: "unavailable" } as const;
  using db = file.open();
  return workPaceHistory(db, host).confirm(confirmation);
}

interface NoticeJob extends Pick<Job, "now" | "outbox" | "recent" | "readWeekly"> {
  stateDir: string;
  accounts: Accounts;
  announcement?: typeof savedAnnouncement;
  controls?: () => Promise<{
    owner: string;
    observedAt: number;
    expiresAt: number;
    holds: readonly string[];
    directions: PaceTick["directions"];
    duties: PaceTick["duties"];
    work?: ProtectedHost["current"];
  } | null>;
}

type ControlSource = NonNullable<Awaited<ReturnType<NonNullable<NoticeJob["controls"]>>>>;

async function verifiedControls(
  job: NoticeJob,
  codex: Awaited<ReturnType<typeof readStoredAccounts>>["codex"],
  notice: ResetBasis | null,
  db: Database | null
) {
  const owner = codex?.owner;
  const decision = db && owner ? latestWorkPace(db, owner) : null;
  function hold(reason: WorkAssessment["reason"], source?: ControlSource) {
    return {
      holds: ["controls-unverified", ...(source?.holds ?? [])],
      directions: source?.directions ?? [],
      duties: source?.duties ?? [],
      expiresAt: undefined,
      assessment: decision
        ? {
            revision: decision.summary.revision,
            reason,
            expiresAt: job.now,
            meterUntil: null,
          }
        : null,
    };
  }
  try {
    const current = await job.controls?.();
    if (
      !current ||
      !owner ||
      current.owner !== owner ||
      !Number.isSafeInteger(current.observedAt) ||
      current.observedAt <= 0 ||
      current.observedAt > job.now ||
      !Number.isSafeInteger(current.expiresAt) ||
      current.expiresAt <= job.now ||
      !Array.isArray(current.holds) ||
      !Array.isArray(current.directions) ||
      !Array.isArray(current.duties) ||
      !db ||
      !codex
    )
      return hold("controls-unverified");
    if (!current.work)
      return decision ? hold("controls-unverified", current) : { ...current, assessment: null };
    const proof = workEvidenceSchema.safeParse(current.work());
    if (!decision || !proof.success) return hold("controls-unverified", current);
    const sample = codexObservationView(codex.page, owner, job.now).current;
    const week = sample?.windows.find((w) => w.durationMinutes === WEEK_MINUTES);
    if (!sample?.plan || !week) return hold("observation-changed", current);
    if (decision.resetAt !== week.resetAt) return hold("week-changed", current);
    const { reading, instruction } = proof.data;
    if (decision.until <= job.now || reading.expiresAt <= job.now) return hold("expired", current);
    const short = sample.windows.filter((w) => w.durationMinutes !== WEEK_MINUTES);
    if (
      reading.owner !== owner ||
      reading.resetAt !== week.resetAt ||
      reading.usedPercent !== week.usedPercent ||
      reading.observedAt !== sample.observedAt ||
      reading.receivedAt !== sample.checkedAt ||
      !isDeepStrictEqual(reading.shortWindows, short)
    )
      return hold("observation-changed", current);
    if (
      instruction.target.kind === "estimate" &&
      (!isDeepStrictEqual(proof.data.announcement, notice) ||
        !notice ||
        notice.kind === "withdrawn" ||
        notice.kind === "disputed" ||
        notice.kind === "deadline" ||
        notice.expiresAt <= job.now ||
        (notice.kind === "day" ? notice.revision : null) !== instruction.target.noticeRevision)
    )
      return hold("notice-changed", current);
    const applied = workPaceHistory(db, {
      now: () => job.now,
      current: () => proof.data,
    }).current();
    if (!applied || !isDeepStrictEqual(applied.direction, decision.direction))
      return hold("controls-unverified", current);
    const { direction, holds, evidenceUntil } = applied;
    const existing = current.directions.filter((d) => d.program === "codex");
    if (
      existing.length > 1 ||
      existing.some((d) => !applied.replaces(d) && !isDeepStrictEqual(d, direction))
    ) {
      return hold("controls-unverified", current);
    }
    const expiresAt = Math.min(current.expiresAt, evidenceUntil);
    // Use the journal's reconciliation rules. A lower raw counter cannot undo an
    // exhausted short period, even if the latest protected read agrees with it.
    const prior = readPaceCheckpoint(db)?.comparison.readings;
    const checks = checksForCodex({ ...codex, now: job.now, controlsExpireAt: expiresAt });
    const { windows } = evaluatePace({ now: job.now, checks, prior });
    const stopped =
      windows.some(
        (w) =>
          w.allowance.durationMinutes !== WEEK_MINUTES &&
          (w.coverage !== "current" || w.usedPercent === null || w.usedPercent >= 100)
      ) ||
      prior?.entries.some(
        ({ row, baseline }) =>
          row.program === "codex" &&
          row.subject === owner &&
          row.allowance.durationMinutes !== WEEK_MINUTES &&
          baseline?.usedPercent === 100 &&
          !short.some((w) => w.durationMinutes === row.allowance.durationMinutes)
      );
    return {
      expiresAt,
      duties: current.duties,
      directions: [...current.directions.filter((d) => d.program !== "codex"), direction],
      holds: [...new Set([...current.holds, ...holds, ...(stopped ? ["short-window"] : [])])],
      assessment: {
        revision: direction.revision,
        reason: null,
        expiresAt,
        meterUntil: Math.min(
          reading.expiresAt,
          reading.observedAt + CODEX_FRESH_MS,
          reading.resetAt
        ),
      },
    };
  } catch {
    // intentional-swallow: a missing private control source must withhold positive advice.
    return hold("controls-unverified");
  }
}

function meterIndex(db: Database, now: number) {
  const name = "service-pace:meter-index:v1";
  return {
    now,
    load: () =>
      db.query<{ value: string }, [string]>("SELECT value FROM kept WHERE name=?").get(name)?.value,
    save(value: string) {
      db.query(
        "INSERT INTO kept(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value"
      ).run(name, value);
    },
  };
}

export async function compareOnNoticeTick(job: NoticeJob) {
  const file = checkpointFile(job.stateDir);
  // Opening the outbox itself remains the notice job's responsibility. If the
  // comparison connection fails, existing independent notices must still run.
  const db = await (async () => {
    try {
      return (await file.exists()) ? file.open() : null;
    } catch {
      // intentional-swallow: report incomplete comparison without disclosing the file.
      return null;
    }
  })();
  try {
    let assessment: WorkAssessment | null = null;
    const result = await collectNoticeAndPace({
      ...job,
      readPace: async () => {
        const notice = (await job.announcement?.(job.now)) ?? null;
        const accounts = await readStoredAccounts(
          job.accounts,
          db ? meterIndex(db, job.now) : undefined
        );
        const controls = await verifiedControls(job, accounts.codex, notice, db);
        assessment = controls.assessment;
        return {
          ...accounts,
          codex: accounts.codex
            ? {
                ...accounts.codex,
                holds: controls.holds,
                controlsExpireAt: controls.expiresAt,
              }
            : null,
          notice,
          antigravity: null,
          grok: null,
          directions: controls.directions,
          duties: controls.duties,
        };
      },
      compare: (tick) => {
        if (!db) throw new Error("Private comparison unavailable");
        return recordWorkComparison(db, assessment, () => checkStoredPace(db, tick));
      },
    });
    return result.exit;
  } finally {
    db?.close(false);
  }
}

interface ReportSource {
  stateDir: string;
  owner: Accounts["codexOwner"];
  now: () => number;
}

interface WorkingWindow {
  at: number;
  resetAt: number;
}

function exactUtc(raw: string) {
  const ms = Date.parse(raw);
  return Number.isSafeInteger(ms) && ms > 0 && new Date(ms).toISOString() === raw ? ms : null;
}

export function parseWorkDeadline(values: readonly string[]): WorkingWindow | null {
  const [until, reset] = values;
  if (values.length !== 2 || !until || !reset) return null;
  const at = exactUtc(until);
  const resetAt = exactUtc(reset);
  return at && resetAt && at <= resetAt ? { at, resetAt } : null;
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
