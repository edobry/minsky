/**
 * Basic Session Commands
 *
 * Factories for basic session operations (list, get, start, dir, search).
 */
import { CommandCategory, type CommandDefinition } from "../../command-registry";
import { type LazySessionDeps, type SessionCommandDependencies, withErrorLogging } from "./types";
import { sessionStartCallerDir } from "./session-start-caller-dir";
import { peerActivityFor, peerSourcesFrom, type ResolvePeerSources } from "../tasks/peer-activity";
import type { SessionService } from "@minsky/domain/session/session-service";
import type { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import { directionsField } from "../tasks/direction-field";
import type {
  PersistenceProvider,
  SqlCapablePersistenceProvider,
} from "@minsky/domain/persistence/types";
import { log } from "@minsky/shared/logger";
import type { ExecFailure } from "@minsky/shared/exec";
import {
  sessionListCommandParams,
  sessionGetCommandParams,
  sessionStartCommandParams,
  sessionDirCommandParams,
  sessionSearchCommandParams,
  sessionExecCommandParams,
  SESSION_EXEC_DEFAULT_TIMEOUT_MS,
  SESSION_EXEC_MAX_TIMEOUT_MS,
} from "./session-parameters";
import {
  annotateSessionsWithAttachment,
  annotateSessionWithAttachment,
} from "./attachment-annotation";
import { resolveInterfaceBinding } from "@minsky/domain/interface-binding/index";
import {
  readScopeToProjectScope,
  resolveReadScope,
  summarizeReadScope,
  type ReadScopeSummary,
} from "@minsky/domain/project/read-scope";
import { isAllProjects } from "@minsky/domain/project/scope";
import { resolveCallerActorId } from "@minsky/domain/agent-identity/index";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

export function createSessionListCommand(
  getDeps: LazySessionDeps,
  getPersistenceProvider?: () => PersistenceProvider | undefined
): CommandDefinition {
  return {
    id: "session.list",
    category: CommandCategory.SESSION,
    name: "list",
    description: "List all sessions",
    // Served entirely from the central session DB — works from any directory,
    // no project init required (mt#1428).
    requiresSetup: false,
    parameters: sessionListCommandParams,
    execute: withErrorLogging("session.list", async (params: Record<string, unknown>) => {
      const { SessionService } = await import("@minsky/domain/session/session-service");
      const { parseTime } = await import("../../../../utils/result-handling/filters");
      const deps = await getDeps();
      const service = new SessionService(deps);

      const verbose = params.verbose as boolean | undefined;
      const allProjects = params.allProjects as boolean | undefined;

      // Parse since/until into ISO strings so the storage layer can apply the
      // window directly (otherwise pagination + post-filter would silently
      // drop matches that fell outside the first page).
      const sinceTs = parseTime(params.since as string | undefined);
      const untilTs = parseTime(params.until as string | undefined);

      // ADR-021 / mt#2416: resolve project scope so list returns only this
      // project's sessions by default. When allProjects=true, skip scope
      // resolution and let the repository return all rows.
      //
      // mt#2697: also skip project-scope resolution when a task filter is
      // supplied. `session_list task:"mt#X"` is the collision-probe predicate
      // (session_start / tasks_dispatch's "is this task already in use" check
      // consults sessionDB.listSessions({ taskId }) UNSCOPED by project — see
      // start-session-operations.ts). Applying project scope on top of an
      // explicit task filter would make session_list silently disagree with
      // that check for any session whose project_id doesn't match the caller's
      // current project scope (including legitimately unstamped rows), which is
      // exactly the divergence that broke the probe protocol during the
      // 2026-07-08 incident. A task-filtered query is already maximally
      // specific — project scoping adds no precision, only a false-negative risk.
      //
      // mt#5155: the scope comes from the caller's `workspace` / `repo` argument
      // before the process cwd (the shared daemon's cwd is the spawner's, ADR-038).
      // `repo` used to be accepted and then dropped by listSessionsImpl; it now
      // selects the project — a path, or an owner/name slug.
      const hasTaskFilter = typeof params.task === "string" && params.task.length > 0;
      let projectScope: string | undefined;
      let scopeSummary: ReadScopeSummary | undefined;
      if (!allProjects && !hasTaskFilter) {
        const provider = getPersistenceProvider?.();
        const sqlProvider = provider as SqlCapablePersistenceProvider | undefined;
        if (sqlProvider?.getDatabaseConnection) {
          try {
            // Null handle included: the helper classifies it, so an explicit
            // repo/workspace with no DB reads nothing rather than everything.
            const db = await sqlProvider.getDatabaseConnection();
            const resolution = await resolveReadScope(
              {
                workspace: params.workspace as string | undefined,
                repo: params.repo as string | undefined,
              },
              db,
              "session.list"
            );
            scopeSummary = summarizeReadScope(resolution);
            const scope = readScopeToProjectScope(resolution);
            // Only pass a uuid scope; ALL_PROJECTS (sentinel) means no filter — omit it
            if (!isAllProjects(scope)) {
              projectScope = scope;
            }
          } catch (err: unknown) {
            log.debug(
              "[session.list] Project scope resolution failed; defaulting to all projects",
              {
                error: getLoggableErrorSummary(err),
              }
            );
          }
        }
      }

      let sessions = await service.list({
        repo: params.repo as string | undefined,
        json: params.json as boolean | undefined,
        task: params.task as string | undefined,
        limit: params.limit as number | undefined,
        offset: params.offset as number | undefined,
        since: sinceTs !== null ? new Date(sinceTs).toISOString() : undefined,
        until: untilTs !== null ? new Date(untilTs).toISOString() : undefined,
        projectScope,
      });

      // Lean-output by default — strip the heavy nested PR payload that drives
      // most of the per-row response size. Callers who want full records pass
      // --verbose.
      if (!verbose) {
        sessions = sessions.map(({ pullRequest: _pr, prState: _ps, ...rest }) => rest);
      }

      // mt#2284: attached/detached indicator, best-effort (never blocks the list).
      const annotatedSessions = await annotateSessionsWithAttachment(
        sessions,
        getPersistenceProvider
      );

      // mt#1628: interfaceBinding always present in the response (defaults to
      // `unbound` when no correlation pass has ever observed this session —
      // pure/synchronous, never blocks the list).
      const boundSessions = annotatedSessions.map((session) => ({
        ...session,
        interfaceBinding: resolveInterfaceBinding(session),
      }));

      return {
        success: true,
        sessions: boundSessions,
        verbose,
        ...(scopeSummary && { projectScope: scopeSummary }),
      };
    }),
  };
}

type ReadService = new (deps: SessionCommandDependencies) => Pick<SessionService, "get" | "getDir">;

async function loadReadService() {
  return (await import("@minsky/domain/session/session-service")).SessionService;
}

export function createSessionGetCommand(
  getDeps: LazySessionDeps,
  getPersistenceProvider?: () => PersistenceProvider | undefined,
  loadService: () => Promise<ReadService> = loadReadService
): CommandDefinition {
  return {
    id: "session.get",
    category: CommandCategory.SESSION,
    name: "get",
    description: "Get details of a specific session",
    parameters: sessionGetCommandParams,
    execute: withErrorLogging("session.get", async (params: Record<string, unknown>) => {
      const Service = await loadService();
      const deps = await getDeps();
      const service = new Service(deps);

      const session = await service.get({
        sessionId: params.sessionId as string | undefined,
        task: params.task as string | undefined,
        repo: params.repo as string | undefined,
        json: params.json as boolean | undefined,
      });

      if (!session) {
        const identifier = params.sessionId || params.task || "unknown";
        throw new Error(`Session '${identifier}' not found`);
      }

      try {
        const {
          parseTime,
          filterByTimeRange,
        } = require("../../../../utils/result-handling/filters");
        const sinceTs = parseTime(params.since as string | undefined);
        const untilTs = parseTime(params.until as string | undefined);
        const [matched] = filterByTimeRange([{ updatedAt: session.createdAt }], sinceTs, untilTs);
        if ((sinceTs !== null || untilTs !== null) && !matched) {
          throw new Error("Session does not match time constraints");
        }
      } catch {
        // ignore
      }

      // mt#2284: attached/detached indicator, best-effort (never blocks get).
      const annotatedSession = await annotateSessionWithAttachment(session, getPersistenceProvider);

      // mt#1628: interfaceBinding always present in the response (defaults to
      // `unbound` when no correlation pass has ever observed this session).
      const boundSession = {
        ...annotatedSession,
        interfaceBinding: resolveInterfaceBinding(annotatedSession),
      };

      return { success: true, session: boundSession };
    }),
  };
}

/**
 * Emit a `session.started` system event (best-effort, informational — mt#2487).
 *
 * Mirrors `emitTaskStatusChangedEvent` (mt#2340): resolves the DB from the
 * SQL-capable persistence provider and skips silently when none is available
 * (e.g., CLI without a DB) — never fabricating a provider (no DI fallback).
 * Never throws — event emission must not affect the session-start outcome.
 *
 * `actor` (mt#5086) is the creating process's resolved agentId, or null when no
 * source names one. The row used to carry no actor at all, so
 * `warn-peer-task-activity` could only say "a session you may not have caused"
 * — and on 2026-09-10 a conversation read that as its own subagent's doing when
 * a different, principal-launched conversation had started the session (the
 * mt#5055 retraction). A null is written as null, never as a fabricated id: the
 * advisory says when it could not compare, rather than guessing.
 */
async function emitSessionStartedEvent(
  provider: PersistenceProvider | undefined,
  payload: { sessionId: string; taskId?: string },
  actor: string | null
): Promise<void> {
  try {
    const sqlProvider = provider as SqlCapablePersistenceProvider | undefined;
    if (!sqlProvider?.getDatabaseConnection) return;
    const db = await sqlProvider.getDatabaseConnection();
    if (!db) return;
    const { DrizzleEventEmitter } = await import("@minsky/domain/events/emitter");
    await new DrizzleEventEmitter(db).emit({
      eventType: "session.started",
      payload,
      relatedTaskId: payload.taskId,
      relatedSessionId: payload.sessionId,
      // Present only when resolved: a null is left OFF the row (the emitter then
      // persists `actor: null`), never coerced into a placeholder string.
      ...(actor !== null ? { actor } : {}),
    });
  } catch (err: unknown) {
    log.warn("session.started: event emission failed (best-effort, swallowed)", {
      sessionId: payload.sessionId,
      error: getLoggableErrorSummary(err),
    });
  }
}

export function createSessionStartCommand(
  getDeps: LazySessionDeps,
  getPersistenceProvider?: () => PersistenceProvider | undefined,
  getTaskGraphService?: () => TaskGraphService,
  seams: {
    peerSources?: ResolvePeerSources;
    startSession?: (
      deps: ConstructorParameters<typeof SessionService>[0],
      args: Parameters<SessionService["start"]>[0]
    ) => Promise<{ sessionId: string; taskId?: string }>;
  } = {}
): CommandDefinition {
  return {
    id: "session.start",
    category: CommandCategory.SESSION,
    name: "start",
    description: "Start a new session",
    parameters: sessionStartCommandParams,
    execute: withErrorLogging("session.start", async (params: Record<string, unknown>, context) => {
      if (!params.task && !params.description) {
        throw new Error(
          'Task association is required for proper tracking.\nPlease provide one of:\n  --task <id>           Associate with existing task\n  --description <text>  Create new task automatically\n\nExamples:\n  minsky session start --task 123\n  minsky session start --description "Fix login issue" my-session'
        );
      }

      const { SessionService } = await import("@minsky/domain/session/session-service");
      const startSession: NonNullable<typeof seams.startSession> =
        seams.startSession ?? ((deps, args) => new SessionService(deps).start(args));
      const baseDeps = await getDeps();

      // ADR-021 / mt#2416: resolve the DB so session.start can stamp project_id
      // on the new session row (mirrors session.list scope resolution above).
      // Best-effort: when the persistence provider is absent or returns no DB,
      // deps.db stays undefined and the stamping is silently skipped.
      let resolvedDb: import("@minsky/domain/project/scope-resolver").ScopeResolverDb | undefined;
      const provider = getPersistenceProvider?.();
      const sqlProvider = provider as SqlCapablePersistenceProvider | undefined;
      if (sqlProvider?.getDatabaseConnection) {
        try {
          const rawDb = await sqlProvider.getDatabaseConnection();
          if (rawDb) {
            resolvedDb = rawDb as import("@minsky/domain/project/scope-resolver").ScopeResolverDb;
          }
        } catch (err: unknown) {
          log.debug("[session.start] Failed to obtain DB for project-scope stamping", {
            error: getLoggableErrorSummary(err),
          });
        }
      }

      const deps = resolvedDb ? { ...baseDeps, db: resolvedDb } : baseDeps;

      const session = await startSession(deps, {
        sessionId: params.sessionId as string | undefined,
        task: params.task as string | undefined,
        description: params.description as string | undefined,
        branch: params.branch as string | undefined,
        repo: params.repo as string | undefined,
        json: (params.json as boolean | undefined) ?? false,
        quiet: (params.quiet as boolean | undefined) ?? false,
        noStatusUpdate: (params.noStatusUpdate as boolean | undefined) ?? false,
        skipInstall: (params.skipInstall as boolean | undefined) ?? false,
        packageManager: params.packageManager as "bun" | "npm" | "yarn" | "pnpm" | undefined,
        // mt#2742: thread the declared `recover` flag to the domain — start-session-operations
        // honors it (delete a stale/orphaned session and start fresh). It was dropped here, so
        // `--recover` / recover:true never fired.
        recover: (params.recover as boolean | undefined) ?? false,
        // mt#5417: only the CLI supplies a caller location; over MCP the daemon's own
        // PWD/cwd describe the daemon, so the inside-a-session refusal is skipped.
        callerDir: sessionStartCallerDir(context),
      });

      // Best-effort informational event (mt#2487). Never blocks session start.
      // The actor is the server-injected `callerActorId` over MCP (mt#5086 —
      // `CALLER_ACTOR_ID_TOOL_NAMES`), falling back to the harness env on the CLI
      // path; `resolveCallerActorId` returns null rather than inventing one.
      await emitSessionStartedEvent(
        getPersistenceProvider?.(),
        {
          sessionId: session.sessionId,
          taskId: session.taskId,
        },
        resolveCallerActorId(params.callerActorId as string | undefined)
      );

      // mt#6168: a workspace bound to a task shows the lines of the direction that task serves.
      const directions = session.taskId
        ? await directionsField(
            session.taskId,
            () => {
              if (!getTaskGraphService) throw new Error("TaskGraphService not available");
              return { taskService: deps.taskService, graph: getTaskGraphService() };
            },
            { conversation: params.callerActorId as string | undefined, when: "always" }
          )
        : undefined;

      // mt#6189: claims and sessions of other actors on the task this session is bound to.
      const peerActivity = session.taskId
        ? await peerActivityFor({
            taskId: session.taskId,
            callerActorId: resolveCallerActorId(params.callerActorId as string | undefined),
            resolveSources: seams.peerSources ?? peerSourcesFrom(getPersistenceProvider),
            sessionRecords: (taskId) => deps.sessionProvider.listSessions({ taskId }),
            ownSessionId: session.sessionId,
          })
        : undefined;

      return {
        success: true,
        session,
        ...(peerActivity && { peerActivity }),
        ...(directions && { directions }),
        quiet: params.quiet,
        json: params.json,
      };
    }),
  };
}

export function createSessionDirCommand(
  getDeps: LazySessionDeps,
  loadService: () => Promise<ReadService> = loadReadService
): CommandDefinition {
  return {
    id: "session.dir",
    category: CommandCategory.SESSION,
    name: "dir",
    description: "Get the directory of a session",
    parameters: sessionDirCommandParams,
    execute: withErrorLogging("session.dir", async (params: Record<string, unknown>) => {
      const Service = await loadService();
      const deps = await getDeps();
      const service = new Service(deps);

      const directory = await service.getDir({
        sessionId: params.sessionId as string | undefined,
        task: params.task as string | undefined,
        repo: params.repo as string | undefined,
        json: params.json as boolean | undefined,
      });

      return { success: true, directory };
    }),
  };
}

export function createSessionSearchCommand(getDeps: LazySessionDeps): CommandDefinition {
  return {
    id: "session.search",
    category: CommandCategory.SESSION,
    name: "search",
    description: "Search sessions by query string across multiple fields",
    parameters: sessionSearchCommandParams,
    execute: withErrorLogging("session.search", async (params: Record<string, unknown>) => {
      const query = params.query as string;
      const limit = params.limit as number | undefined;

      const { log } = await import("@minsky/shared/logger");
      const deps = await getDeps();
      const sessions = await deps.sessionProvider.listSessions();

      const lowerQuery = query.toLowerCase();

      const matchingSessions = sessions.filter((session) => {
        return (
          session.sessionId?.toLowerCase().includes(lowerQuery) ||
          // ws#N short id (mt#2967) — matched alongside the uuid so
          // session.search finds a session by its human-readable short id.
          session.shortId?.toLowerCase().includes(lowerQuery) ||
          session.repoName?.toLowerCase().includes(lowerQuery) ||
          session.repoUrl?.toLowerCase().includes(lowerQuery) ||
          session.taskId?.toLowerCase().includes(lowerQuery) ||
          session.prBranch?.toLowerCase().includes(lowerQuery) ||
          session.prState?.branchName?.toLowerCase().includes(lowerQuery)
        );
      });

      const limitedResults = matchingSessions.slice(0, limit);

      log.debug(`Session search found ${matchingSessions.length} matches for query: ${query}`, {
        totalSessions: sessions.length,
        matchCount: matchingSessions.length,
        limitedCount: limitedResults.length,
        limit,
      });

      return {
        success: true,
        sessions: limitedResults,
        query,
        totalMatches: matchingSessions.length,
        limitedCount: limitedResults.length,
        totalSessions: sessions.length,
        limit,
      };
    }),
  };
}

/**
 * Resolve the timeout a `session_exec` invocation will actually run under.
 *
 * The bounds live in `session-parameters.ts` beside the schema that enforces
 * them (mt#3923) — this reads them rather than restating them. The schema is
 * what REJECTS an over-cap request; this clamp is defense-in-depth for callers
 * that bypass the schema, and is exported so a test can assert the two agree
 * instead of trusting that they do.
 */
export function resolveSessionExecTimeout(requested: number | undefined): number {
  return Math.min(requested ?? SESSION_EXEC_DEFAULT_TIMEOUT_MS, SESSION_EXEC_MAX_TIMEOUT_MS);
}

/**
 * Shape a caught exec error into `session_exec`'s failure result (mt#3909).
 *
 * Exported and pure so the decision can be tested against real error objects
 * without standing up a session or patching the handler's dynamic imports —
 * the functional-core split `testing-standards.mdc §Testable Design` asks for.
 * `failure` is passed in rather than classified here so the caller owns the one
 * import, and so a test can drive both halves independently.
 */
export function buildSessionExecFailureResult(
  error: unknown,
  failure: ExecFailure,
  context: { timeoutMs: number; workdir: string }
): Record<string, unknown> {
  const execError = error as { stdout?: string; stderr?: string };
  const timedOut = failure.kind === "timeout";

  return {
    success: false,
    stdout: (execError.stdout ?? "").trim(),
    stderr: (execError.stderr ?? "").trim(),
    // DEPRECATED as a failure discriminator — branch on `failureKind` /
    // `timedOut` instead. Only an `exit` failure has a real exit code; every
    // other kind reports 1, so a bare 1 cannot distinguish "your command
    // failed" from "we killed your command," and those have opposite remedies.
    //
    // mt#3923 decided to KEEP the 1 rather than report null for non-exit
    // failures. A consumer sweep of `src/`, `packages/`, `.minsky/`, `scripts/`
    // and `services/` found no in-repo reader of this field on THIS result —
    // the consumers are agents reading the MCP result — so nulling it would buy
    // no information (`failureKind` already carries all of it) while adding a
    // third state every agent-side reader would have to handle. The tool
    // description already steers callers to the discriminating fields.
    exitCode: failure.exitCode ?? 1,
    failureKind: failure.kind,
    timedOut,
    ...(timedOut
      ? {
          timeoutMs: context.timeoutMs,
          killedSignal: failure.signal ?? "SIGTERM",
          // The signal goes to the shell this command started, not to whatever
          // that shell spawned. A grandchild can outlive it and keep running —
          // holding a lock, writing a file, consuming an API budget. Observed
          // in mt#3909's originating incident, where an orphaned `bun` process
          // ran to completion after its parent was killed, which is why its log
          // looked like a success.
          descendantsMaySurvive: true,
        }
      : {}),
    workdir: context.workdir,
    error: error instanceof Error ? error.message : String(error),
  };
}

export function createSessionExecCommand(getDeps: LazySessionDeps): CommandDefinition {
  return {
    id: "session.exec",
    category: CommandCategory.SESSION,
    name: "exec",
    description:
      "Execute a shell command in a session's working directory. The session directory is " +
      "resolved automatically from `task` or `sessionId` — never substitute `git -C <path>` " +
      "or `cd <path> && cmd`. Use session_exec for commands that have no dedicated MCP tool " +
      "(build, test, format, custom scripts). For git operations there are dedicated MCP tools " +
      "(`git_log`, `git_diff`, `git_status`, `git_pull`, `git_stash`, `git_reset`, " +
      "`git_restore`, `session_commit`, `session_pr_merge`, etc.) — prefer those. The " +
      "block-git-gh-cli.ts PreToolUse hook denies most git/gh CLI invocations on session_exec " +
      "the same way it denies them on Bash (mt#1196). Inside a session, the carved-out " +
      "commands `git stash`, `git reset`, `git restore`, `git status` ARE permitted via " +
      "session_exec because they're the recommended escape hatch. TIMEOUT: a command is KILLED " +
      "after `timeout` ms (default 30s, max 120s) — the result then carries `timedOut: true`, " +
      '`failureKind: "timeout"` and `descendantsMaySurvive: true` rather than a bare ' +
      "`exitCode: 1`. Do NOT retry on a timeout as though the command had failed: it may have " +
      "done part of its work, and anything it spawned can outlive the kill. For work that may " +
      "exceed the cap, launch it detached (`nohup … &`) and read a log file instead.",
    parameters: sessionExecCommandParams,
    execute: withErrorLogging("session.exec", async (params: Record<string, unknown>) => {
      const { executeCommand, classifyExecFailure } = await import("@minsky/shared/exec");
      const { SessionService } = await import("@minsky/domain/session/session-service");
      const deps = await getDeps();
      const service = new SessionService(deps);

      const workdir = await service.getDir({
        sessionId: params.sessionId as string | undefined,
        task: params.task as string | undefined,
        repo: params.repo as string | undefined,
      });

      const timeout = resolveSessionExecTimeout(params.timeout as number | undefined);

      try {
        const { stdout, stderr } = await executeCommand(params.command as string, {
          cwd: workdir,
          timeout,
        });
        return {
          success: true,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
          workdir,
          exitCode: 0,
          timedOut: false,
        };
      } catch (error) {
        return buildSessionExecFailureResult(error, classifyExecFailure(error), {
          timeoutMs: timeout,
          workdir,
        });
      }
    }),
  };
}
