import { existsSync } from "fs";
import { rm } from "node:fs/promises";
import { join } from "path";
import { getSessionDir } from "@minsky/shared/paths";
import { assertOrdinaryWorkspace, type ManagedPathCheck } from "../utils/managed-workspace-path";
import {
  MinskyError,
  ResourceNotFoundError,
  ValidationError,
  getErrorMessage,
  getLoggableErrorSummary,
} from "../errors/index";
import { taskIdSchema as TaskIdSchema } from "../schemas/common";
import type { SessionStartParameters } from "../schemas";
import { log } from "@minsky/shared/logger";
import { safeShellQuote } from "@minsky/shared/exec";
import {
  installDependencies as defaultInstallDependencies,
  installNestedDependencies,
  detectPackageManager,
} from "../utils/package-manager";
import { type GitServiceInterface } from "../git";
import { normalizeRepoName } from "../repo-utils";
import { TASK_STATUS, type TaskServiceInterface } from "../tasks";
import type { TaskStatus } from "../tasks/taskConstants";
import { TaskOwnershipError } from "../tasks/task-ownership-write";
import { StatusWriteDidNotPersistError, type TaskStatusSnapshot } from "../tasks/types";
import { type WorkspaceUtilsInterface } from "../workspace";
import { createTaskFromDescription } from "../templates/session-templates";
import type { SessionProviderInterface, SessionRecord, Session } from "../session";
import { validateQualifiedTaskId, formatTaskIdForDisplay } from "../tasks/task-id-utils";
import { RepositoryBackendType } from "../repository";
import {
  generateSessionId,
  isQualifiedTaskId,
  isUuidSessionId,
  taskIdToBranchName,
} from "../tasks/task-id";
import { deriveSessionLiveness, SessionStatus } from "./types";
import { PlanningWorkspaceCondition } from "./planning-workspace-condition";
import type { ScopeResolverDb } from "../project/scope-resolver";
import { sessionStartBlockedReason } from "./session-startability";
import type { SessionLaunchIntent } from "./session-startability";
import type { SessionActorResult } from "./session-actor";
import {
  compileWithoutThrowing,
  describeCompileOutcome,
  snapshotWithoutThrowing,
  type CheckoutCompileOutcome,
  type CompileCheckout,
  type SnapshotWorktree,
} from "../compile/run-checkout-compile";

/**
 * Domain-level extension of the zod-derived start params (mt#2986): launch
 * intent is deliberately NOT in the schema — the MCP boundary rejects
 * undeclared params (mt#2778), so only direct domain callers (the cockpit
 * driven-session launch) can assert "principal-driven".
 */
export type SessionStartParametersWithIntent = SessionStartParameters & {
  launchIntent?: SessionLaunchIntent;
  /**
   * The directory the CALLER is in, for the "cannot start a session from inside
   * another session" refusal (mt#5417). Domain-only, like `launchIntent`.
   *
   * Absent means "no caller location is observable" and the refusal is skipped.
   * That is the MCP case: the daemon serving the call is not where the caller is,
   * and the location it used to read here — its own inherited `PWD` — was the
   * shell of whoever last RESTARTED it. Three refusals on 2026-12-18 named a
   * session directory no caller was in. The CLI adapter supplies this; nothing
   * running inside the daemon does.
   */
  callerDir?: string;
  /** Distinguish the service's default installer from an explicit creation option. */
  packageManagerDefaulted?: boolean;
  /** Adapter-provided signal for correlating workspace activity. */
  callerActorId?: string;
};

/**
 * What happened to the dependency-install step of `session start` (mt#5065).
 *
 * Until this existed the outcome reached only stderr: a failed `bun install`
 * logged `Warning: Dependency installation failed…` and the command returned
 * `success: true` with nothing else, so an agent reading the tool result — the
 * one party watching — could not tell "deps installed" from "deps failed".
 * Measured on the mt#4705 cold-agent run against a shell project: the install
 * failed on `Bun could not find a package.json`, the session reported success,
 * and the agent's own final report never mentioned it.
 *
 * - `installed` — the manager ran to completion.
 * - `skipped` — nothing was attempted, and `reason` says why: the caller passed
 *   `skipInstall`, or the workspace has no `package.json` (a shell or Go
 *   project is not an edge case; it is the normal shape of a non-JS repo).
 * - `failed` — the manager ran and did not complete; `error` is what it said.
 *   The session is still returned: its workspace is usable, and the caller now
 *   knows to install by hand.
 */
export type SessionDependencyOutcome =
  | { status: "installed"; packageManager: "bun" | "npm" | "yarn" | "pnpm" | "unknown" }
  | { status: "skipped"; reason: "skipInstall" | "no-manifest" | "reused" }
  | { status: "failed"; error: string };

/**
 * A started session plus what the start did to its workspace: the install outcome, and the outcome
 * of generating the files compiled from `.minsky/` (mt#6301). A failed compile is a warning in
 * `compile`, never a failed start.
 */
export type SessionStartResult = Session & {
  /** The task advanced using the existing checkout. No workspace was created. */
  reused?: true;
  dependencies: SessionDependencyOutcome;
  compile: CheckoutCompileOutcome;
};

export interface StartSessionDependencies {
  isManaged?: ManagedPathCheck;
  sessionDB: SessionProviderInterface;
  gitService: GitServiceInterface;
  taskService: TaskServiceInterface;
  workspaceUtils: WorkspaceUtilsInterface;
  /** Reads repository backend (URL + type) from project config written by `minsky init`. */
  getRepositoryBackend: () => Promise<{
    repoUrl: string;
    backendType: RepositoryBackendType;
    github?: { owner: string; repo: string };
  }>;
  /**
   * Optional database connection for project-scope resolution (ADR-021, mt#2416).
   * When provided, the session writer resolves the current project and stamps
   * `project_id` on the new session row. When absent (e.g. in-memory test doubles
   * that don't wire a DB), stamping is skipped — inserts stay nullable, preserving
   * current behavior for hosted/cockpit no-single-repo scenarios.
   */
  db?: ScopeResolverDb;
  /**
   * mt#3106 (PR #2376 R1): optional persistence provider — the same carrier
   * the delete/cleanup command factories thread (mt#2487 pattern). The
   * recover-path gate consumes it via `presenceRepositoryFromProvider` when
   * present, falling back to `db`. The production `session.start` command
   * already resolves `db` from this provider (basic-commands.ts, mt#2416
   * project-scope stamping), so the production path has presence access
   * whenever persistence is up.
   */
  persistenceProvider?: { getDatabaseConnection?: () => Promise<unknown> };
  /**
   * mt#3106: test seam for the recover-path guarded delete's live-actor gate
   * (mt#3103/mt#3105, ask#6273 semantics). Defaults to the real
   * `resolveSessionActor` reading presence claims via `persistenceProvider`
   * or `db`. With NEITHER, the gate fail-closes (store-unavailable → refuse) —
   * DELIBERATE: a context with no persistence access at all cannot read the
   * session store either, so an un-gated destructive delete there is exactly
   * the blind-delete shape this family closes; the refusal message names the
   * explicit override path.
   */
  resolveActor?: (sessionId: string) => Promise<SessionActorResult>;
  /** Optional filesystem adapter for testing to avoid real fs operations */
  fs?: {
    exists: (path: string) => boolean | Promise<boolean>;
    rm: (path: string, options: { recursive: boolean; force: boolean }) => Promise<void>;
  };
  /**
   * mt#5065: injectable install step, defaulting to the real one — the same
   * seam `session-update-operations.ts` already has. Lets a test observe how a
   * FAILED install is folded into the returned payload without spawning a
   * package manager, which is otherwise the only way to reach that branch.
   */
  installDependencies?: typeof defaultInstallDependencies;
  /** Replaceable in tests: the compile of the new workspace. Defaults to the real one. */
  compileCheckout?: CompileCheckout;
  /** Replaceable in tests: how the new workspace is read before the install. */
  snapshotWorktree?: SnapshotWorktree;
}

/**
 * Validated context returned by the precondition phase.
 * Contains all derived values needed by the mutation phase.
 * Once this is returned, all validation has passed and side effects may begin.
 */
interface ValidatedSessionContext {
  sessionId: string;
  taskId: string | undefined;
  repoUrl: string;
  backendType: RepositoryBackendType;
  cloneSource: string;
  referenceRepo: string | undefined;
  branchName: string;
  normalizedRepoName: string;
  sessionDir: string;
  /**
   * True when `--recover` found the task's branch on the remote, so the session
   * must be based on THAT branch's tip rather than the clone's default HEAD
   * (mt#3166).
   */
  recoverFromRemoteBranch: boolean;
  /**
   * The task as the gate saw it. Set only when the service checks conversation ownership and this
   * start updates the status. The status write must match it, so it is never read again.
   */
  checkedTask?: TaskStatusSnapshot;
}

/** Read what the gate and the conditional write both use, or refuse if either is unavailable. */
async function readCheckedTask(
  taskService: TaskServiceInterface,
  taskId: string
): Promise<TaskStatusSnapshot> {
  if (!taskService.getTaskStatusSnapshot || !taskService.setTaskStatusIfUnchanged) {
    throw new TaskOwnershipError(taskId, "unsupported-backend");
  }
  const snapshot = await taskService.getTaskStatusSnapshot(taskId);
  if (!snapshot) {
    throw new ResourceNotFoundError(`Task ${taskId} not found`, "task", taskId);
  }
  return snapshot;
}

/**
 * The status this start writes, or null when it writes none.
 *
 * - implementation kind: READY → IN-PROGRESS (the planning gate is complete)
 * - umbrella kind: PLANNING → IN-PROGRESS (there is no READY state)
 * - IN-PROGRESS is written again, which is how ownership of a repeated start gets checked
 * - mt#2986: a principal-driven launch on a TODO task means planning is what is now happening, so
 *   it goes to PLANNING and no further. IN-PROGRESS is reserved for implementation starting.
 */
function statusWrittenByStart(
  currentStatus: string | undefined,
  kind: string,
  intent: SessionLaunchIntent | undefined
): TaskStatus | null {
  if (intent === "principal-driven" && currentStatus === TASK_STATUS.TODO) {
    return TASK_STATUS.PLANNING;
  }
  const precursor = kind === "umbrella" ? TASK_STATUS.PLANNING : TASK_STATUS.READY;
  return currentStatus === TASK_STATUS.IN_PROGRESS || currentStatus === precursor
    ? TASK_STATUS.IN_PROGRESS
    : null;
}

async function warnAboutUncheckedCriteria(
  taskService: TaskServiceInterface,
  taskId: string
): Promise<void> {
  try {
    const specResult = await taskService.getTaskSpecContent(taskId);
    if (!specResult) return;
    const uncheckedCriteria = specResult.content
      .split("\n")
      .filter((line) => /^\s*- \[ \]/.test(line))
      .map((line) => line.trim());
    if (uncheckedCriteria.length > 0) {
      log.cliWarn(
        `Warning: Task ${taskId} has ${uncheckedCriteria.length} unchecked success criteria:\n${uncheckedCriteria
          .map((c) => `  ${c}`)
          .join("\n")}`
      );
    }
  } catch (_specError) {
    // intentional-swallow: the warning is advice, so an unreadable spec must not stop the start
  }
}

/**
 * Write the start's status against the task the gate checked.
 *
 * @throws when the service refuses the conversation, or the task changed since the check
 */
async function transitionCheckedTask(
  taskService: TaskServiceInterface,
  taskId: string,
  checked: TaskStatusSnapshot,
  intent: SessionLaunchIntent | undefined
): Promise<void> {
  // A stored NULL status is displayed, and gated, as TODO.
  const fromStatus = checked.status ?? TASK_STATUS.TODO;
  const toStatus = statusWrittenByStart(fromStatus, checked.kind, intent);
  if (!toStatus) return;
  if (!taskService.setTaskStatusIfUnchanged) {
    throw new TaskOwnershipError(taskId, "unsupported-backend");
  }
  if (fromStatus === TASK_STATUS.READY) await warnAboutUncheckedCriteria(taskService, taskId);

  const outcome = await taskService.setTaskStatusIfUnchanged(taskId, checked, toStatus);
  if (outcome.recordsAffected === 0 && outcome.replayed !== true) {
    throw new StatusWriteDidNotPersistError({
      taskId,
      fromStatus,
      toStatus,
      recordsAffected: outcome.recordsAffected,
    });
  }
}

/**
 * Does `refs/heads/<branchName>` exist on the remote? (mt#3166)
 *
 * Queries `origin` from `probeDir` rather than a bare URL (PR #2299 R1): this
 * repo is private, so a bare-URL `ls-remote` would re-authenticate from scratch
 * and fail, while `origin` carries the credentials that directory is already
 * configured with. `probeDir` is the main workspace (or the auto-detected
 * reference clone, which was selected precisely BECAUSE its origin resolves to
 * the same repo) — both are real git repositories with this repo as `origin`.
 *
 * Read-only — safe to call from the precondition phase.
 *
 * A FAILED probe is not evidence of absence. Treating it as absence would turn a
 * transient network error — or a probe directory that isn't the repo we expect —
 * into "nothing to recover" and refuse a recovery that should have succeeded, so
 * this throws instead of returning false.
 */
async function remoteBranchExists(
  deps: StartSessionDependencies,
  probeDir: string,
  repoUrl: string,
  branchName: string
): Promise<boolean> {
  try {
    const output = await deps.gitService.execInRepository(
      probeDir,
      `git ls-remote --heads origin ${safeShellQuote(`refs/heads/${branchName}`)}`
    );
    // `ls-remote` exits 0 for BOTH present and absent refs — verified live
    // against this repo — so presence is decided by output, never exit status.
    return output.trim().length > 0;
  } catch (err) {
    throw new MinskyError(
      `Could not determine whether the remote branch '${branchName}' exists ` +
        `(ls-remote for ${repoUrl} from ${probeDir} failed): ${getErrorMessage(err)}\n\n` +
        `Recovery is refused rather than guessed — a failed probe is not evidence the branch ` +
        `is absent. Re-run once the remote is reachable.`
    );
  }
}

/**
 * Phase 1: Validate all preconditions and derive context.
 *
 * This function MUST NOT perform any side effects (no git clone, no DB writes,
 * no filesystem mutations). It may only read state and throw on invalid conditions.
 * Returns a ValidatedSessionContext that the mutation phase consumes.
 *
 * Structural invariant: if this function throws, the system state is unchanged.
 */
/**
 * Is this `repo` argument a local filesystem path rather than a remote URL?
 * (mt#4758 — decides whether it can serve as a `--reference` source.)
 */
function isLocalPathArg(repo: string): boolean {
  return !/^[a-z][a-z0-9+.-]*:\/\//i.test(repo) && !/^git@/i.test(repo);
}

/**
 * Which `owner/repo` does a `repo` argument name? (mt#4758)
 *
 * A URL is parsed directly; a local path is asked for its `origin`. Returns
 * `undefined` when the argument cannot be classified — `decideSessionIdentity`
 * deliberately treats that as "cannot contradict" rather than refusing, so an
 * unreadable path never blocks a session that would otherwise work.
 */
async function deriveRepoArgSlug(
  repo: string,
  deps: StartSessionDependencies
): Promise<string | undefined> {
  const { extractOwnerRepo } = await import("../project/slug");

  if (!isLocalPathArg(repo)) return extractOwnerRepo(repo) ?? undefined;

  try {
    const remote = (
      await deps.gitService.execInRepository(repo, "git remote get-url origin")
    ).trim();
    return remote ? (extractOwnerRepo(remote) ?? undefined) : undefined;
  } catch (err) {
    log.debug("[session.start] could not read origin for repo argument (mt#4758)", {
      repo,
      error: getLoggableErrorSummary(err),
    });
    return undefined;
  }
}

/**
 * Resolve the repository URL that defines this session's IDENTITY (mt#4758).
 *
 * Throws a {@link MinskyError} when an explicit `repo` names a different
 * repository than the identity resolves to. That refusal is the deliverable:
 * every recorded instance of this defect family failed by silently SUCCEEDING,
 * leaving the caller nothing to act on.
 *
 * The db acquisition mirrors `executeMutations`' fallback (mt#2697) — prefer
 * `deps.db`, else a one-shot provider — and is kept in its own try/finally so a
 * refusal from the decision below propagates rather than being swallowed by the
 * acquisition's error handling.
 */
async function resolveSessionIdentity(args: {
  task?: string;
  repo?: string;
  configRepoUrl: string;
  configBackendType: RepositoryBackendType;
  deps: StartSessionDependencies;
}): Promise<{ repoUrl: string; backendType: RepositoryBackendType }> {
  const { task, repo, configRepoUrl, configBackendType, deps } = args;
  const { decideSessionIdentity, isGithubRepoUrl, resolveTaskProjectRepo } = await import(
    "../project/task-project-repo"
  );
  const { extractOwnerRepo } = await import("../project/slug");

  let taskProject: Awaited<ReturnType<typeof resolveTaskProjectRepo>>;
  let ownedProvider: import("../persistence/types").PersistenceProvider | undefined;
  let db: unknown = deps.db;

  try {
    if (!db) {
      const { isConfigurationInitialized } = await import("../configuration/index");
      const { resolvePersistenceProvider } = await import("../persistence/factory");
      const provider = isConfigurationInitialized() ? await resolvePersistenceProvider() : null;
      if (provider) {
        ownedProvider = provider;
        db = await provider.getDatabaseConnection?.();
      }
    }
    if (db) {
      taskProject = await resolveTaskProjectRepo(task, db, "session.start");
    }
  } catch (err: unknown) {
    // Best-effort: with no reachable db the session keeps today's
    // config-derived identity rather than failing to start.
    log.debug("[session.start] project identity unavailable; using config-derived identity", {
      error: getLoggableErrorSummary(err),
    });
  } finally {
    if (ownedProvider) {
      try {
        await ownedProvider.close();
      } catch (closeErr: unknown) {
        log.debug("[session.start] failed to close identity-resolution provider (swallowed)", {
          error: getLoggableErrorSummary(closeErr),
        });
      }
    }
  }

  const decision = decideSessionIdentity({
    configRepoUrl,
    taskProject,
    explicitRepo: repo,
    explicitRepoSlug: repo ? await deriveRepoArgSlug(repo, deps) : undefined,
    configSlug: extractOwnerRepo(configRepoUrl) ?? undefined,
  });

  if (decision.kind === "refuse") {
    throw new MinskyError(decision.message);
  }

  if (decision.kind === "config") {
    return { repoUrl: decision.repoUrl, backendType: configBackendType };
  }

  // PR #3516 R1: the BACKEND must follow the identity, not stay on server
  // config. Taking the URL from the project while leaving `backendType` on the
  // server's config reproduces this task's own defect one field over — a
  // server configured `local` would mark a GitHub-backed project's session
  // non-GitHub, and the SC3 guard below would then let a local path become
  // `origin`. The `projects` table has no backend column, so the URL is the
  // signal; `isGithubRepoUrl` is the same test the detection module uses.
  // `RepositoryBackendType` has no non-forge member (GITHUB / GITLAB /
  // BITBUCKET only), so there is nothing to downgrade TO for a URL that names
  // no forge — and inventing one would be a wider change than this finding
  // asks for. The asymmetry is deliberate and it covers the reported hazard,
  // which is directional: the danger is a GitHub-backed project being marked
  // NON-github (SC3's guard then admits a local-path origin). A GitHub URL
  // therefore always resolves GITHUB; anything else keeps the server's answer,
  // which is exactly today's behavior for that case.
  const backendType = isGithubRepoUrl(decision.repoUrl)
    ? RepositoryBackendType.GITHUB
    : configBackendType;

  log.debug("[session.start] identity resolved from the task's project (mt#4758)", {
    task,
    project: decision.project.slug,
    repoUrl: decision.repoUrl,
    backendType,
    configRepoUrl,
    configBackendType,
  });

  return { repoUrl: decision.repoUrl, backendType };
}

function workspaceActorResolver(deps: StartSessionDependencies, actorId?: string) {
  if (deps.resolveActor) return deps.resolveActor;
  return async (id: string) => {
    const { resolveSessionActor, presenceRepositoryFromProvider } = await import("./session-actor");
    return resolveSessionActor(
      id,
      {
        getRepository: async () => {
          const viaProvider = await presenceRepositoryFromProvider(deps.persistenceProvider);
          if (viaProvider) return viaProvider;
          if (!deps.db) return null;
          const { buildPresenceClaimRepository } = await import("../presence/index");
          return buildPresenceClaimRepository(deps.db);
        },
      },
      { actorId }
    );
  };
}

/** A planning checkout may advance its task, but must never enter clone or cleanup. */
interface ExistingWorkspace {
  existing: SessionRecord;
  callerActorId?: string;
  taskId: string;
  root: string;
  head: string;
}

function cannotReuse(reason: string): never {
  throw new MinskyError(
    `Cannot reuse this workspace. ${reason} Check the task and full workspace ID with minsky session list.`
  );
}

function checkReuseRequest(
  params: SessionStartParametersWithIntent,
  existing: SessionRecord
): string {
  const { task, sessionId } = params;
  if (
    !task ||
    !isQualifiedTaskId(task) ||
    validateQualifiedTaskId(task) !== task ||
    existing.taskId !== task ||
    !sessionId ||
    !isUuidSessionId(sessionId) ||
    existing.sessionId !== sessionId
  ) {
    cannotReuse("Specify the matching qualified task and full workspace UUID.");
  }
  if (
    params.recover ||
    params.noStatusUpdate ||
    params.skipInstall ||
    params.description !== undefined ||
    params.branch !== undefined ||
    params.repo !== undefined ||
    (params.packageManager !== undefined && !params.packageManagerDefaulted)
  ) {
    cannotReuse("Omit recovery, creation and skip options when advancing the task.");
  }
  return task;
}

async function inspectWorkspace(
  existing: SessionRecord,
  taskId: string,
  repoUrl: string,
  deps: StartSessionDependencies,
  callerActorId?: string
): Promise<ExistingWorkspace> {
  const matches = await deps.sessionDB.listSessions({ taskId });
  const row = matches[0];
  if (
    matches.length !== 1 ||
    !row ||
    row.sessionId !== existing.sessionId ||
    row.createdAt !== existing.createdAt ||
    row.repoPath !== existing.repoPath ||
    row.branch !== existing.branch ||
    row.taskId !== taskId ||
    row.repoUrl !== repoUrl ||
    row.repoUrl !== existing.repoUrl ||
    row.projectId !== existing.projectId
  ) {
    cannotReuse("The task must have exactly one matching workspace in this repository.");
  }
  const liveness = deriveSessionLiveness(row);
  // Closed rows also report healthy liveness. A missing or malformed timestamp
  // cannot establish that the checkout is live, even if the age comparison passes.
  if (
    (row.status !== SessionStatus.CREATED && row.status !== SessionStatus.ACTIVE) ||
    row.prState?.mergedAt ||
    row.prState?.exists ||
    row.prBranch ||
    row.pullRequest ||
    row.prApproved ||
    !Number.isFinite(Date.parse(row.lastActivityAt || row.createdAt)) ||
    liveness === "orphaned"
  ) {
    cannotReuse("The workspace must be active and have no pull request.");
  }
  if (liveness === "stale") {
    // Ordinary work refreshes presence without writing a commit checkpoint. Process IDs
    // may be shared, so this only establishes activity. The explicit pair is still required.
    if (!callerActorId || callerActorId !== row.agentId) {
      cannotReuse("Cannot confirm the caller's activity in the older workspace.");
    }
    const activity = await workspaceActorResolver(deps, callerActorId)(row.sessionId);
    if (activity.verdict !== "live" || activity.actorId !== callerActorId) {
      cannotReuse("Cannot confirm recent matching activity in the older workspace.");
    }
  }

  // Resolving a managed path can remount its backing volume. This handoff
  // validates an ordinary checkout and changes only the task status.
  assertOrdinaryWorkspace(
    row.repoPath || getSessionDir(row.sessionId),
    row.sessionId,
    deps.isManaged
  );
  const root = await deps.sessionDB.getRepoPath(row);
  const exists = deps.fs?.exists ?? existsSync;
  if (!root || !(await exists(join(root, ".git")))) {
    cannotReuse("The recorded checkout is missing.");
  }
  const origin = await deps.gitService.execInRepository(root, "git remote get-url --all origin");
  const branch = await deps.gitService.getCurrentBranch(root);
  const revision = await deps.gitService.execInRepository(
    root,
    "git rev-parse --show-toplevel HEAD"
  );
  const [top, head, extra] = revision.trim().split("\n");
  // The Postgres record does not persist branch. In that case require the
  // ordinary task branch rather than guessing which custom branch was intended.
  if (
    origin.trim() !== repoUrl ||
    branch !== (row.branch ?? taskIdToBranchName(taskId)) ||
    top !== root ||
    !head ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ||
    extra !== undefined
  ) {
    cannotReuse("The checkout root, branch, commit or origin does not match.");
  }
  const task = await deps.taskService.getTask(taskId);
  if (
    !task ||
    task.id !== taskId ||
    (task.projectId ?? undefined) !== row.projectId ||
    (task.kind ?? "implementation") !== "implementation" ||
    task.status !== TASK_STATUS.READY
  ) {
    cannotReuse("Only a matching READY implementation task can advance.");
  }
  return { existing: row, taskId, root, head, callerActorId };
}

async function advanceExistingWorkspace(
  checked: ExistingWorkspace,
  deps: StartSessionDependencies
): Promise<SessionStartResult> {
  const { existing, taskId } = checked;
  const current = await inspectWorkspace(
    existing,
    taskId,
    existing.repoUrl,
    deps,
    checked.callerActorId
  );
  if (current.root !== checked.root || current.head !== checked.head) {
    cannotReuse("The checkout changed during validation.");
  }
  const projectId = current.existing.projectId ?? null;
  const planningWorkspace = new PlanningWorkspaceCondition(current.existing);
  if ((await deps.taskService.getTaskStatus(taskId)) !== TASK_STATUS.READY) {
    cannotReuse("The task is no longer READY.");
  }
  if (typeof deps.taskService.setTaskStatusIfUnchanged !== "function") {
    cannotReuse("This task service does not support conditional status changes.");
  }
  // A competing resume, close or project move can land after the last read.
  // Only the caller that changed the matching READY task may report success.
  const outcome = await deps.taskService.setTaskStatusIfUnchanged(
    taskId,
    {
      status: TASK_STATUS.READY,
      kind: "implementation",
      projectId,
      planningWorkspace,
    },
    TASK_STATUS.IN_PROGRESS
  );
  if (
    outcome.recordsAffected !== 1 ||
    (await deps.taskService.getTaskStatus(taskId)) !== TASK_STATUS.IN_PROGRESS
  ) {
    cannotReuse("Could not confirm the transition to IN-PROGRESS.");
  }
  return {
    sessionId: existing.sessionId,
    repoUrl: existing.repoUrl,
    repoName: existing.repoName,
    taskId,
    reused: true,
    dependencies: { status: "skipped", reason: "reused" },
    compile: { status: "skipped", reason: "reused" },
  };
}

async function validatePreconditions(
  params: SessionStartParametersWithIntent,
  deps: StartSessionDependencies
): Promise<ValidatedSessionContext | ExistingWorkspace> {
  const {
    sessionId: inputSessionId,
    repo,
    task,
    description,
    branch,
    noStatusUpdate,
    quiet,
  } = params;

  // mt#5417: only a CALLER-supplied location is checked — never this process's
  // own PWD or cwd, which in a long-lived daemon describe the daemon, not the
  // caller. See `callerDir` on `SessionStartParametersWithIntent`.
  const { callerDir } = params;
  if (callerDir && (await deps.workspaceUtils.isSessionWorkspace(callerDir))) {
    throw new MinskyError(`Cannot start session from within another session.

Current location: ${callerDir}

Navigate to your main workspace and try again:
  minsky session start --task <id>`);
  }

  // Resolve explicit identifiers before a description can create a task. A
  // matching lookup can also be an alias, which must not authorize reuse.
  const existing = inputSessionId ? await deps.sessionDB.getSession(inputSessionId) : null;
  const boundTask = existing ? checkReuseRequest(params, existing) : undefined;

  // A local checkout to run read-only git probes in (the reference-clone lookup and
  // the --recover remote-branch probe). The CLI's own location, as before; in the
  // daemon, its cwd — never its inherited PWD, which mt#5417 found pointing into
  // another conversation's session workspace.
  const localRepoDir = callerDir ?? process.cwd();

  // Determine repo URL and backend type from project config (written by `minsky init`).
  const configBackend = await deps.getRepositoryBackend();

  // mt#4758: a session's IDENTITY comes from the TASK's project, not from
  // whichever repository this MCP server happens to have been booted in.
  // Before this, `repo` fed only `cloneSource` while every record field came
  // from config — so a cross-project call SUCCEEDED and produced a session
  // whose files were one repository and whose record was another.
  //
  // `resolveSessionIdentity` THROWS when an explicit `repo` contradicts the
  // resolved identity; that refusal is the point, since every recorded instance
  // of this family failed by silently succeeding. See `task-project-repo.ts`.
  const { repoUrl, backendType } = await resolveSessionIdentity({
    task,
    repo,
    configRepoUrl: configBackend.repoUrl,
    configBackendType: configBackend.backendType,
    deps,
  });

  if (existing && boundTask) {
    return inspectWorkspace(existing, boundTask, repoUrl, deps, params.callerActorId);
  }

  // mt#4758 SC3: for a GitHub-backed project the clone's `origin` must be the
  // forge URL, never a local filesystem path — a local-path origin makes a push
  // write to the operator's working copy instead of the forge. An explicit
  // `repo` that names the same repository is a FETCH SOURCE, which is the role
  // `--reference` already has here, so it is routed there rather than to
  // `origin`. A non-GitHub backend legitimately clones from a path, so it keeps
  // today's behavior.
  const isGithubBacked = backendType === RepositoryBackendType.GITHUB;
  const cloneSource = repo && !isGithubBacked ? repo : repoUrl;

  // Auto-detect local workspace for --reference clone optimization.
  let referenceRepo: string | undefined;
  if (repo && isGithubBacked && isLocalPathArg(repo)) {
    // Agreement with the identity was established above (a contradiction threw),
    // so this path is a local checkout of the very repository being cloned.
    referenceRepo = repo;
    log.debug("Using explicit repo argument as reference clone source (mt#4758)", {
      referenceRepo,
    });
  } else if (!repo) {
    try {
      const { getConfiguration } = await import("../configuration/index");
      const cfg = getConfiguration() as { workspace?: { mainPath?: string } };
      const candidatePath = cfg.workspace?.mainPath || localRepoDir;

      const localRemote = (
        await deps.gitService.execInRepository(candidatePath, "git remote get-url origin")
      ).trim();
      if (localRemote) {
        const { normalizeRepositoryUri } = await import("../uri-utils");
        const opts = { validateLocalExists: false };
        const localName = normalizeRepositoryUri(localRemote, opts).name;
        const configName = normalizeRepositoryUri(repoUrl, opts).name;
        if (localName === configName) {
          referenceRepo = candidatePath;
          log.debug("Using local workspace as reference clone source", { referenceRepo });
        }
      }
    } catch {
      // Config not available or detection failed — skip optimization
    }
  }

  // Determine the session ID using task ID if provided
  let sessionId = inputSessionId;
  let taskId: string | undefined = task;
  const checksOwnership = deps.taskService.conversationOwnershipEnabled === true && !noStatusUpdate;
  let checkedTask: TaskStatusSnapshot | undefined;

  // Auto-create task if description is provided but no task ID
  if (description && !taskId) {
    const taskSpec = createTaskFromDescription(description);
    const createdTask = await deps.taskService.createTaskFromTitleAndSpec(
      taskSpec.title,
      taskSpec.description,
      // mt#5136: a session that mints its own task from `--description` is an
      // agent channel — the same actor that starts the session files it.
      { origin: "agent" }
    );
    taskId = createdTask.id;
    // Auto-created tasks skip planning and go straight to READY
    await deps.taskService.setTaskStatus(taskId, TASK_STATUS.PLANNING);
    await deps.taskService.setTaskStatus(taskId, TASK_STATUS.READY);
    if (!quiet) {
      log.cli(`Created task ${taskId}: ${taskSpec.title}`);
    }
  }

  if (taskId && !sessionId) {
    // Normalize the task ID format using Zod validation
    let normalizedTaskId: string;
    try {
      normalizedTaskId = TaskIdSchema.parse(taskId);
    } catch (validationError) {
      const manualNormalized = validateQualifiedTaskId(taskId);
      if (manualNormalized) {
        normalizedTaskId = manualNormalized;
      } else {
        throw new ValidationError(
          `Invalid task ID format: '${taskId}'. Please provide either a qualified task ID (md#123, gh#456) or legacy format (123, task#123, #123).`
        );
      }
    }
    taskId = normalizedTaskId;

    // Verify the task exists
    const taskObj = await deps.taskService.getTask(normalizedTaskId);
    if (!taskObj) {
      throw new ResourceNotFoundError(`Task ${taskId} not found`, "task", taskId);
    }

    if (checksOwnership) {
      checkedTask = await readCheckedTask(deps.taskService, normalizedTaskId);
    }

    // state-ops tasks never take a session (mt#455): they are no-code/pure-state
    // work (investigations, triage sweeps, config-only ops) with no code
    // workspace to clone. Refuse with the no-session flow spelled out.
    const startKind = checkedTask?.kind ?? (taskObj.kind || "implementation");
    if (startKind === "state-ops") {
      throw new ValidationError(
        `Task ${normalizedTaskId} is kind "state-ops" — it runs without a session. ` +
          `Work in the main agent context: transition READY → IN-PROGRESS via tasks_status_set, ` +
          `record findings in the spec (tasks_spec_patch, '## Findings' / '## Outcome' / ` +
          `'## Closeout evidence'), then set DONE (the evidence section is required). See ` +
          `docs/task-kinds.md §state-ops (mt#455).`,
        undefined,
        undefined
      );
    }

    // work-package tasks never take a session of their own (ADR-046, mt#2911):
    // a package is a claimable BUNDLE — you claim it (tasks claim), then start
    // sessions on its member tasks individually. A session bound to the bundle
    // itself would have no single branch to own.
    if (startKind === "work-package") {
      throw new ValidationError(
        `Task ${normalizedTaskId} is kind "work-package" — a claimable bundle, not a session ` +
          `target. Claim it first (tasks claim ${normalizedTaskId}), then run session_start on ` +
          `its member tasks individually. See docs/task-kinds.md §work-package (ADR-046).`,
        undefined,
        undefined
      );
    }

    // Validate task status. The valid precursor for session_start is kind-aware:
    // - implementation kind: requires READY (planning gate must complete first)
    // - umbrella kind: requires PLANNING (no READY state in the umbrella workflow;
    //   PLANNING → IN-PROGRESS is the direct transition per mt#1812's workflow registry)
    // Both kinds reject TODO (must go through PLANNING regardless).
    //
    // mt#2959: the kind-aware precursor AND its user-facing message now live in
    // ONE place (sessionStartBlockedReason) so the cockpit task-detail API can
    // compute an honest Start-session affordance from the SAME logic instead of
    // dead-ending an operator on this error.
    //
    // mt#2986: the gate is intent-aware — a principal-driven launch (cockpit
    // driven session) is exempt: the gate exists to stop unplanned AUTONOMOUS
    // implementation, and the principal live-driving is the same engagement the
    // existing-workspace reuse exception already honors.
    if (!noStatusUpdate) {
      const currentStatus = checkedTask
        ? (checkedTask.status ?? TASK_STATUS.TODO)
        : await deps.taskService.getTaskStatus(normalizedTaskId);

      const blockedReason = sessionStartBlockedReason(
        currentStatus,
        startKind,
        params.launchIntent ?? "autonomous"
      );
      if (blockedReason) {
        throw new ValidationError(blockedReason, undefined, undefined);
      }
    }

    sessionId = generateSessionId();
  }

  if (!sessionId) {
    throw new ValidationError("Session ID could not be determined from task ID");
  }

  // A caller that names the session id skips the task checks above, but not the ownership check.
  if (taskId && checksOwnership && !checkedTask) {
    checkedTask = await readCheckedTask(deps.taskService, taskId);
  }

  // The session's branch name is a pure function of the task (or the explicit
  // --branch / sessionId fallback). Derived HERE, before the collision checks
  // below, because the `--recover` gate needs it to probe the remote — and that
  // probe must happen BEFORE the stale-session delete, so a refusal can't leave
  // the record already destroyed.
  const branchName = branch || (taskId ? taskIdToBranchName(taskId) : sessionId);

  // Check if session already exists
  const existingSession = await deps.sessionDB.getSession(sessionId);
  if (existingSession) {
    throw new MinskyError(`Session '${sessionId}' already exists`);
  }

  // Check if a session already exists for this task.
  //
  // mt#2697: pushes the taskId filter down to sessionDB.listSessions({ taskId })
  // (same normalization codepath, same storage-layer query builder) instead of
  // fetching every session and matching in JS with strict equality. This is
  // deliberately UNSCOPED by project (no projectScope passed) — "is this task
  // already in use" is a global collision check, not a project-scoped browse.
  // session.list's task-filtered query (basic-commands.ts createSessionListCommand)
  // mirrors this same unscoped-when-task-filtered behavior so the two surfaces
  // can never structurally diverge on which rows count as "active" for a task.
  //
  // mt#3166: resolved HERE, before the recover gate below, because "is there
  // anything to recover" depends on it — and because the gate must be able to
  // refuse BEFORE the stale-record delete, not after.
  const existingSessions = taskId ? await deps.sessionDB.listSessions({ taskId }) : [];
  const taskSession = existingSessions[0];
  const sessionDir = getSessionDir(sessionId);
  assertOrdinaryWorkspace(sessionDir, sessionId, deps.isManaged);
  if (params.recover) {
    // Recovery is destructive for ordinary stale clones. A missing mount or a
    // failed owner lookup is never grounds to replace an existing allocation.
    for (const previous of existingSessions) {
      assertOrdinaryWorkspace(
        previous.repoPath || getSessionDir(previous.sessionId),
        previous.sessionId,
        deps.isManaged
      );
    }
  }

  // mt#3166: `--recover` is honored or explicitly REFUSED on every path.
  //
  // It used to be read only inside the `if (taskSession)` branch below, so a
  // recover for a task with NO session record fell straight through to an
  // ordinary fresh start branched off the clone's HEAD (main) — a silent
  // substitution wearing the name of a recovery. The same fall-through also
  // discarded a task's remote branch when one existed.
  //
  // Recovery legitimately means one of two things, and BOTH are honored:
  //   (a) reclaim the task's branch — its remote branch still exists; or
  //   (b) clear an abandoned session record and start over — no branch, but
  //       there IS a record to clean up (the mt#2895 interrupted-start shape).
  // Only when NEITHER holds is there genuinely nothing to recover. Refusing on
  // (b) would trap the operator: plain `session start` blocks on the abandoned
  // record, and `--recover` would decline to clear it.
  let recoverFromRemoteBranch = false;
  if (params.recover) {
    if (!taskId) {
      throw new ValidationError(
        "--recover requires --task: recovery is defined against a task's branch " +
          "(task/<id>), and without a task there is no branch to recover from."
      );
    }

    const probeDir = referenceRepo ?? localRepoDir;
    const branchIsOnRemote = await remoteBranchExists(deps, probeDir, repoUrl, branchName);

    if (!branchIsOnRemote && !taskSession) {
      throw new MinskyError(
        `Nothing to recover for ${formatTaskIdForDisplay(taskId)}: there is no session record ` +
          `for it AND no remote branch '${branchName}' on ${repoUrl}.\n\n` +
          `The task may already be merged — post-merge cleanup deletes the session AND the ` +
          `branch by design, so "session gone + branch gone" is the NORMAL shape of a merged ` +
          `task, not a fault. Check the task status or the PR's merge state first.\n\n` +
          `To start fresh work on this task instead (a new branch off main):\n` +
          `  minsky session start --task ${formatTaskIdForDisplay(taskId)}`
      );
    }

    // Absent on the remote but a record exists → case (b): clear the record and
    // start fresh off main. Present → case (a): base the session on that branch.
    recoverFromRemoteBranch = branchIsOnRemote;
  }

  if (taskId && taskSession) {
    // Merged PR — always hard-block (session is frozen)
    if (taskSession.prState?.mergedAt) {
      throw new MinskyError(
        `A session for task ${formatTaskIdForDisplay(taskId)} exists ("${taskSession.sessionId}") but its PR was ` +
          `merged at ${taskSession.prState.mergedAt}. To start a new session for this task, ` +
          `delete the old one first:\n\n` +
          `  minsky session delete ${taskSession.sessionId}\n` +
          `  minsky session start --task ${formatTaskIdForDisplay(taskId)}`
      );
    }

    const liveness = deriveSessionLiveness(taskSession);

    // Stale/orphaned with --recover: delete the old session and proceed
    if ((liveness === "stale" || liveness === "orphaned") && params.recover) {
      log.cli(`Recovering abandoned session "${taskSession.sessionId}" (liveness: ${liveness})...`);

      // mt#3106: route through the GUARDED delete — mt#3021's git-state guard
      // + mt#3105's live-actor gate (ask#6273 four-branch semantics) — instead
      // of the raw `sessionDB.deleteSession`, which removed the DB record while
      // leaving the workspace directory as a silent filesystem orphan and was
      // gated only by the sparse-checkpoint `deriveSessionLiveness` read above
      // (now a cheap pre-filter, never the authorizer: a session actively
      // worked without commits reads `stale` here yet holds fresh presence
      // claims, and the gate refuses for it).
      //
      // `gitService` is not passed: the git-state guard inside falls back to its
      // own createGitService().
      const { deleteSessionImpl } = await import("./session-lifecycle-operations");
      const resolveActor = workspaceActorResolver(deps);
      const deletion = await deleteSessionImpl(
        { sessionId: taskSession.sessionId },
        {
          sessionDB: deps.sessionDB,
          resolveActor,
        }
      );
      if (!deletion.deleted) {
        throw new MinskyError(
          `Cannot recover session "${taskSession.sessionId}" for ${formatTaskIdForDisplay(taskId)}: ` +
            `${deletion.error ?? "the guarded delete refused"}\n\n` +
            `If you are CERTAIN nobody is working in it, delete it explicitly with a recorded reason:\n` +
            `  minsky session delete --sessionId ${taskSession.sessionId} --override-reason "<why this is safe>"\n` +
            `then re-run:\n` +
            `  minsky session start --task ${formatTaskIdForDisplay(taskId)} --recover`
        );
      }
      // Fall through to create new session
    } else {
      // Build a more informative error message based on liveness
      const ageInfo = taskSession.lastActivityAt
        ? ` Last activity: ${new Date(taskSession.lastActivityAt).toISOString()}.`
        : "";
      const statusInfo = taskSession.status ? ` Status: ${taskSession.status}.` : "";

      if (liveness === "healthy") {
        throw new MinskyError(
          `A session for task ${formatTaskIdForDisplay(taskId)} is actively in use ("${taskSession.sessionId}").${statusInfo}${ageInfo} ` +
            `Another agent may be working on this task. Use the existing session, or delete it before starting a new one.`
        );
      }

      if (liveness === "idle") {
        throw new MinskyError(
          `A session for task ${formatTaskIdForDisplay(taskId)} exists ("${taskSession.sessionId}") and was recently idle.${statusInfo}${ageInfo} ` +
            `Use the existing session, or delete it before starting a new one.`
        );
      }

      // stale or orphaned (without --recover)
      throw new MinskyError(
        `A session for task ${formatTaskIdForDisplay(taskId)} appears abandoned ("${taskSession.sessionId}", liveness: ${liveness}).${statusInfo}${ageInfo}\n\n` +
          `To recover and start fresh:\n` +
          `  minsky session start --task ${formatTaskIdForDisplay(taskId)} --recover\n\n` +
          `Or to manually delete:\n` +
          `  minsky session delete ${taskSession.sessionId}`
      );
    }
  }

  // Derive computed values (pure transforms, no side effects)
  const repoName = normalizeRepoName(repoUrl);
  let normalizedRepoName = repoName;
  if (repoName.startsWith("local/")) {
    const parts = repoName.split("/");
    if (parts.length > 1) {
      normalizedRepoName = `${parts[0]}-${parts.slice(1).join("-")}`;
    }
  } else {
    normalizedRepoName = repoName.replace(/[^a-zA-Z0-9-_]/g, "-");
  }

  return {
    sessionId,
    taskId,
    repoUrl,
    backendType,
    cloneSource,
    referenceRepo,
    branchName,
    normalizedRepoName,
    sessionDir,
    recoverFromRemoteBranch,
    checkedTask,
  };
}

/**
 * Phase 2: Execute side effects using validated context.
 *
 * This function MUST NOT throw ValidationError — all validation has already
 * passed in validatePreconditions(). It performs git clone, DB writes, and
 * status transitions.
 */
async function executeMutations(
  ctx: ValidatedSessionContext,
  params: SessionStartParametersWithIntent,
  deps: StartSessionDependencies
): Promise<SessionStartResult> {
  const fsAdapter = deps.fs ?? { exists: existsSync, rm };

  const {
    sessionId,
    taskId,
    repoUrl,
    backendType,
    cloneSource,
    referenceRepo,
    branchName,
    normalizedRepoName,
    sessionDir,
    recoverFromRemoteBranch,
    checkedTask,
  } = ctx;
  const { noStatusUpdate, quiet, skipInstall, packageManager } = params;

  // Warn on deprecated skipInstall flag
  if (skipInstall) {
    log.warn(
      "⚠️  DEPRECATED: --skip-install creates a broken workspace that CANNOT pass typecheck " +
        "hooks or run tests. This flag will be removed in a future release. " +
        "Remove skipInstall from your session_start call."
    );
  }

  const checkTarget = () => assertOrdinaryWorkspace(sessionDir, sessionId, deps.isManaged);

  // Check after the asynchronous probe, even when a dangling link looks absent.
  const stale = await fsAdapter.exists(sessionDir);
  checkTarget();
  if (stale) {
    try {
      await fsAdapter.rm(sessionDir, { recursive: true, force: true });
    } catch (error) {
      throw new MinskyError(
        `Failed to clean up existing session directory: ${getErrorMessage(error)}`
      );
    }
  }

  // ADR-021 / mt#2416: resolve the current project so the new session row is
  // stamped with project_id. Mirrors resolveCurrentProjectId in taskService.ts.
  // Best-effort: never throws — when no DB is resolvable or resolution fails,
  // projectId stays undefined and the insert stays nullable (the hosted/cockpit
  // no-single-repo case, or test doubles without a real DB connection).
  //
  // mt#2697: some callers (e.g. tasks.dispatch's internally-constructed
  // SessionService) don't wire deps.db even though a DB IS resolvable in their
  // process. Fixing this here — rather than in each caller's dep wiring — means
  // every caller gets stamping whenever a DB is reachable: when deps.db is
  // absent, fall back to a self-contained, one-shot PersistenceProvider
  // (open -> resolve scope -> close) instead of skipping stamping outright.
  // Unstamped rows are invisible to session.list's default project-scoped
  // query (project_id IS NULL never matches `project_id = $scope`), which was
  // the root cause of dispatch-created CREATED sessions disappearing from
  // `session_list task:"mt#X"` while still blocking a new dispatch.
  let resolvedProjectId: string | undefined;
  let dbForScopeResolution: ScopeResolverDb | undefined = deps.db;
  let ownedPersistenceProvider: import("../persistence/types").PersistenceProvider | undefined;

  // Single try/catch/finally spans acquisition AND use of the fallback
  // provider, so every exit path — acquisition throw, getDatabaseConnection
  // throw, scope-resolution throw, or plain success — routes through the
  // same finally and closes the provider exactly once. `ownedPersistenceProvider`
  // is assigned the moment a provider is acquired (before calling
  // getDatabaseConnection()), specifically so a throw from
  // getDatabaseConnection() itself can't leak the connection — the earlier
  // shape assigned ownership only after a successful getDatabaseConnection()
  // call, which left that one throw path unclosed.
  try {
    if (!dbForScopeResolution) {
      // Cheap, silent short-circuit: if configuration was never initialized
      // (hermetic tests, or a process that genuinely has no DB), there is
      // nothing to resolve — skip straight past rather than letting
      // resolvePersistenceProvider()'s initialize() log a noisy top-level
      // error for an outcome we already know.
      const { isConfigurationInitialized } = await import("../configuration/index");
      const { resolvePersistenceProvider } = await import("../persistence/factory");
      const provider = isConfigurationInitialized() ? await resolvePersistenceProvider() : null;
      if (provider) {
        ownedPersistenceProvider = provider;
        const rawDb = await provider.getDatabaseConnection?.();
        if (rawDb) {
          dbForScopeResolution = rawDb as ScopeResolverDb;
        }
      }
    }

    if (dbForScopeResolution) {
      const { resolveProjectIdentity } = await import("../project/identity");
      const { resolveProjectScope } = await import("../project/scope-resolver");
      const { isAllProjects } = await import("../project/scope");
      // mt#4734: this resolution runs BEFORE `deps.gitService.clone()` below,
      // so `sessionDir` has no `.git` yet — `repoPath`-based tier-4 detection
      // (`git remote get-url origin` at sessionDir) always misses, regardless
      // of which repo is being cloned, and every session silently stamped
      // project_id NULL. `remoteUrl: repoUrl` lets tier 4 parse the slug
      // directly from the URL string instead (no exec, no filesystem read).
      const identity = resolveProjectIdentity({ repoPath: sessionDir, remoteUrl: repoUrl });
      const scope = await resolveProjectScope(identity, dbForScopeResolution, "session.start");
      resolvedProjectId = isAllProjects(scope) ? undefined : scope;
    }
  } catch (err: unknown) {
    // dbForScopeResolution being set at catch-time means the throw happened
    // during identity/scope resolution (stage 2); unset means it happened
    // while acquiring the fallback DB (stage 1) — kept for debug legibility,
    // not behaviorally different (both leave resolvedProjectId undefined).
    const stage = dbForScopeResolution ? "project-scope resolution" : "fallback DB resolution";
    log.debug(`[session.start] ${stage} failed; session.project_id will be NULL`, {
      error: getLoggableErrorSummary(err),
    });
  } finally {
    if (ownedPersistenceProvider) {
      try {
        await ownedPersistenceProvider.close();
      } catch (closeErr: unknown) {
        // Best-effort: a close failure must never mask resolvedProjectId
        // (already settled above) or escape as an unhandled rejection — log
        // and swallow.
        log.debug(
          "[session.start] Failed to close fallback persistence provider (best-effort, swallowed)",
          { error: getLoggableErrorSummary(closeErr) }
        );
      }
    }
  }

  // Prepare session record
  const sessionRecord: SessionRecord = {
    sessionId: sessionId,
    repoUrl,
    repoName: normalizeRepoName(repoUrl),
    createdAt: new Date().toISOString(),
    taskId,
    backendType,
    branch: branchName,
    lastActivityAt: new Date().toISOString(),
    status: SessionStatus.CREATED,
    projectId: resolvedProjectId,
    // The initial MCP presence write can happen before this workspace exists.
    ...(noStatusUpdate && params.callerActorId ? { agentId: params.callerActorId } : {}),
  };

  checkTarget();

  try {
    const _gitCloneResult = await deps.gitService.clone({
      repoUrl: cloneSource,
      session: sessionId,
      workdir: sessionDir,
      referenceRepo,
    });

    checkTarget();
    if (recoverFromRemoteBranch) {
      // mt#3166: recovery bases the session on the task's EXISTING remote branch.
      // `branchWithoutSession` is a bare `checkout -b`, which would branch off
      // whatever the clone landed on (main) and silently discard the branch's
      // work — the defect this task exists to remove.
      //
      // Fetch from `origin`, NOT from a raw URL (PR #2299 R1). The clone was made
      // from `cloneSource`, so `origin` IS that source, and it carries whatever
      // credentials the clone was performed with — an HTTPS fetch by bare URL
      // would re-authenticate from scratch and fail on a private repo.
      // (`referenceRepo` is only a `--reference` object-store optimization; it is
      // not the origin, which is why the earlier by-URL rationale was wrong.)
      //
      // Neither call is wrapped in a local try/catch on purpose: a failed fetch
      // or checkout MUST surface as an error. Falling through to main here is
      // exactly the silent substitution being fixed. The outer catch below
      // removes the half-built session and directory before rethrowing.
      await deps.gitService.execInRepository(
        sessionDir,
        `git fetch origin ${safeShellQuote(`refs/heads/${branchName}:refs/remotes/origin/${branchName}`)}`
      );
      await deps.gitService.execInRepository(
        sessionDir,
        `git checkout -b ${safeShellQuote(branchName)} ${safeShellQuote(`origin/${branchName}`)}`
      );
      // Track the remote branch, so a later push/PR from this session targets the
      // branch it was recovered from rather than erroring on a missing upstream.
      await deps.gitService.execInRepository(
        sessionDir,
        `git branch --set-upstream-to=${safeShellQuote(`origin/${branchName}`)} ${safeShellQuote(branchName)}`
      );
      if (!quiet) {
        log.cli(`Recovered session on existing branch ${branchName}.`);
      }
    } else {
      const _branchResult = await deps.gitService.branchWithoutSession({
        repoName: normalizedRepoName,
        session: sessionId,
        branch: branchName,
      });
    }

    // The insert is the last operation here. A failed insert cannot prove we
    // own a row to delete, particularly when two starts raced for the same id.
    checkTarget();
    await deps.sessionDB.addSession(sessionRecord);
  } catch (gitError) {
    const remains = await fsAdapter.exists(sessionDir);
    checkTarget();
    if (remains) {
      try {
        await fsAdapter.rm(sessionDir, { recursive: true, force: true });
      } catch (cleanupError) {
        log.error("Failed to cleanup session directory after git error", {
          sessionDir,
          gitError: getLoggableErrorSummary(gitError),
          cleanupError: getLoggableErrorSummary(cleanupError),
        });
      }
    }

    throw gitError;
  }

  // Install dependencies if not skipped. mt#5065: whatever happens here is
  // carried on the returned payload as `dependencies` — the log lines below
  // are for a human at a terminal, and they were the ONLY record of a failed
  // install until an agent reading the tool result missed one entirely.
  // mt#6301: the workspace as it was cloned, read before the install. The install's `prepare`
  // script compiles too, so a snapshot taken later would already hold what it changed, and the
  // compile below would find nothing left to name.
  const beforeInstall = await snapshotWithoutThrowing(sessionDir, deps.snapshotWorktree);

  let dependencies: SessionDependencyOutcome = { status: "skipped", reason: "skipInstall" };
  if (!skipInstall) {
    // A workspace with no manifest has nothing to install. Running the manager
    // anyway produced `Bun could not find a package.json` on every shell/Go
    // project and reported it as a failure, when "nothing to do" is the honest
    // outcome (`detectPackageManager` already returns undefined for this case).
    const hasManifest = await Promise.resolve(fsAdapter.exists(join(sessionDir, "package.json")));
    if (!hasManifest) {
      dependencies = { status: "skipped", reason: "no-manifest" };
      if (!quiet) {
        log.cli("No package.json in the workspace — skipping dependency install.");
      }
    } else {
      // installDependencies captures (rather than streams) the package
      // manager's output in non-quiet mode (mt#2209), so print a concise
      // progress line here — otherwise this slow step would be silent.
      if (!quiet) {
        log.cli("Installing dependencies...");
      }
      const install = deps.installDependencies ?? defaultInstallDependencies;
      try {
        const { success, error } = await install(sessionDir, {
          packageManager: packageManager,
          quiet: quiet,
        });

        if (success) {
          dependencies = {
            status: "installed",
            packageManager: packageManager ?? detectPackageManager(sessionDir) ?? "unknown",
          };
          if (!quiet) {
            // Completion marker — paired with the "Installing dependencies..."
            // line above so a successful (now-silent) install isn't ambiguous.
            log.cli("Installed dependencies.");
          }
        } else {
          dependencies = { status: "failed", error: error ?? "install failed" };
          if (!quiet) {
            log.cli(`Warning: Dependency installation failed. You may need to run install manually.
Error: ${error}`);
          }
        }
      } catch (installError) {
        dependencies = { status: "failed", error: getErrorMessage(installError) };
        if (!quiet) {
          log.cli(
            `Warning: Dependency installation failed. You may need to run install manually.
Error: ${getErrorMessage(installError)}`
          );
        }
      }
    }

    // Install nested workspace packages (mt#1379). Sessions clone the full
    // repo including nested packages under services/ and packages/ that
    // have their own package.json + lockfile and are NOT root workspaces.
    // Without this, the first test run for any nested package fails with
    // misleading "Cannot find module" errors. Best-effort: failures here
    // never fail session_start.
    try {
      const summary = await installNestedDependencies(sessionDir, { quiet });
      if (summary.attempted > 0 && !quiet) {
        if (summary.failed === 0) {
          log.debug(
            `[mt#1379] Installed ${summary.succeeded} nested package(s) under services/ or packages/`
          );
        } else {
          log.cli(
            `Warning: ${summary.failed} of ${summary.attempted} nested package install(s) failed. ` +
              `Run install manually in: ${summary.results
                .filter((r) => !r.success)
                .map((r) => r.path)
                .join(", ")}`
          );
        }
      }
    } catch (nestedError) {
      // installNestedDependencies is contracted not to throw, but defend
      // against future changes — a thrown error here must not fail
      // session_start.
      if (!quiet) {
        log.cli(
          `Warning: Nested-package install orchestration failed. You may need to run install manually in nested workspaces.
Error: ${getErrorMessage(nestedError)}`
        );
      }
    }
  }

  // Generate the files compiled from `.minsky/` (mt#6301), after the install because the compile
  // is the workspace's own code and needs its dependencies. The install's `prepare` script may
  // have compiled already, but it exits 0 on a failure and its output is captured, so this call is
  // the one whose outcome the caller gets. With `skipInstall` it still runs: without dependencies
  // it fails, and the warning that the files may be out of date is then true.
  const compile = await compileWithoutThrowing(sessionDir, deps.compileCheckout, {
    baseline: beforeInstall,
  });
  if (!quiet) describeCompileOutcome(compile).forEach((line) => log.cli(line));

  if (taskId && checkedTask) {
    try {
      await transitionCheckedTask(deps.taskService, taskId, checkedTask, params.launchIntent);
    } catch (error) {
      // The session record and the checkout stay, so nothing in them is lost to a refused start.
      log.cliWarn(
        `Task ${taskId} was not started. Its workspace was kept: session ${sessionId} at ${sessionDir}`
      );
      throw error;
    }
  } else if (taskId && !noStatusUpdate) {
    try {
      const currentStatus = await deps.taskService.getTaskStatus(taskId);
      const task = await deps.taskService.getTask(taskId);
      const nextStatus = statusWrittenByStart(
        currentStatus,
        task?.kind || "implementation",
        params.launchIntent
      );
      if (nextStatus) {
        if (currentStatus === TASK_STATUS.READY) {
          await warnAboutUncheckedCriteria(deps.taskService, taskId);
        }
        await deps.taskService.setTaskStatus(taskId, nextStatus);
      }
    } catch (error) {
      log.cliWarn(`Warning: Failed to update status for task ${taskId}: ${getErrorMessage(error)}`);
    }
  }

  if (!quiet) {
    log.debug(`Started session for task ${taskId}`, { session: sessionId });
  }

  return {
    sessionId: sessionId,
    repoUrl,
    repoName: normalizedRepoName,
    taskId,
    dependencies,
    compile,
  };
}

/**
 * Implementation of session start operation.
 *
 * Structured as two phases:
 * 1. validatePreconditions() — checks all invariants, returns validated context
 * 2. executeMutations() — performs side effects using validated context
 *
 * This separation ensures that validation failures cannot leave orphaned state.
 */
export async function startSessionImpl(
  params: SessionStartParametersWithIntent,
  deps: StartSessionDependencies
): Promise<SessionStartResult> {
  try {
    log.debug("Starting session with params", {
      sessionId: params.sessionId,
      task: params.task,
      inputBranch: params.branch,
      noStatusUpdate: params.noStatusUpdate,
      quiet: params.quiet,
      skipInstall: params.skipInstall,
      packageManager: params.packageManager,
    });

    const ctx = await validatePreconditions(params, deps);
    if ("existing" in ctx) return await advanceExistingWorkspace(ctx, deps);
    return await executeMutations(ctx, params, deps);
  } catch (error) {
    if (
      error instanceof MinskyError ||
      error instanceof TaskOwnershipError ||
      error instanceof StatusWriteDidNotPersistError
    ) {
      throw error;
    } else {
      throw new MinskyError(`Failed to start session: ${getErrorMessage(error)}`, error);
    }
  }
}
