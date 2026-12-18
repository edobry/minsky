#!/usr/bin/env bun
// PostToolUse hook — record which CONVERSATION authored a session PR (mt#3101).
//
// The provenance row for a PR is written inside the MCP SERVER process, which
// only ever holds a Minsky WORKSPACE session id. Every transcript lookup keys
// on the harness CONVERSATION id, so `provenance.session_id` has never
// resolved: measured 2026-07-23, 0 of 1,305 rows, and merge-time AI
// authorship-tier judging has therefore run exactly once.
//
// This hook supplies the missing half. It is the only place that sees both
// ids at once: the harness hands it the conversation id as `input.session_id`,
// and the `session_pr_create` payload carries the workspace id.
//
// Fires at PR-CREATE time, not merge time, because the authorship-relevant
// conversation is the one that WROTE the code. For dispatched work an
// implementer subagent creates the PR and the main agent merges it.
//
// Best-effort and silent on success: it must never disturb PR creation. Every
// failure path writes a DISTINGUISHABLE reason to stderr rather than exiting
// quietly — an unresolvable link and a dead hook must not look alike, which is
// the whole defect class this task belongs to
// (`work-completion.mdc §Invocation path`).
//
// @see mt#3101 — this hook
// @see mt#3066 — the sibling instance; same "only a hook has the conversation id" fact
// @see packages/domain/src/transcripts/pr-author-link-writer.ts — the write it performs

import { readInput } from "./types";
import { resolveWorkspaceSessionId } from "./stamp-session-creator-link";
import type { ToolHookInput } from "./types";
// mt#3046: STATIC — installs the tsyringe reflect polyfill before any domain
// module loads. The dynamic persistence import below needs it, and a dynamic
// import cannot install it retroactively.
import { describeProviderResolutionFailure, ensureHookDomainBootstrap } from "./domain-bootstrap";

const COVERED_TOOL_NAME = "mcp__minsky__session_pr_create";
const LOG_PREFIX = "[stamp-pr-author-link]";

/**
 * Overall budget for the DB work, well inside the hook's 20s registration.
 *
 * This deadline covers the WHOLE path — connect plus the two inserts — so a
 * hung query cannot hold PostToolUse open; the same cooperative-deadline shape
 * mt#3019 added to `record-subagent-invocation`. PR #2232 R1.
 *
 * It used to share the work with a 2s connect cap in `ensureHookDomainBootstrap`;
 * mt#3879 removed that cap because it sat below the measured cold-connect cost
 * (2.3-2.6s of socket alone), so this hook never reached a provider at all. This
 * deadline is now the only bound, and a cold connect (4.3-5.5s) consumes most of
 * it — leaving the inserts to finish inside the remainder or be abandoned, which
 * is what the fail-open contract already expects.
 */
const DB_DEADLINE_MS = 8000;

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

if (import.meta.main) {
  const input = await readInput<ToolHookInput>();

  if (input.tool_name !== COVERED_TOOL_NAME) {
    process.exit(0);
  }

  const conversationId = resolveConversationId(input);
  const workspaceSessionId = resolveWorkspaceSessionId(input);

  if (!conversationId || !workspaceSessionId) {
    process.stderr.write(
      `${LOG_PREFIX} skipped: ${
        !conversationId
          ? "hook input carried no session_id (harness conversation id)"
          : "could not resolve a workspace session id from the session_pr_create payload"
      } — no link recorded\n`
    );
    process.exit(0);
  }

  try {
    const bootstrap = await ensureHookDomainBootstrap();
    if (!bootstrap.ok) {
      process.stderr.write(
        `${LOG_PREFIX} warn: domain bootstrap failed: ${bootstrap.error} — no link recorded\n`
      );
      process.exit(0);
    }

    const { resolvePersistenceProviderOrError } = await import(
      "../../packages/domain/src/persistence/factory"
    );
    const { writePrAuthorLink } = await import(
      "../../packages/domain/src/transcripts/pr-author-link-writer"
    );

    const resolution = await resolvePersistenceProviderOrError();
    if (!resolution.ok) {
      process.stderr.write(
        `${LOG_PREFIX} warn: ${describeProviderResolutionFailure(resolution)}\n`
      );
      process.exit(0);
    }
    const provider = resolution.provider;
    if (!("getDatabaseConnection" in provider)) {
      process.stderr.write(
        `${LOG_PREFIX} warn: provider ${provider.constructor.name} is not SQL-capable\n`
      );
      process.exit(0);
    }

    const db = await (
      provider as { getDatabaseConnection(): Promise<unknown> }
    ).getDatabaseConnection();
    if (!db) {
      process.stderr.write(`${LOG_PREFIX} warn: persistence provider returned no connection\n`);
      process.exit(0);
    }

    const outcome = await Promise.race([
      writePrAuthorLink(db as import("drizzle-orm/postgres-js").PostgresJsDatabase, {
        conversationId: conversationId as import("../../packages/domain/src/ids").ConversationId,
        workspaceSessionId,
        cwd: input.cwd,
      }),
      new Promise<"deadline">((resolve) => {
        setTimeout(() => resolve("deadline"), DB_DEADLINE_MS).unref?.();
      }),
    ]);

    if (outcome === "deadline") {
      process.stderr.write(
        `${LOG_PREFIX} warn: link write exceeded ${DB_DEADLINE_MS}ms for conversation ${conversationId} / workspace ${workspaceSessionId} — abandoning so PR creation is not held up\n`
      );
    } else if (outcome === "error") {
      process.stderr.write(
        `${LOG_PREFIX} warn: link write failed for conversation ${conversationId} / workspace ${workspaceSessionId}\n`
      );
    }
  } catch (err) {
    // Surfaced, not swallowed: a bare `catch {}` here is the mechanism that hid
    // mt#3046's defect for the life of that hook.
    process.stderr.write(
      `${LOG_PREFIX} warn: link stamping failed for workspace ${workspaceSessionId}: ${
        err instanceof Error ? err.message : String(err)
      }\n`
    );
  }

  process.exit(0);
}
