/**
 * Shared helpers for the session PR subcommands: consistent PR title formatting and
 * working-directory resolution.
 */

import type { CommandExecutionContext } from "../../command-registry";
import type { SessionCommandDependencies } from "./types";
import { trySqlDatabase } from "../resolve-sql-database";
import type { RecordedTaskPullRequest } from "@minsky/domain/session/commands/task-pull-request-lookup";

/** What a PR read prints for the session of a pull request that has none. */
export const NO_SESSION_LABEL = "none (no session record; cleaned up after merge)";

/**
 * Build the event-record reader the session-free PR lookup takes.
 *
 * `session pr get` and `session pr list` fall back to the event record when a
 * task has no session. The domain code takes that read as a function, because
 * only the adapter can reach the database: it lives in the execution context's
 * DI container.
 *
 * The returned function THROWS when no SQL connection is available instead of
 * returning `undefined`. `undefined` means "the event record was read and holds
 * no pull request for this task"; no connection means the record was never
 * read, and the lookup reports those two differently.
 */
export function createRecordedPrReader(
  context: Pick<CommandExecutionContext, "container">
): (taskId: string) => Promise<RecordedTaskPullRequest | undefined> {
  return async (taskId) => {
    const db = await trySqlDatabase(
      context.container,
      "session pr: could not resolve the database for the event record"
    );
    if (!db) {
      throw new Error("no SQL database connection");
    }
    const { findRecordedPrForTask } = await import(
      "@minsky/domain/session/commands/task-pull-request-lookup"
    );
    return findRecordedPrForTask(db, taskId);
  };
}

/**
 * Resolves the directory a PR subcommand should run git operations in.
 *
 * The CLI runs inside the session checkout, so `process.cwd()` is right. An MCP server
 * process has an unrelated cwd, so for MCP the session's repo path is looked up instead
 * (by `sessionId`, or by `task` without auto-detection). If no session is found, falls
 * back to `process.cwd()`.
 */
export async function resolveMcpWorkingDirectory(
  deps: SessionCommandDependencies,
  params: { sessionId?: string; task?: string; repo?: string },
  context: CommandExecutionContext
): Promise<string> {
  if (context.interface !== "mcp") {
    return process.cwd();
  }

  let sessionId = params.sessionId;
  if (!sessionId && params.task) {
    const { resolveSessionContextWithFeedback } = await import(
      "@minsky/domain/session/session-context-resolver"
    );
    const resolvedContext = await resolveSessionContextWithFeedback({
      task: params.task,
      repo: params.repo,
      sessionProvider: deps.sessionProvider,
      allowAutoDetection: false,
    });
    sessionId = resolvedContext.sessionId;
  }

  if (sessionId) {
    const sessionRecord = await deps.sessionProvider.getSession(sessionId);
    if (sessionRecord) {
      return await deps.sessionProvider.getRepoPath(sessionRecord);
    }
  }
  return process.cwd();
}

export function parseConventionalTitle(title: string): {
  type?: string;
  scope?: string;
  title: string;
} {
  if (!title) return { title: "" };
  const match =
    title.match(/^([a-z]+)!?\(([^)]*)\):\s*(.*)$/i) || title.match(/^([a-z]+)!?:\s*(.*)$/i);
  if (match) {
    if (match.length === 4) {
      const [, type, scope, rest] = match;
      return { type: type?.toLowerCase(), scope, title: rest ?? "" };
    }
    if (match.length === 3) {
      const [, type, rest] = match;
      return { type: type?.toLowerCase(), title: rest ?? "" };
    }
  }
  return { title };
}

export function getStatusIcon(status?: string): string {
  const normalized = (status || "").toLowerCase();
  switch (normalized) {
    case "open":
      return "🟢";
    case "draft":
      return "📝";
    case "merged":
      return "🟣";
    case "closed":
      return "🔴";
    case "created":
      return "🆕";
    default:
      return "•";
  }
}

export function formatPrTitleLine(input: {
  status?: string;
  rawTitle: string;
  prNumber?: number;
  taskId?: string;
  sessionId?: string;
}): string {
  const displayId = input.taskId || input.sessionId || "";
  const { type, title: cleanedTitle } = parseConventionalTitle(input.rawTitle || "");
  const statusIcon = getStatusIcon(input.status);

  const idBadge = displayId ? `[${displayId}]` : "";
  const typeBadge = type ? `[${type}]` : "";
  const prSuffix = input.prNumber ? `[#${input.prNumber}]` : "";
  return [statusIcon, typeBadge, idBadge, cleanedTitle, prSuffix]
    .filter((p) => p && p.trim().length > 0)
    .join(" ");
}
