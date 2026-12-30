#!/usr/bin/env bun
/**
 * Decides which plan notices are true now and files them in the local outbox (mt#6091). The Ops
 * loop `capacity-notices` runs it every minute and sends what it filed. It sends nothing, asks
 * no provider anything and only reads the database, the tick file and the recorded resets.
 *
 * It reads the local tick file first and connects to the database only when a Claude reading was
 * stored since its last read, or that read is five minutes old. So a used reset is filed within a
 * minute of its reading, for the chats that wait for it, at the database load of one check in five
 * minutes. Each read also leaves the newest levels in the outbox for those chats.
 *
 * `--replay <dir>` runs the same code over the stored days as if it had run every minute, with
 * an outbox in that directory and every message counted as delivered. It prints when each notice
 * would have come; the texts, which hold real balances, go only to the directory. With a third
 * argument it reads the tick file and the recorded resets from that folder, so it can run over
 * copies and leave the real state folder alone.
 */
import { Database } from "bun:sqlite";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isIdentity } from "../packages/domain/src/capacity/collector";
import { defaultCapacityStateDir, nodeLocalFs } from "../packages/domain/src/capacity/live";
import { createClaudeConfigReader } from "../packages/domain/src/capacity/local-sources";
import {
  NOTICE_OUTBOX_FILE_NAME,
  openNoticeOutbox,
} from "../packages/domain/src/capacity/notice-outbox";
import {
  databaseReadDue,
  decideNotices,
  fallsNeededSince,
  newestLevels,
  STOPPED_TICKS,
  type ClaudeTick,
  type NoticeInput,
} from "../packages/domain/src/capacity/plan-notices";
import { createFilePromotionStore } from "../packages/domain/src/capacity/promotion-store";
import {
  accountBindingFor,
  evaluatePromotions,
  foldPromotions,
  type PromotionEvent,
} from "../packages/domain/src/capacity/promotions";
import {
  readWeeklyReadings,
  withRecentHistory,
  type RecentReading,
  type RecentSql,
} from "../packages/domain/src/capacity/recent-history";
import { readWeekFalls } from "../packages/domain/src/capacity/reset-falls";
import { countingSince } from "../packages/domain/src/capacity/reset-strategy";
import type { WeekReading } from "../packages/domain/src/capacity/reset-use";
import { resolveClaudeJsonPath } from "../packages/domain/src/mcp/claude-code-paths";

import { compareOnNoticeTick, savedAccounts, savedAnnouncement } from "./notice-pace";

const PROVIDER = "anthropic";
const STEP_MS = 60_000;
const DAY_MS = 86_400_000;
/** One week and a day, so the week before the current one is always in sight. */
const LOOK_BACK_MS = 8 * DAY_MS;
/** One day more than the limit: a stoppage found later than that is too old to send. */
const TICK_LIMIT = 1_440 + STOPPED_TICKS;
const CONFIG_READ_MS = 3_000;
/** A database can accept the connection and never answer; its driver does not give up on that. */
const DATABASE_MS = 12_000;
const SQLITE_WAIT_MS = 2_000;

/** What the sources held, before it is cut to one moment. Null = that source was unreadable. */
interface Sources {
  readonly owner: string | null;
  readonly ticks: readonly ClaudeTick[] | null;
  readonly weekly: {
    readonly readings: readonly RecentReading[];
    readonly fableShare: number | null;
    readonly falls: readonly WeekReading[] | null;
  } | null;
  readonly promotions: readonly PromotionEvent[] | null;
}

async function claudeAccount(): Promise<string> {
  const reader = createClaudeConfigReader({ configPath: resolveClaudeJsonPath(), fs: nodeLocalFs });
  const { accountUuid } = await reader.read(AbortSignal.timeout(CONFIG_READ_MS));
  if (!isIdentity(accountUuid)) throw new Error("no signed-in account");
  return accountUuid.toLowerCase();
}

function readTicks(stateDir: string, limit: number): ClaudeTick[] {
  const db = new Database(join(stateDir, "sampler-health.sqlite"), { readonly: true });
  try {
    db.run(`PRAGMA busy_timeout = ${SQLITE_WAIT_MS}`);
    return db
      .query<
        ClaudeTick,
        [number]
      >("SELECT at_ms AS at, claude AS outcome FROM ticks ORDER BY rowid DESC LIMIT ?")
      .all(limit)
      .reverse();
  } finally {
    db.close(false);
  }
}

/** The weekly readings themselves carry no share. */
async function readFableShare(sql: RecentSql, account: string): Promise<number | null> {
  const [row] = await sql`select h.share
    from public.capacity_accounts a
    join public.capacity_subscriptions s on s.account_id = a.id and s.provider = a.provider
    join public.capacity_quota_history h on h.subscription_id = s.id and h.provider = a.provider
    where a.provider = ${PROVIDER} and a.native_id = ${account}::uuid
      and h.duration_minutes = 10080 and h.scope = 'model:fable'
    order by h.observed_at_ms desc limit 1`;
  return typeof row?.share === "number" ? row.share : null;
}

async function readWeekly(
  sql: RecentSql,
  account: string,
  now: number,
  fallsSince: (readings: readonly RecentReading[]) => number | null
) {
  const untilMs = now + 1;
  const range = { sinceMs: now - LOOK_BACK_MS, untilMs };
  const readings = await readWeeklyReadings(sql, PROVIDER, account, range);
  if (readings === null) return null;
  const sinceMs = fallsSince(readings);
  return {
    readings,
    fableShare: await readFableShare(sql, account),
    falls: sinceMs === null ? [] : await readWeekFalls(sql, account, { sinceMs, untilMs }),
  };
}

async function orNull<T>(read: () => T | Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    // intentional-swallow: errors can carry paths or credentials. Null marks the check incomplete.
    return null;
  }
}

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  const late = Bun.sleep(ms).then(() => {
    throw new Error("no answer in time");
  });
  return Promise.race([work, late]);
}

const grantsAt = (promotions: readonly PromotionEvent[], now: number) =>
  evaluatePromotions(foldPromotions(promotions.filter((e) => e.appliedAt <= now)), {
    now,
    nextRenewalAt: null,
  }).grants;

/** `whole` = every stored tick and fall, for the replay. */
async function readSources(
  now: number,
  whole: boolean,
  stateDir = defaultCapacityStateDir()
): Promise<Sources> {
  const ticks = await orNull(() =>
    readTicks(stateDir, whole ? Number.MAX_SAFE_INTEGER : TICK_LIMIT)
  );
  const account = await orNull(claudeAccount);
  if (account === null) return { owner: null, ticks, weekly: null, promotions: null };
  const promotions = await orNull(() =>
    createFilePromotionStore(stateDir).events(accountBindingFor(PROVIDER, account))
  );
  const grants = grantsAt(promotions ?? [], now);
  const fallsSince = (readings: readonly RecentReading[]) =>
    whole ? countingSince(grants) : fallsNeededSince(readings, grants, now);
  const weekly = await orNull(() =>
    within(
      DATABASE_MS,
      withRecentHistory((sql) => readWeekly(sql, account, now, fallsSince))
    )
  );
  return { owner: accountBindingFor(PROVIDER, account), ticks, weekly, promotions };
}

/** What a check at `now` would have been given: nothing that was stored later. */
function inputAt(sources: Sources, now: number): NoticeInput {
  const { ticks, weekly, promotions } = sources;
  const stored = (r: RecentReading) =>
    r.observedAt <= now && (r.receivedAt === Infinity || (r.receivedAt ?? 0) <= now);
  return {
    now,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    ticks: ticks && ticks.filter((t) => t.at <= now).slice(-TICK_LIMIT),
    readings: weekly && weekly.readings.filter(stored),
    fableShare: weekly?.fableShare ?? null,
    falls: weekly?.falls?.filter((r) => (r.observedAt ?? 0) <= now) ?? null,
    grants: promotions && grantsAt(promotions, now),
  };
}

async function check(): Promise<number> {
  const { holdOpsLock } = await import("./capacity-ops-lock");
  holdOpsLock("notices");
  const now = Date.now();
  const stateDir = defaultCapacityStateDir();
  const outbox = await openNoticeOutbox(stateDir);
  try {
    const recent = await orNull(() => readTicks(stateDir, 2 * STOPPED_TICKS));
    return await compareOnNoticeTick({
      stateDir,
      now,
      recent,
      outbox,
      accounts: savedAccounts(stateDir, claudeAccount),
      announcement: savedAnnouncement,
      readWeekly: async () => {
        const sources = await readSources(now, false, stateDir);
        return { owner: sources.owner, input: inputAt(sources, now) };
      },
    });
  } finally {
    outbox.close();
  }
}

async function replay(dir: string, from?: string): Promise<number> {
  if (resolve(dir) === defaultCapacityStateDir()) throw new Error("not into the real state folder");
  if (existsSync(join(dir, NOTICE_OUTBOX_FILE_NAME))) throw new Error("use an empty directory");
  const end = Date.now();
  const sources = await readSources(end, true, from && resolve(from));
  const start = sources.weekly?.readings[0]?.observedAt;
  if (start === undefined) throw new Error("no stored readings");
  const outbox = await openNoticeOutbox(dir);
  let checks = 0;
  let incomplete = 0;
  try {
    let lastReadAt: number | null = null;
    for (let now = start; now <= end; now += STEP_MS) {
      const input = inputAt(sources, now);
      if (!databaseReadDue(input.ticks, lastReadAt, now)) continue;
      lastReadAt = now;
      const decision = decideNotices(input);
      const levels = newestLevels(input.readings ?? [], now);
      if (levels !== null) outbox.noteLevels(levels);
      checks++;
      if (decision.incomplete) incomplete++;
      outbox.record(decision, now);
      for (let next = outbox.claim(now); next !== null; next = outbox.claim(now)) {
        outbox.settle(next.key, "sent");
      }
    }
    const notices = outbox.since(0);
    writeFileSync(join(dir, "replay.json"), JSON.stringify(notices, null, 2), { mode: 0o600 });
    console.log(`${checks} checks, ${incomplete} incomplete, ${notices.length} notices`);
    for (const { decidedAt, kind, ring, outcome } of notices) {
      const sound = ring ? "rings" : "silent";
      console.log(`${new Date(decidedAt).toLocaleString("en-US")}  ${kind}  ${sound}  ${outcome}`);
    }
  } finally {
    outbox.close();
  }
  return 0;
}

const [mode, dir, from] = process.argv.slice(2);
let run: () => Promise<number>;
if (mode === "--replay" && dir) run = () => replay(dir, from);
else if (mode === undefined && process.env.CAPACITY_OPS === "1") run = check;
else {
  console.error(
    "Ops runs this. By hand: bun scripts/notice-capacity.ts --replay <empty directory> [<copies>]"
  );
  process.exit(2);
}
process.once("disconnect", () => process.exit(1));
const { log } = await import("@minsky/shared/logger");
log._internal.programLogger.silent = true;
log._internal.agentLogger.silent = true;
try {
  process.exit(await run());
} catch (error) {
  // A scheduled run has no output; by hand the cause is worth seeing, but only its own words.
  const own = error instanceof Error && mode === "--replay" ? error.message : "check failed";
  console.error(own);
  process.exit(1);
}
