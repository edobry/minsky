/** The enrolled notice check also updates the owner's private comparison.
 * There is no second provider poll, worker grant or notification path here. */
import { parseCodexPage } from "@minsky/domain/capacity/codex-observation";
import { NOTICE_OUTBOX_FILE_NAME } from "@minsky/domain/capacity/notice-outbox";
import { HOUR_MS } from "@minsky/domain/capacity/pace-measure";
import { createFilePacePlanStore } from "@minsky/domain/capacity/pace-plan-store";
import { privateSqliteFile } from "@minsky/domain/capacity/private-sqlite-file";
import { accountBindingFor } from "@minsky/domain/capacity/promotions";
import {
  RESET_NOTICE_FRESH_MS,
  type ResetNoticeState,
} from "@minsky/domain/capacity/codex-reset-notice";
import type { ResetBasis } from "@minsky/domain/capacity/service-pace-guide";
import { currentResetOffer } from "@minsky/domain/capacity/reset-trigger";
import { WEEK_MINUTES } from "@minsky/domain/capacity/reset-use";
import { collectNoticeAndPace } from "@minsky/domain/capacity/service-pace-collector";
import { PACE_CHECKPOINT_SCHEMA } from "@minsky/domain/capacity/service-pace-journal";
import { readStoredAccounts } from "@minsky/domain/capacity/service-pace-inputs";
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
  } | null>;
}

async function verifiedControls(job: NoticeJob, owner: string | null) {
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
      !Array.isArray(current.duties)
    )
      return null;
    return current;
  } catch {
    // intentional-swallow: a missing private control source must withhold positive advice.
    return null;
  }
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
    const result = await collectNoticeAndPace({
      ...job,
      readPace: async () => {
        const notice = (await job.announcement?.(job.now)) ?? null;
        const accounts = await readStoredAccounts(job.accounts);
        const controls = await verifiedControls(job, accounts.codex?.owner ?? null);
        return {
          ...accounts,
          codex: accounts.codex
            ? {
                ...accounts.codex,
                holds: controls?.holds ?? ["controls-unverified"],
                controlsExpireAt: controls?.expiresAt,
              }
            : null,
          notice,
          antigravity: null,
          grok: null,
          directions: controls?.directions ?? [],
          duties: controls?.duties ?? [],
        };
      },
      compare: (tick) => {
        if (!db) throw new Error("Private comparison unavailable");
        return checkStoredPace(db, tick);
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
  using db = file.openReadOnly();
  const at = source.now();
  const report = readServicePace(
    db,
    () => ({ program: "codex", subject: owner }),
    () => at
  );
  if (!report || (await source.owner()) !== owner) return null;
  const checkedAt = source.now();
  if (!Number.isSafeInteger(checkedAt) || checkedAt < at) return null;
  if (
    report.windows.some(
      (w) => w.coverage === "current" && (!w.expiresAt || checkedAt >= w.expiresAt)
    )
  )
    return null;
  const weekly = report.windows.filter((w) => w.durationMinutes === WEEK_MINUTES);
  const week = weekly.length === 1 ? weekly[0] : null;
  const work =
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
  return { ...report, checkedAt, work };
}
