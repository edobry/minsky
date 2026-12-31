/**
 * Shared workspace-overview builder (mt#2768 — Tabbed run detail).
 *
 * Extracted from `routes/agents.ts`'s `/api/agents/:id` handler so the SAME
 * enrichment (git log, task title, PR shape) can be reused by the
 * conversation-keyed reverse-join path (`routes/conversations.ts`'s
 * `/api/conversation/:id/overview`) — "one detail component" applies to the
 * backend enrichment logic too, not just the frontend tabs.
 *
 * Every enrichment degrades independently (git log failure, task-service
 * outage, etc. all fall back to safe defaults) — this function never throws;
 * callers only need to handle the case where the SessionRecord itself is
 * missing (a 404 concern that stays with each route).
 */
import { log } from "@minsky/shared/logger";
import type { SessionRecord } from "@minsky/domain/session/types";
import { eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { agentTranscriptsTable } from "@minsky/domain/storage/schemas/agent-transcripts-schema";
import { getLoggableErrorSummary } from "@minsky/domain/schemas/error";
import {
  looksLikeConversationId,
  OVERVIEW_QUERY_TIMEOUT_MS,
  withBoundedTimeout,
} from "./conversation-id-space";
import type { ConversationId } from "@minsky/domain/ids";
import { drivenSessionRegistry } from "./driven-session-host";
import { getContextInspectorDb, getServerTaskService } from "./db-providers";
import {
  buildSessionMeta,
  projectTaskContext,
  buildPrRef,
  githubRepoWebBase,
  parseGitLog,
  GIT_LOG_FORMAT,
  type ConversationTaskOwner,
  type SessionDetailMeta,
  type SessionCommitRef,
  type SessionPrRef,
} from "./session-detail";

export interface WorkspaceOverview {
  session: SessionDetailMeta;
  /** Most-recent-first, scoped to THIS session's branch (mt#2768 fix — see resolveCommitRange). */
  commits: SessionCommitRef[];
  pr: SessionPrRef | null;
}

/**
 * Per-step costs of one `buildWorkspaceOverview` call (mt#4663).
 *
 * The two enrichments run CONCURRENTLY, so `totalMs` is roughly the max of the
 * other two rather than their sum — the point of reporting all three is to say
 * WHICH one sets that max. Added because mt#4663 collapsed the link→session
 * chain from three database round trips to one, and this call then became the
 * dominant remaining term for a conversation whose link still resolves; the
 * planning estimate for it (~150ms) turned out to be well under the measured
 * cost, and there was no instrumentation to say whether git subprocesses or the
 * task-title lookup was responsible.
 */
export interface WorkspaceOverviewTimings {
  /**
   * Isolated wall-clock for `git merge-base` + `git log`, measured from that
   * enrichment's own start — NOT an offset from function entry. Near-zero when
   * there is no git workspace on disk (the `existsSync` short-circuit).
   */
  commitsMs: number;
  /**
   * Time to get the task title and verify its optional owner destination,
   * measured from the start of the task read. Near-zero when the record carries no `taskId`.
   */
  taskTitleMs: number;
  /**
   * Wall-clock for the whole call. Because the two enrichments run
   * CONCURRENTLY this is roughly the larger of the two above, not their sum —
   * so the two fields are read to find WHICH one sets this floor, and adding
   * them up is meaningless.
   */
  totalMs: number;
}

/**
 * Candidate base refs to compute a merge-base against, in preference order.
 * The first ref that resolves wins; none resolving falls back to plain
 * `HEAD` (pre-mt#2768 behavior — traverses full ancestor history).
 */
const BASE_REF_CANDIDATES = ["origin/main", "origin/master", "main", "master"] as const;

/**
 * Resolve the commit RANGE to log, scoped to commits unique to this
 * session's branch (mt#2768 Overview correctness fix).
 *
 * Bug this fixes: a fresh/CREATED workspace whose branch has no commits yet
 * showed INHERITED main-repo history — `git log -n 10` with no range starts
 * from HEAD and walks every ancestor, which is indistinguishable from "10
 * most recent commits on main" when the session branch hasn't diverged.
 *
 * Fix: compute the merge-base against the first resolvable base ref and log
 * `<mergeBase>..HEAD` — commits unique to the session branch. When the
 * session branch has genuinely made no commits since forking, this range is
 * empty, which the caller renders as an explicit "no session commits yet"
 * state rather than inherited history.
 *
 * @returns the git log range argument (`"<mergeBase>..HEAD"` or `"HEAD"` as
 *   a last-resort fallback when no base ref resolves — e.g. a shallow clone
 *   or a repo with no configured remote).
 */
async function resolveCommitRange(
  execFileAsync: (
    cmd: string,
    args: string[],
    opts: { timeout: number; maxBuffer: number }
  ) => Promise<{ stdout: string }>,
  workdir: string
): Promise<string> {
  for (const ref of BASE_REF_CANDIDATES) {
    try {
      const { stdout } = await execFileAsync("git", ["-C", workdir, "merge-base", "HEAD", ref], {
        timeout: 3_000,
        maxBuffer: 4 * 1024,
      });
      const mergeBase = stdout.trim();
      if (mergeBase) return `${mergeBase}..HEAD`;
    } catch {
      continue;
    }
  }
  return "HEAD";
}

/** The conversation route resolves a native ID without a provider predicate.
 * Check the transcript that ID would open, even for an owner outside the workspace.
 * An uncertain destination must never erase the independent fact of the claim.
 */
export async function verifyOwnerDestination(
  owner: ConversationTaskOwner | undefined,
  getDb: () => Promise<PostgresJsDatabase | null> = getContextInspectorDb,
  findDrive: (id: string) => { harnessSessionId: string | null } | undefined = (id) =>
    drivenSessionRegistry.get(id)
): Promise<ConversationTaskOwner | undefined> {
  if (owner?.state !== "claimed" || !owner.address) return owner;
  const { agentSessionId, harness } = owner.address;
  const claim = { state: owner.state, conversationId: owner.conversationId };
  if (!harness?.trim() || !looksLikeConversationId(agentSessionId)) return claim;
  try {
    const rows = await withBoundedTimeout(
      getDb().then((db) => {
        if (!db) return [];
        return db
          .select({
            agentSessionId: agentTranscriptsTable.agentSessionId,
            harness: agentTranscriptsTable.harness,
          })
          .from(agentTranscriptsTable)
          .where(eq(agentTranscriptsTable.agentSessionId, agentSessionId as ConversationId))
          .limit(2);
      }),
      OVERVIEW_QUERY_TIMEOUT_MS
    );
    // The reader follows a local drive alias first. It can change while the
    // database is resolving the address, so check it after the last await.
    const alias = findDrive(agentSessionId);
    if (alias && alias.harnessSessionId !== agentSessionId) return claim;
    const [destination] = rows;
    return rows.length === 1 &&
      destination?.agentSessionId === agentSessionId &&
      destination.harness === harness
      ? owner
      : claim;
  } catch (error) {
    log.debug(`[workspace-overview] owner address unavailable: ${getLoggableErrorSummary(error)}`);
    return claim;
  }
}

/**
 * Build the `{ session, commits, pr }` enrichment for a resolved SessionRecord.
 * Does NOT resolve the record itself — callers own the 404 concern for a
 * missing session; this function only enriches an already-found record.
 *
 * @param workdir the workspace directory, already resolved by the caller
 *   (record fields first, `provider.getSessionWorkdir()` as fallback — both
 *   existing callers already do this resolution for their OWN 404/liveness
 *   concerns, so it is not repeated here).
 */
export async function buildWorkspaceOverview(
  record: SessionRecord,
  workdir: string | null,
  onTiming?: (marks: WorkspaceOverviewTimings) => void,
  getDb: () => Promise<PostgresJsDatabase | null> = getContextInspectorDb,
  readTask?: (taskId: string) => Promise<Parameters<typeof projectTaskContext>[0]>
): Promise<WorkspaceOverview> {
  const repoWebBase = githubRepoWebBase(record.repoUrl);
  const startedAt = performance.now();
  let commitsMs = 0;
  let taskTitleMs = 0;

  // Each enrichment is timed from ITS OWN start, so the marks are isolated
  // durations rather than offsets from function entry (PR #3411 R1). The
  // earlier version measured both from `startedAt`, which reads identically in
  // the common case and diverges exactly when it matters: a slow-starting
  // branch would inflate the OTHER metric's reading even if that one finished
  // promptly, which is the misattribution this instrumentation exists to avoid.
  const commitsStartedAt = performance.now();
  const commitsPromise: Promise<SessionCommitRef[]> = (async () => {
    if (!workdir) return [];
    const { existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    if (!existsSync(workdir) || !existsSync(join(workdir, ".git"))) {
      log.debug(`[workspace-overview] commits enrichment skipped — no git workspace at ${workdir}`);
      return [];
    }
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    try {
      const range = await resolveCommitRange(execFileAsync, workdir);
      const { stdout } = await execFileAsync(
        "git",
        ["-C", workdir, "log", `--format=${GIT_LOG_FORMAT}`, "-n", "10", range],
        { timeout: 5_000, maxBuffer: 256 * 1024 }
      );
      return parseGitLog(stdout, repoWebBase);
    } catch (gitErr) {
      const msg = gitErr instanceof Error ? gitErr.message : String(gitErr);
      log.debug(`[workspace-overview] commits enrichment degraded — git log failed: ${msg}`);
      return [];
    }
  })();

  const taskTitleStartedAt = performance.now();
  const taskPromise = (async () => {
    if (!record.taskId) return null;
    try {
      if (readTask) return await readTask(record.taskId);
      const taskService = await getServerTaskService();
      if (!taskService) return null;
      const task = await taskService.getTask(record.taskId);
      return task;
    } catch (titleErr) {
      const msg = titleErr instanceof Error ? titleErr.message : String(titleErr);
      log.debug(`[workspace-overview] task-title enrichment degraded: ${msg}`);
      return null;
    }
  })();

  // mt#4663 — the two run concurrently, so `totalMs` is roughly the LARGER of
  // these rather than their sum; reporting both is what makes the floor
  // attributable to one of them.
  const [commits, { taskTitle, taskOwner }] = await Promise.all([
    commitsPromise.then((value) => {
      commitsMs = performance.now() - commitsStartedAt;
      return value;
    }),
    taskPromise.then(async (value) => {
      const context = projectTaskContext(value);
      const owner = await verifyOwnerDestination(context.taskOwner, getDb);
      taskTitleMs = performance.now() - taskTitleStartedAt;
      return { taskTitle: context.taskTitle, taskOwner: owner };
    }),
  ]);

  onTiming?.({ commitsMs, taskTitleMs, totalMs: performance.now() - startedAt });

  return {
    session: buildSessionMeta(record, taskTitle, taskOwner),
    commits,
    pr: buildPrRef(record),
  };
}
