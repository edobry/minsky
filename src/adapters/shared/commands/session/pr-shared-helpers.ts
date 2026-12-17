/**
 * Shared helpers for the session PR subcommands: consistent PR title formatting and
 * working-directory resolution.
 */

import type { CommandExecutionContext } from "../../command-registry";
import type { SessionCommandDependencies } from "./types";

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
