/**
 * Resolve the session a PR subcommand operates on and load its record.
 *
 * Shared by every session PR subcommand that accepts `sessionId` / `task` /
 * `repo` and then needs the full session record. Also hosts the GitHub-only
 * preamble shared by the PR review / check-run write subcommands.
 */

import {
  resolveSessionContextWithFeedback,
  type ResolvedSessionContext,
} from "../session-context-resolver";
import type { SessionProviderInterface, SessionRecord } from "../types";
import { ResourceNotFoundError, ValidationError } from "../../errors/index";
import { createRepositoryBackend, RepositoryBackendType } from "../../repository/index";
import type { RepositoryBackendConfig } from "../../repository/index";

export interface ResolvedSessionRecord {
  resolvedContext: ResolvedSessionContext;
  sessionRecord: SessionRecord;
}

/**
 * Resolves the session context (explicit id, task, or auto-detection) and
 * fetches the matching record. Throws `ResourceNotFoundError` when the resolved
 * id has no record; resolver errors propagate unchanged.
 */
export async function resolveSessionRecord(
  params: { sessionId?: string; task?: string; repo?: string },
  sessionDB: SessionProviderInterface
): Promise<ResolvedSessionRecord> {
  const resolvedContext = await resolveSessionContextWithFeedback({
    sessionId: params.sessionId,
    task: params.task,
    repo: params.repo,
    sessionProvider: sessionDB,
    allowAutoDetection: true,
  });

  const sessionRecord = await sessionDB.getSession(resolvedContext.sessionId);
  if (!sessionRecord) {
    throw new ResourceNotFoundError(`Session '${resolvedContext.sessionId}' not found`);
  }

  return { resolvedContext, sessionRecord };
}

export interface ResolvedGithubSessionBackend extends ResolvedSessionRecord {
  backend: Awaited<ReturnType<typeof createRepositoryBackend>>;
  prNumber: number;
}

/**
 * Resolves the session record, requires it to be GitHub-backed with an existing
 * PR, and builds its repository backend.
 *
 * Throws `ValidationError` (message names `commandLabel`) for a non-GitHub
 * session, then `ResourceNotFoundError` when the session has no PR.
 * `beforeBackend`, when given, runs after those two checks and before the
 * backend is built, so a caller can validate its own input at that point.
 */
export async function resolveGithubSessionBackend(
  params: { sessionId?: string; task?: string; repo?: string },
  sessionDB: SessionProviderInterface,
  commandLabel: string,
  beforeBackend?: () => void
): Promise<ResolvedGithubSessionBackend> {
  const { resolvedContext, sessionRecord } = await resolveSessionRecord(params, sessionDB);

  if (sessionRecord.backendType !== "github") {
    throw new ValidationError(
      `${commandLabel} only supports GitHub-backed sessions. ` +
        `This session uses backend: ${sessionRecord.backendType ?? "unknown"}`
    );
  }

  const prNumber = sessionRecord.pullRequest?.number;
  if (!prNumber) {
    throw new ResourceNotFoundError(
      `No pull request found for session '${resolvedContext.sessionId}'. ` +
        `Use 'minsky session pr create' to create a PR first.`
    );
  }

  beforeBackend?.();

  // Picks up TokenProvider with bot token when configured
  const config: RepositoryBackendConfig = {
    type: RepositoryBackendType.GITHUB,
    repoUrl: sessionRecord.repoUrl,
  };
  const backend = await createRepositoryBackend(config, sessionDB);

  return { resolvedContext, sessionRecord, backend, prNumber };
}
