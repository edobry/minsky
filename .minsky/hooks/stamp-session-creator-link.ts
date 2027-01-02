#!/usr/bin/env bun
// PostToolUse hook — record which CONVERSATION created a workspace session (mt#3120).
//
// `minsky_session_links` had writers for the daemon-launched case (`driven_spawn`,
// mt#2752) and the PR-authoring case (`pr_author`, mt#3101), but none for the
// ordinary `session_start` case — the dominant creation path by far. Measured
// 2026-07-23: 2 of 230 workspace sessions have ANY link row.
//
// This hook supplies the missing writer. It is the only place that sees both ids
// at once: the harness hands it the conversation id as `input.session_id`, and
// the workspace id is recovered from the `session_start` call (see below).
//
// Fires at SESSION-START time, immediately, with no dependency on transcript
// ingest cadence — the link exists before the creating conversation's own
// transcript is next ingested.
//
// ## Why the workspace id is NOT read from `tool_result` alone (mt#3182)
//
// As originally shipped this hook resolved the workspace id ONLY from the tool
// payload, preferring `tool_result.session.sessionId` for the common case where
// the caller supplies no explicit `sessionId`. It wrote ZERO rows in
// production — 0 against 235 sessions — because the harness's PostToolUse
// payload for `mcp__minsky__session_start` does not carry `tool_result` in that
// parsed shape. The hook took its silent early-exit path on every invocation.
//
// The failure was invisible for two compounding reasons: the only signal was a
// line on stderr that nothing reads, and the unit tests hand-BUILT a
// `tool_result` and so exercised a payload production never produces.
// `stamp-pr-author-link.ts` — which this file otherwise mirrors — is unaffected
// only because `session_pr_create` callers pass `sessionId` as a PARAMETER, so
// it resolves from `tool_input` and never depends on the result. Mirroring its
// resolution order was therefore the defect, not the safeguard.
//
// So resolution is now two-tier: the payload if it happens to carry the id
// (cheap, no IO), otherwise a DB lookup keyed on `tool_input.task`, which the
// harness DOES reliably supply. `session_start` refuses to create a second
// session for a task that already has one, so "newest session for this task"
// unambiguously identifies the session this very call just minted.
//
// @see mt#3120 — this hook
// @see mt#3182 — the never-wrote defect and this fix
// @see mt#3101 — stamp-pr-author-link.ts, whose resolution order does NOT transfer here
// @see packages/domain/src/transcripts/session-creator-link-writer.ts — the write it performs

import { readInput } from "./types";
import type { ToolHookInput } from "./types";
import { appendFileSync, mkdirSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
// mt#3046: STATIC — installs the tsyringe reflect polyfill before any domain
// module loads. The dynamic persistence import below needs it, and a dynamic
// import cannot install it retroactively.
import { describeProviderResolutionFailure, ensureHookDomainBootstrap } from "./domain-bootstrap";
import { isObject } from "@minsky/shared/is-object";

const COVERED_TOOL_NAME = "mcp__minsky__session_start";
/** Single source for this hook's name — used in the log prefix AND as the `hook` field of every failure record. */
export const HOOK_NAME = "stamp-session-creator-link";
const LOG_PREFIX = `[${HOOK_NAME}]`;

/**
 * Overall budget for the DB work, well inside the hook's own timeout.
 *
 * Mirrors `stamp-pr-author-link.ts`'s deadline, and carries the same mt#3879
 * note: the 2s connect cap this budget was originally sized alongside is gone
 * (it sat below the measured cold-connect cost, so no hook ever reached a
 * provider). This deadline is now the only bound on the whole path — connect
 * plus queries — so a hung query cannot hold PostToolUse open.
 */
const DB_DEADLINE_MS = 8000;

/**
 * Where a skipped/failed stamp is RECORDED, as opposed to merely mentioned.
 *
 * Mirrors `two-strikes-record.ts`'s `observations.jsonl` precedent: an
 * append-only JSONL under the Minsky state dir, one line per non-write.
 *
 * This exists because stderr was not enough (PR #2290 R1, escalated to BLOCKING
 * on the second round, and correctly so). The harness discards hook stderr, so
 * every one of this hook's skips — and there was one for every session_start for
 * a full day — left no trace anywhere. A file that survives the process is the
 * difference between "we can find out" and "we cannot": answering "has this hook
 * ever failed, and why?" is now a `cat`, where before it required reproducing the
 * failure by hand.
 *
 * Deliberately NOT the whole criterion: routing this into an operator-facing
 * surface (cockpit health / a calibration sweep that reads it) is mt#3141's
 * declarative-stamping work. This is the substrate that makes that possible.
 */
export const FAILURE_LOG_RELATIVE_PATH = ".local/state/minsky/session-link-hook-failures.jsonl";

/**
 * Builds the record written for a non-write. Pure, so the shape is testable
 * without touching the filesystem.
 *
 * Exported for tests.
 */
export function buildFailureRecord(fields: {
  hook: string;
  reason: string;
  timestamp: string;
  conversationId?: string | null;
  taskId?: string | null;
  workspaceSessionId?: string | null;
}): Record<string, unknown> {
  return {
    hook: fields.hook,
    reason: fields.reason,
    timestamp: fields.timestamp,
    conversationId: fields.conversationId ?? null,
    taskId: fields.taskId ?? null,
    workspaceSessionId: fields.workspaceSessionId ?? null,
  };
}

/**
 * Emits a non-write to BOTH channels: stderr (for a human watching a hook run
 * directly) and the append-only JSONL above (for anyone asking later).
 *
 * Best-effort by construction — a failure to record a failure must never become
 * the hook's own failure, and must never disturb session creation. The stderr
 * line is written first so it survives even if the append throws.
 */
function recordFailure(
  reason: string,
  ctx: {
    conversationId?: string | null;
    taskId?: string | null;
    workspaceSessionId?: string | null;
  }
): void {
  process.stderr.write(`${LOG_PREFIX} ${reason}\n`);
  try {
    const path = join(homedir(), FAILURE_LOG_RELATIVE_PATH);
    mkdirSync(dirname(path), { recursive: true });
    const record = buildFailureRecord({
      hook: HOOK_NAME,
      reason,
      timestamp: new Date().toISOString(),
      ...ctx,
    });
    appendFileSync(path, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    // Intentionally swallowed: see above. stderr already carries the reason.
  }
}

/**
 * Races `work` against whatever is LEFT of a single shared budget.
 *
 * There are now two DB round-trips on the write path — the mt#3182 task lookup
 * and the link write — and the deadline has to span BOTH, not restart per call
 * (PR #2290 R1: as first written the deadline wrapped only the write, leaving
 * the new SELECT unbounded, so a hung query would stall PostToolUse until the
 * harness's own 20s timeout killed it). Passing the remaining budget rather
 * than a fresh `DB_DEADLINE_MS` keeps the worst case at DB_DEADLINE_MS total
 * instead of 2x it.
 *
 * Exported for tests.
 */
export function raceDeadline<T>(work: Promise<T>, remainingMs: number): Promise<T | "deadline"> {
  return Promise.race([
    work,
    new Promise<"deadline">((resolve) => {
      setTimeout(() => resolve("deadline"), Math.max(0, remainingMs)).unref?.();
    }),
  ]);
}

/**
 * Pull the Minsky workspace session id out of a `session_start` or
 * `session_pr_create` payload, when the payload happens to carry it. Shared with
 * `stamp-pr-author-link.ts`, which reads the same payload family.
 *
 * For `session_start` this returns null far more often than it looks like it
 * should — in production it returns null on essentially every real invocation,
 * because the harness does not supply `tool_result` in the shape the last two
 * branches read (mt#3182). That is expected, not exceptional: the caller falls
 * back to `lookupWorkspaceSessionIdByTask`. Kept as a fast path for the case
 * where a caller DID pass an explicit id, which needs no IO to honor.
 *
 * For `session_pr_create`, a `task` value is a task id, not a workspace id;
 * mapping one to the other needs a database lookup the hook would have to
 * perform before it can do anything useful (PR #2232 R1). It does not need to:
 * on success the call returns the session record, so the
 * `tool_result.session.sessionId` branch below already covers the task-only
 * input shape. A task-only call that FAILS has no PR to attribute anyway.
 *
 * Exported for tests.
 */
export function resolveWorkspaceSessionId(input: ToolHookInput): string | null {
  const params = input.tool_input ?? {};
  const result = input.tool_result ?? {};

  if (typeof params["sessionId"] === "string" && params["sessionId"]) {
    return params["sessionId"];
  }
  if (typeof params["session"] === "string" && params["session"]) {
    return params["session"];
  }
  if (isObject(result["session"]) && typeof result["session"]["sessionId"] === "string") {
    return result["session"]["sessionId"] || null;
  }
  if (typeof result["sessionId"] === "string" && result["sessionId"]) {
    return result["sessionId"];
  }
  return null;
}

/**
 * The task id the `session_start` call was made for.
 *
 * This is the fallback resolution key, and unlike `tool_result` it is part of
 * the call's own INPUT — the harness supplies it for every task-bound
 * `session_start`. Accepts both the canonical `taskId` and the `task` alias the
 * tool actually declares (see `no-entity-id-param-drift`, mt#2780).
 *
 * Exported for tests.
 */
export function resolveTaskId(input: ToolHookInput): string | null {
  const params = input.tool_input ?? {};
  for (const key of ["taskId", "task"]) {
    const v = params[key];
    if (typeof v === "string" && v) return v;
  }
  return null;
}

/**
 * The harness conversation id — the id the transcript is stored under.
 *
 * Exported for tests. The `as ConversationId` at the call site is a brand mint
 * at the harness boundary (the documented `ids.ts` "re-mint on inbound parse"
 * case), not a cross-space cast.
 */
export function resolveConversationId(input: ToolHookInput): string | null {
  const raw = input.session_id;
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

/** The minimal drizzle-ish query surface the lookup below needs, so tests can stub it. */
type SelectableDb = {
  select: (fields: unknown) => {
    from: (table: unknown) => {
      where: (cond: unknown) => {
        orderBy: (order: unknown) => { limit: (n: number) => Promise<unknown[]> };
      };
    };
  };
};

/**
 * Newest workspace session recorded for `taskId`, or null.
 *
 * Correct because `session_start` refuses to create a second session for a task
 * that already has one: at PostToolUse time the newest row for this task IS the
 * session this call just minted. Ordered by `createdAt` descending rather than
 * asserting a single row, so a task whose earlier session was deleted and
 * recreated still resolves to the live one.
 *
 * Takes the table as a parameter so the query shape is unit-testable against a
 * stub `db` without importing the schema (and thus the whole domain) into tests.
 *
 * Exported for tests.
 */
export async function lookupWorkspaceSessionIdByTask<Sel, Filter, Order, Value>(
  db: SelectableDb,
  table: { sessionId: Sel; taskId: Filter; createdAt: Order },
  // One type parameter PER column rather than a shared `unknown`: drizzle's real
  // `eq`/`desc` accept `AnyColumn | SQLWrapper`, and a declared
  // `(a: unknown) => unknown` is NOT a supertype of that (parameters are
  // contravariant), so passing the real helpers failed `typecheck:hooks` — a
  // script `validate_typecheck` does not cover, so only CI caught it (PR #2290).
  // Inferring each column's own type keeps the real helpers and the test stub
  // both assignable with no casts.
  ops: { eq: (column: Filter, value: Value) => unknown; desc: (column: Order) => unknown },
  taskId: Value
): Promise<string | null> {
  const rows = await db
    .select({ sessionId: table.sessionId })
    .from(table)
    .where(ops.eq(table.taskId, taskId))
    .orderBy(ops.desc(table.createdAt))
    .limit(1);

  const first = rows[0];
  if (isObject(first) && typeof first["sessionId"] === "string" && first["sessionId"]) {
    return first["sessionId"];
  }
  return null;
}

if (import.meta.main) {
  const input = await readInput<ToolHookInput>();

  if (input.tool_name !== COVERED_TOOL_NAME) {
    process.exit(0);
  }

  const conversationId = resolveConversationId(input);
  const payloadWorkspaceSessionId = resolveWorkspaceSessionId(input);
  const taskId = resolveTaskId(input);

  if (!conversationId) {
    recordFailure(
      "skipped: hook input carried no session_id (harness conversation id) — no link recorded",
      { taskId }
    );
    process.exit(0);
  }

  // Neither resolution route is available: the payload has no id AND there is
  // no task to look one up by. Nothing recoverable — a taskless session_start.
  if (!payloadWorkspaceSessionId && !taskId) {
    recordFailure(
      "skipped: no workspace session id in the payload and no task id to resolve one by — no link recorded",
      { conversationId }
    );
    process.exit(0);
  }

  let workspaceSessionId: string | null = payloadWorkspaceSessionId;
  // One budget spanning every DB round-trip below (see raceDeadline).
  const deadlineAt = Date.now() + DB_DEADLINE_MS;
  const remainingMs = () => deadlineAt - Date.now();

  try {
    const bootstrap = await ensureHookDomainBootstrap();
    if (!bootstrap.ok) {
      recordFailure(`warn: domain bootstrap failed: ${bootstrap.error} — no link recorded`, {
        conversationId,
        taskId,
      });
      process.exit(0);
    }

    const { resolvePersistenceProviderOrError } = await import(
      "../../packages/domain/src/persistence/factory"
    );
    const { writeSessionCreatorLink } = await import(
      "../../packages/domain/src/transcripts/session-creator-link-writer"
    );

    const resolution = await resolvePersistenceProviderOrError();
    if (!resolution.ok) {
      recordFailure(`warn: ${describeProviderResolutionFailure(resolution)}`, {
        conversationId,
        taskId,
      });
      process.exit(0);
    }
    const provider = resolution.provider;
    if (!("getDatabaseConnection" in provider)) {
      recordFailure(`warn: provider ${provider.constructor.name} is not SQL-capable`, {
        conversationId,
        taskId,
      });
      process.exit(0);
    }

    const db = await (
      provider as { getDatabaseConnection(): Promise<unknown> }
    ).getDatabaseConnection();
    if (!db) {
      recordFailure("warn: persistence provider returned no connection", {
        conversationId,
        taskId,
      });
      process.exit(0);
    }

    // mt#3182: the normal production path — the payload did not carry the id,
    // so recover it from the task the call was made for.
    if (!workspaceSessionId && taskId) {
      const { postgresSessions } = await import(
        "../../packages/domain/src/storage/schemas/session-schema"
      );
      const { eq, desc } = await import("drizzle-orm");
      const lookup = await raceDeadline(
        lookupWorkspaceSessionIdByTask(db as SelectableDb, postgresSessions, { eq, desc }, taskId),
        remainingMs()
      );

      if (lookup === "deadline") {
        recordFailure(
          `warn: workspace-id lookup for task ${taskId} exceeded the ${DB_DEADLINE_MS}ms budget — abandoning so session creation is not held up`,
          { conversationId, taskId }
        );
        process.exit(0);
      }

      workspaceSessionId = lookup;

      if (!workspaceSessionId) {
        recordFailure(`warn: no session row found for task ${taskId} — no link recorded`, {
          conversationId,
          taskId,
        });
        process.exit(0);
      }
    }

    const outcome = await raceDeadline(
      writeSessionCreatorLink(db as import("drizzle-orm/postgres-js").PostgresJsDatabase, {
        conversationId: conversationId as import("../../packages/domain/src/ids").ConversationId,
        workspaceSessionId: workspaceSessionId as string,
        cwd: input.cwd,
        harness: (
          await import("../../packages/domain/src/transcripts/agent-transcript-link-stub")
        ).linkWriterStubHarnessForHookModule(import.meta.url),
      }),
      remainingMs()
    );

    if (outcome === "deadline") {
      recordFailure(
        `warn: link write exceeded the ${DB_DEADLINE_MS}ms budget — abandoning so session creation is not held up`,
        { conversationId, taskId, workspaceSessionId }
      );
    } else if (outcome === "error") {
      recordFailure("warn: link write failed", { conversationId, taskId, workspaceSessionId });
    }
  } catch (err) {
    // Surfaced, not swallowed: a bare `catch {}` here is the mechanism that hid
    // mt#3046's defect for the life of that hook.
    recordFailure(
      `warn: link stamping failed: ${err instanceof Error ? err.message : String(err)}`,
      { conversationId, taskId, workspaceSessionId }
    );
  }

  process.exit(0);
}
