/**
 * The mass-deletion gate (mt#3021): the one question that every push of a session's work asks
 * first, whether `session_commit`, `session_update` or `session_pr_create` starts it.
 */
import { MinskyError } from "../errors/index";
import {
  computePushDeletionStats,
  type DeletingCommit,
  type UpdatePublication,
  DEFAULT_MASS_DELETION_THRESHOLD,
} from "../git/commit-deletion-stats";
import type { GitServiceInterface } from "../git/types";
import type { PersistenceProvider } from "../persistence/types";
import {
  resolveDestructiveOverride,
  isValidDestructiveOverride,
  recordDestructiveOverride,
} from "../safety/destructive-override";

/**
 * Thrown when the mass-deletion gate (mt#3021 SC3) refuses to push commits that delete more than
 * `DEFAULT_MASS_DELETION_THRESHOLD` tracked files, absent a valid destructive-override reason. The
 * commits have already landed LOCALLY at this point: the gate runs after the commit and before the
 * push, per the mt#3021 spec's "placement: push time, not commit time" design decision. They are
 * NOT pushed, and a local un-pushed commit is cheap to recover (amend / reset / redo), so refusing
 * here does not lose work.
 *
 * Recognise it by its type or its `code`, never by its text: the message quotes commit subjects and
 * file names, which can contain any phrase.
 */
export class MassDeletionGuardError extends MinskyError {
  readonly code: "MASS_DELETION_GUARD_TRIPPED" = "MASS_DELETION_GUARD_TRIPPED";
  constructor(
    message: string,
    public readonly deletionCount: number,
    public readonly threshold: number,
    public readonly sampleDeletedPaths: string[]
  ) {
    super(message);
  }
}

const NAMED_COMMITS_LIMIT = 5;

/** Names the unpushed commits behind a refusal: the newest one may not be among them. */
function describeDeletingCommits(commits: DeletingCommit[]): string {
  if (commits.length === 0) return "";
  const named = commits
    .slice(0, NAMED_COMMITS_LIMIT)
    .map(({ hash, subject, deletionCount }) => `${hash} "${subject}" (${deletionCount} file(s))`);
  const more = commits.length - named.length;
  return `Deleted by unpushed commit(s): ${named.join(", ")}${more > 0 ? `, and ${more} more` : ""}. `;
}

/**
 * Refuses a push that would delete more than `DEFAULT_MASS_DELETION_THRESHOLD` files, unless an
 * override reason is given, which is then recorded. Asked before every push, and about every commit
 * that push would send, so that no later call can push what an earlier one refused: not a retry on
 * a clean tree (mt#6360), not one more commit (mt#6371), and neither a workspace update nor a
 * pull-request create (mt#6363). Those two take no `overrideReason`, so their refusal names the
 * call that does.
 */
export async function assertDeletionAllowedForPush(
  gitService: Pick<GitServiceInterface, "execInRepository">,
  workdir: string,
  context: {
    overrideReason?: string;
    persistenceProvider?: PersistenceProvider;
    sessionId?: string;
    taskId?: string;
  } & (
    | { operation: "session_update"; update: UpdatePublication }
    | { operation: "session_commit" | "session_pr_create"; update?: never }
  )
): Promise<void> {
  const deletionStats = await computePushDeletionStats(gitService, workdir, context.update);
  if (deletionStats.deletionCount <= DEFAULT_MASS_DELETION_THRESHOLD) return;

  const override = resolveDestructiveOverride(context.overrideReason);
  if (!isValidDestructiveOverride(override)) {
    throw new MassDeletionGuardError(
      `${context.operation}: staged delta deletes ${deletionStats.deletionCount} tracked file(s), ` +
        `exceeding the mass-deletion sanity threshold (${DEFAULT_MASS_DELETION_THRESHOLD}). ` +
        `The commit has landed LOCALLY but was NOT pushed. ` +
        `${describeDeletingCommits(deletionStats.deletingCommits)}Sample of deleted paths: ` +
        `${deletionStats.sampleDeletedPaths.slice(0, 10).join(", ")}` +
        `${deletionStats.sampleDeletedPaths.length > 10 ? ", ..." : ""}. ` +
        `If this deletion is intentional, ${
          context.operation === "session_commit" ? "retry" : "call session_commit"
        } with overrideReason set to a justification (or set MINSKY_ACK_DESTRUCTIVE).`,
      deletionStats.deletionCount,
      DEFAULT_MASS_DELETION_THRESHOLD,
      deletionStats.sampleDeletedPaths
    );
  }
  const head =
    context.update?.outgoingCommit ??
    (await gitService.execInRepository(workdir, "git rev-parse HEAD"));
  await recordDestructiveOverride({
    guard: "session-commit-mass-deletion",
    reason: override.reason,
    details: {
      deletionCount: deletionStats.deletionCount,
      threshold: DEFAULT_MASS_DELETION_THRESHOLD,
      sampleDeletedPaths: deletionStats.sampleDeletedPaths,
      deletingCommits: deletionStats.deletingCommits.slice(0, NAMED_COMMITS_LIMIT),
      commitHash: head.trim(),
    },
    persistenceProvider: context.persistenceProvider,
    relatedSessionId: context.sessionId,
    relatedTaskId: context.taskId,
  });
}
