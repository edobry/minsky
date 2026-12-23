/**
 * `wake_pending` retention sweep (mt#4537).
 *
 * Nothing deleted from this table until this module existed, so rows accumulated
 * forever — drained and undrained alike. The interesting part is WHICH rows are safe
 * to delete, because the two states have opposite hazards and the obvious policy
 * ("delete old delivered rows") bounds almost nothing.
 *
 * ## Measured, 2026-08-25 (prod)
 *
 * 12 rows total: **1 drained, 11 undrained**. Of the 11, nine address a workspace
 * session that no longer exists and one names an ask that no longer exists. So a
 * drained-only policy would have deleted a single row and left the backlog untouched.
 * The population splits by DELIVERABILITY, not by drain state.
 *
 * ## Covers
 *
 * - **Delivered rows past the retention window.** A drained row has done its job; it
 *   is kept only as long as the one consumer that reads it can still ask about it
 *   (below).
 * - **Undrained rows whose ADDRESSEE no longer exists** — a session-keyed row whose
 *   `parent_session_id` matches no `sessions` row, or any row whose `ask_id` matches no
 *   `asks` row. Neither can ever be delivered: the session-keyed drain resolves its key
 *   through the session record, and a wake for a deleted ask has nothing to announce.
 * - **Records of a standstill that is over** (mt#6195) — a `main-goal:` row whose goal is
 *   closed, unmarked or gone, or that a later row of the same goal has replaced. See "The
 *   one row kind that age never removes" below.
 *
 * ## Does NOT cover
 *
 * - **A record of a standstill, for its age.** Delivered or not, it is the only record that
 *   a chat was told, and a standstill can outlast any window.
 * - **A record of a standstill whose goal moved and has not stood still since.** It stays
 *   until the goal is closed, unmarked or told again: at most one such row per marked goal.
 * - **Undrained rows with a live addressee, at any age.** These are undelivered wakes,
 *   and deleting one is precisely the loss mt#4517 just closed. Age is not evidence of
 *   undeliverability — an ask answered while its agent was idle is exactly the case the
 *   table exists for.
 * - **Undrained rows whose ask is CLOSED.** Considered and deliberately excluded: an
 *   ask reaching `closed` does not mean the agent that filed it ever saw the answer, so
 *   deleting on that signal would drop the delivery for the reader who most needs it.
 *   It would have caught four more of the twelve measured rows; that is not worth the
 *   class of loss it admits.
 * - **Agent-keyed undrained rows whose CONVERSATION is gone.** There is no registry of
 *   live conversations to check against, so undeliverability is not decidable here. If
 *   one ever exists, this is the predicate to extend.
 * - **Table bloat from a future high-arrival-rate producer.** At ~1 row/day the window
 *   below is generous. A producer that changes the arrival rate by orders of magnitude
 *   should revisit it rather than assume it still holds.
 *
 * ## Why 8 days, and why it is not a round number
 *
 * A drained row is not inert: it is the ONLY thing suppressing the prompt-seam
 * announcement for an ask the tool seam already delivered. `selectSettledAsks`
 * (`.minsky/hooks/inject-ask-responses.ts`) checks its own local watermark first and
 * `wakeDeliveredAt` second, and on the `wakeDeliveredAt` path it deliberately does NOT
 * record a watermark of its own — so deleting the row while the ask is still tracked
 * re-announces an answer the agent already received.
 *
 * The bound therefore comes from that consumer's declared maximum, not from this
 * table's arrival cadence (12 rows in 11 days grounds nothing).
 * `ask-conversation-map.ts` declares `ENTRY_MAX_AGE_MS` = 7 days, and as of mt#4541
 * that ceiling is ENFORCED on the read path as well as the write path — an entry past 7
 * days is not returned by `readAskConversationMap`, so the ask is no longer tracked and
 * there is nothing left to re-announce.
 *
 * **This window was 14 days until mt#4541, and the extra 7 bought exactly one thing:
 * the gap between a declared ceiling and an unenforced one.** `pruneEntries` ran only
 * from `recordAskConversation`, so a machine that stopped filing asks kept entries
 * indefinitely and the 7-day number bounded nothing. With the read path filtering, the
 * doubling has no remaining job.
 *
 * The 1 day that remains is margin for CLOCK SKEW, and that is the only thing it needs
 * to cover. The two timestamps come from different clocks: `recordedAt` is stamped by
 * the hook process on the local host, `drained_at` by Postgres. Within a single clock
 * the bound is already safe at zero margin — `drained_at` is always at or after the
 * attribution that produced it, so a row deleted at `drained_at + 7d` corresponds to an
 * attribution at least 7 days old, already dropped by the reader. NTP-bounded skew
 * between a laptop and hosted Postgres is seconds; a day covers it with several orders
 * of magnitude to spare, and it also absorbs the sweep's own 6-hour interval
 * (`WAKE_PENDING_RETENTION_SWEEP_INTERVAL_MS`) many times over — though that interval
 * only ever DELAYS a deletion, never advances one, so it is not a hazard this margin is
 * actually needed for.
 *
 * Measured against `drained_at`, not `emitted_at`: delivery is always at or after the
 * ask's attribution, so the later timestamp is the conservative one.
 *
 * ## Why undeliverable rows have no age floor
 *
 * A grace period would be a number with nothing behind it. A `sessions` row is only
 * ever absent because session cleanup removed it — it is never absent-then-present, so
 * there is no window in which a live addressee looks dead. The producer writes
 * `parent_session_id` from an ask that already carried it, which required the session
 * to exist.
 *
 * ## The one row kind that age never removes
 *
 * A message that a chat's main goal stands still (mt#6195) is also the only record that the
 * chat was told. The check of main goals tells a chat once per standstill and reads that from
 * this row, and a standstill has no upper bound: a goal can stand still for weeks. Removed by
 * age, delivered or not, the row would make the next look tell the chat a second time and
 * take the goal's line off the principal's list for two hours, although nothing moved. So
 * neither age-based delete touches these rows, and "its ask does not exist" does not either:
 * no ask stands behind them, which is true of every such row and says nothing.
 *
 * Such a row is removed when its standstill is over, as far as this table and `tasks` can
 * show it ({@link endedStandstillRows}):
 *
 * - **the mark is gone:** the goal is closed, no longer carries a `main-goal:` tag, or does
 *   not exist;
 * - **the goal was told again later:** a newer row of the same goal exists. That happens when
 *   the goal moved and stood still anew, or when its mark went to another chat that has been
 *   told since. Either way the older row is no longer the record of the current standstill
 *   for the chat that carries the mark.
 *
 * Both are sufficient signs, not the whole truth: a goal that moved and never stood still
 * again keeps its last row until it is closed or unmarked. That is one row per marked goal,
 * and a row that stays too long is read by nobody, while a row removed too early repeats a
 * message. What "moved" means is decided by the look, which reads workers, workspaces and
 * pull requests; this sweep does not repeat that reading.
 *
 * ## Invocation path
 *
 * `startWakePendingRetentionSweeper` (`src/cockpit/wake-pending-retention-sweeper.ts` —
 * the docblock said `sweepers.ts` until mt#4541; that is the sibling registry module,
 * not this sweeper's home) registers this on the
 * cockpit daemon's sweep registry, started from `src/commands/cockpit/start-command.ts`.
 * It reports a real {@link SweepTickResult} rather than a blanket success, per mt#4412.
 *
 * @see mt#4537 — this task
 * @see mt#4517 — the claim/release split that makes `drained_at` mean "rendered"
 * @see mt#4541 — the delivery-model gap split out of this task
 */

import { and, isNotNull, isNull, lt, notExists, or, sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import { wakePendingTable } from "../storage/schemas/wake-pending-schema";
import { postgresSessions } from "../storage/schemas/session-schema";
import { asksTable } from "../storage/schemas/ask-schema";
import { TERMINAL_TASK_STATUS_VALUES } from "../tasks/workflows";

/**
 * How long a DELIVERED row is kept. See the module docblock for the derivation — this is
 * the attribution window's now-ENFORCED ceiling (7 days) plus a day of clock-skew margin,
 * not a round number. It was this ceiling DOUBLED until mt#4541 made the ceiling real.
 */
export const WAKE_PENDING_DELIVERED_RETENTION_MS = 8 * 24 * 60 * 60 * 1000;

/**
 * Keys of rows that no ask stands behind (mt#6195): the message that a chat's main goal
 * stands still. The key is `main-goal:<task>:<since>:<conversation>` and is written by
 * `watch/standing-goals-store.ts`. Such a row is also the record that the chat was told, so it
 * is removed neither for its age nor for "its ask does not exist", only when its standstill is
 * over ({@link endedStandstillRows}).
 */
export const ASKLESS_KEY_PATTERN = "main-goal:%";

/** The tag that marks a task as a chat's main goal, as it stands in the stored list of tags. */
const MAIN_GOAL_TAG_PATTERN = '%"main-goal:%';

function isStandstillRecord(): SQL {
  return sql`${wakePendingTable.askId} like ${ASKLESS_KEY_PATTERN}`;
}

/** The delivered rows a sweep removes for their age: all but the records of a standstill. */
export function deliveredRowsPastWindow(cutoff: Date): SQL {
  const where = and(
    isNotNull(wakePendingTable.drainedAt),
    lt(wakePendingTable.drainedAt, cutoff),
    sql`not (${isStandstillRecord()})`
  );
  if (!where) throw new Error("no condition for the delivered rows");
  return where;
}

/**
 * The records of a standstill that is over, delivered or not: the goal is closed, unmarked or
 * gone, or a later record of the same goal exists. The goal is the second part of the key.
 * Age plays no part. See the module docblock, "The one row kind that age never removes".
 */
export function endedStandstillRows(): SQL {
  const goal = sql`split_part(${wakePendingTable.askId}, ':', 2)`;
  const closed = sql.join(
    TERMINAL_TASK_STATUS_VALUES.map((status) => sql`${status}`),
    sql`, `
  );
  return sql`${isStandstillRecord()} and (
    not exists (
      select 1 from tasks marked
      where marked.id = ${goal}
        and marked.status::text not in (${closed})
        and marked.tags like ${MAIN_GOAL_TAG_PATTERN})
    or exists (
      select 1 from wake_pending newer
      where newer.ask_id like ${ASKLESS_KEY_PATTERN}
        and split_part(newer.ask_id, ':', 2) = ${goal}
        and newer.ask_id <> ${wakePendingTable.askId}
        and newer.emitted_at > ${wakePendingTable.emittedAt}))`;
}

/**
 * The undelivered rows a sweep removes: those whose session or ask is gone. A record of a
 * standstill has no ask behind it and is never among them.
 */
export function undeliverableRows(db: Pick<PostgresJsDatabase, "select">): SQL {
  const askless = isStandstillRecord();
  // `${asksTable.id}::text`, not a cast of `ask_id` to uuid. `wake_pending.ask_id` is
  // plain unconstrained text by design (ADR-029 records it as the sole such ref to an
  // ask id), so it may hold a value that is not a uuid at all — one such row exists in
  // production. Casting THAT side would raise `invalid input syntax for type uuid` and
  // take the whole sweep down; casting the uuid side to text cannot fail. Same
  // direction as the cockpit's own subquery in `ask-state-cache.ts`.
  const where = and(
    isNull(wakePendingTable.drainedAt),
    or(
      and(
        isNotNull(wakePendingTable.parentSessionId),
        notExists(
          db
            .select({ present: sql`1` })
            .from(postgresSessions)
            .where(sql`${postgresSessions.sessionId} = ${wakePendingTable.parentSessionId}`)
        )
      ),
      and(
        sql`not (${askless})`,
        notExists(
          db
            .select({ present: sql`1` })
            .from(asksTable)
            .where(sql`${asksTable.id}::text = ${wakePendingTable.askId}`)
        )
      )
    )
  );
  if (!where) throw new Error("no condition for the undeliverable rows");
  return where;
}

/** What one sweep pass removed, split by the predicate that removed it. */
export interface WakePendingRetentionResult {
  /** Delivered rows older than the retention window. */
  deletedDelivered: number;
  /** Undelivered rows whose addressee no longer exists. */
  deletedUndeliverable: number;
  /** Records that a chat was told its main goal stands still, whose standstill is over. */
  deletedEndedStandstills: number;
}

/** Options accepted by {@link runWakePendingRetentionSweep}. */
export interface WakePendingRetentionOptions {
  /** Injected clock. Defaults to now; tests pass a fixed instant. */
  now?: Date;
  /** Override the delivered-row window. Defaults to {@link WAKE_PENDING_DELIVERED_RETENTION_MS}. */
  retentionMs?: number;
}

/**
 * Run one retention pass. Three statements, deliberately not one:
 *
 * The predicates are disjoint by construction (`drained_at IS NOT NULL` vs `IS NULL`, and
 * the records of a standstill apart from both), so a single `OR`'d DELETE would return one
 * total and lose the split. The counts answer different questions — a rising
 * `deletedUndeliverable` means wakes are being addressed to sessions that die before
 * draining, which is a delivery problem, not hygiene — and collapsing them would hide
 * exactly the signal worth watching.
 *
 * Throws on a failed statement rather than swallowing: the caller is a sweep tick that
 * owns the fail-open policy and has to report `ok: false`, which it cannot do if the
 * failure is hidden here.
 */
export async function runWakePendingRetentionSweep(
  db: PostgresJsDatabase,
  options: WakePendingRetentionOptions = {}
): Promise<WakePendingRetentionResult> {
  const now = options.now ?? new Date();
  const retentionMs = options.retentionMs ?? WAKE_PENDING_DELIVERED_RETENTION_MS;
  const cutoff = new Date(now.getTime() - retentionMs);

  const delivered = await db
    .delete(wakePendingTable)
    .where(deliveredRowsPastWindow(cutoff))
    .returning({ id: wakePendingTable.id });

  const undeliverable = await db
    .delete(wakePendingTable)
    .where(undeliverableRows(db))
    .returning({ id: wakePendingTable.id });

  const endedStandstills = await db
    .delete(wakePendingTable)
    .where(endedStandstillRows())
    .returning({ id: wakePendingTable.id });

  return {
    deletedDelivered: delivered.length,
    deletedUndeliverable: undeliverable.length,
    deletedEndedStandstills: endedStandstills.length,
  };
}
