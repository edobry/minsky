/** The enrolled notice check also updates the owner's private comparison.
 * There is no second provider poll, worker grant or notification path here. */
import { parseCodexPage } from "@minsky/domain/capacity/codex-observation";
import { NOTICE_OUTBOX_FILE_NAME } from "@minsky/domain/capacity/notice-outbox";
import { HOUR_MS } from "@minsky/domain/capacity/pace-measure";
import { createFilePacePlanStore } from "@minsky/domain/capacity/pace-plan-store";
import { privateSqliteFile } from "@minsky/domain/capacity/private-sqlite-file";
import { accountBindingFor } from "@minsky/domain/capacity/promotions";
import { currentResetOffer } from "@minsky/domain/capacity/reset-trigger";
import { WEEK_MINUTES } from "@minsky/domain/capacity/reset-use";
import { collectNoticeAndPace } from "@minsky/domain/capacity/service-pace-collector";
import { PACE_CHECKPOINT_SCHEMA } from "@minsky/domain/capacity/service-pace-journal";
import { readStoredAccounts } from "@minsky/domain/capacity/service-pace-inputs";
import { readServicePace } from "@minsky/domain/capacity/service-pace-reader";
import { checkStoredPace } from "@minsky/domain/capacity/service-pace-tick";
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

export async function savedAnnouncement(now: number) {
  try {
    const offer = currentResetOffer(await readResetCache(localCache()), now);
    if (offer?.verifiedUntil) {
      return {
        kind: "deadline" as const,
        at: offer.deadline,
        revision: offer.id,
        observedAt: offer.checkedAt,
        expiresAt: offer.verifiedUntil,
      };
    }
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
        return {
          ...accounts,
          notice,
          antigravity: null,
          grok: null,
          directions: [],
          duties: [],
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
