/**
 * tasks.prepare-claude-handoff — prepare a Claude worker handoff from Codex (mt#5591).
 *
 * A thin adapter over `prepareClaudeHandoff` in the capacity domain. It is PREPARE-ONLY:
 * it returns a validated task session, a bounded lean prompt and launch steps, and never
 * starts a model or changes task status. Distinct from `tasks.dispatch`, which targets a
 * caller that already has native subagent support (Claude Code) and rejects every other
 * harness. See docs/conductor-handoff.md.
 *
 * Session identity comes from the structured session record, never from parsing CLI
 * output, so install progress can never corrupt it (the 2026-12-20 `session start --json`
 * failure).
 */
import { z } from "zod";
import { defineCommand, CommandCategory } from "../../command-registry";
import { CALLER_ACTOR_ID_PARAM } from "../client-resolution";
import {
  CLAUDE_HANDOFF_COMMAND_ID,
  prepareClaudeHandoff,
  type ClaudeHandoffDeps,
} from "@minsky/domain/capacity/claude-handoff";
import { ResourceNotFoundError } from "@minsky/domain/errors";
import { log } from "@minsky/shared/logger";
import type { SessionProviderInterface } from "@minsky/domain/session/types";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import type { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import { directionsField } from "./direction-field";
import { emitSessionStartedEvent, workspaceActor } from "../session/workspace-events.ts";
import { cloveBinaryParam, requestedClovePilot, verifyWorkerSetup } from "../session/local-clove";
import { sessionStartCallerDir } from "../session/session-start-caller-dir";

export { CLAUDE_HANDOFF_COMMAND_ID };

const prepareParams = {
  cloveBinary: cloveBinaryParam,
  taskId: {
    schema: z.string(),
    description: 'The EXISTING task to hand off (e.g. "mt#5591").',
    required: true,
  },
  instructions: {
    schema: z.string(),
    description:
      "Work instructions for the Claude worker. Keep it short and point at the task spec; " +
      "an over-long body is refused rather than truncated.",
    required: true,
  },
  premiseClaim: {
    schema: z.string(),
    description:
      "Evidence gate (mt#2488): the load-bearing premise this handoff rests on. Required.",
    required: true,
  },
  premiseFalsifier: {
    schema: z.string(),
    description: "Evidence gate: the cheapest check that would disprove `premiseClaim`.",
    required: true,
  },
  premiseEvidence: {
    schema: z.string(),
    description: "Evidence gate: the actual result of running `premiseFalsifier`.",
    required: true,
  },
  type: {
    schema: z
      .enum(["implementation", "refactor", "review", "cleanup", "audit"])
      .default("implementation"),
    description: 'Prompt type for the worker. Defaults to "implementation".',
    required: false,
    defaultValue: "implementation",
  },
  scope: {
    schema: z.string().optional(),
    description: "Comma-separated FILE PATHS to constrain the worker to (paths only).",
    required: false,
  },
  scopeNotes: {
    schema: z.string().optional(),
    description: "Free-prose scope qualifications, rendered separately from `scope`.",
    required: false,
  },
  model: {
    schema: z.string().optional(),
    description:
      "Suggested Claude model: sonnet | opus | haiku | fable. Echoed back for the launch " +
      "step; Minsky never switches models. An unknown id is rejected.",
    required: false,
  },
  callerActorId: CALLER_ACTOR_ID_PARAM,
} as const;

/**
 * The checks of a handoff that read the disk or the database. Production passes none and gets
 * the real ones. A test passes its own, so that what the command answers for a session that
 * is ready can be tested without a workspace on disk.
 */
export type HandoffReadinessChecks = Partial<
  Pick<
    ClaudeHandoffDeps,
    | "resolveSessionDir"
    | "workspaceReady"
    | "dependenciesReady"
    | "verifyWorkerSetup"
    | "lastSessionActivityMs"
    | "startSession"
  >
>;

export function createPrepareClaudeHandoffCommand(
  getSessionProvider: () => Promise<SessionProviderInterface>,
  getTaskService: () => TaskServiceInterface,
  getPersistenceProvider: () => unknown = () => undefined,
  getTaskGraphService?: () => TaskGraphService,
  readinessChecks: HandoffReadinessChecks = {}
) {
  return defineCommand({
    id: CLAUDE_HANDOFF_COMMAND_ID,
    category: CommandCategory.TASKS,
    name: "prepare-claude-handoff",
    description:
      "Prepare (never run) a Claude worker handoff for a Codex supervisor: a validated task " +
      "session, a bounded lean prompt and launch steps. Starts no model, changes no task " +
      "status and is idempotent per task. For a caller already inside Claude Code, use " +
      "tasks_dispatch instead.",
    parameters: prepareParams,

    async execute(params, context) {
      const clove = requestedClovePilot(params.cloveBinary, context);
      const { normalizeTaskIdInput } = await import("@minsky/domain/tasks/commands/shared-helpers");
      const taskId = normalizeTaskIdInput(params.taskId);
      const sessionProvider = await getSessionProvider();
      const taskService = getTaskService();

      const { startSession, ...checks } = readinessChecks;
      const createWorkspace: ClaudeHandoffDeps["startSession"] =
        startSession ??
        (async (id, pilot) => {
          const { SessionService } = await import("@minsky/domain/session/session-service");
          const { createGitService } = await import("@minsky/domain/git");
          const { createWorkspaceUtils } = await import("@minsky/domain/workspace");
          const { getRepositoryBackendFromConfig } = await import(
            "@minsky/domain/session/repository-backend-detection"
          );
          const { getCurrentSession } = await import("@minsky/domain/workspace");
          const { execAsync } = await import("@minsky/shared/exec");
          const service = new SessionService({
            sessionProvider,
            gitService: createGitService(),
            taskService,
            workspaceUtils: createWorkspaceUtils(sessionProvider),
            getCurrentSession: async (repoPath: string) =>
              (await getCurrentSession(repoPath, execAsync, sessionProvider)) ?? null,
            getRepositoryBackend: getRepositoryBackendFromConfig,
          });
          // noStatusUpdate: preparing a handoff must not mark the task IN-PROGRESS.
          return service.start(
            {
              task: id,
              quiet: true,
              skipInstall: false,
              noStatusUpdate: true,
              callerDir: sessionStartCallerDir(context),
            },
            pilot
          );
        });
      const deps: ClaudeHandoffDeps = {
        env: process.env,
        clove,
        verifyWorkerSetup,
        now: () => Date.now(),
        // mt#6168: a handoff is a hand-out, so the worker's first opening shows the lines again.
        directions: (id) =>
          directionsField(
            id,
            () => {
              if (!getTaskGraphService) throw new Error("TaskGraphService not available");
              return { taskService, graph: getTaskGraphService() };
            },
            {
              conversation: typeof params.callerActorId === "string" ? params.callerActorId : null,
              when: "handing-out",
            }
          ),
        task: async (id) => {
          try {
            const task = await taskService.getTask(id);
            return task
              ? { status: String(task.status), kind: (task as { kind?: string }).kind }
              : null;
          } catch (err) {
            if (err instanceof ResourceNotFoundError) return null;
            throw err;
          }
        },
        findSessionByTask: async (id) => {
          const record = await sessionProvider.getSessionByTaskId(id);
          return record && record.taskId
            ? { sessionId: record.sessionId, taskId: record.taskId, status: record.status }
            : null;
        },
        startSession: async (id, pilot) => {
          const started = await createWorkspace(id, pilot);
          await emitSessionStartedEvent(
            getPersistenceProvider,
            { sessionId: started.sessionId, taskId: id },
            workspaceActor(params.callerActorId, context?.interface)
          );
          return started;
        },
        workspaceReady: async (dir) => {
          const { existsSync } = await import("fs");
          const { join } = await import("path");
          return existsSync(join(dir, ".git"));
        },
        lastSessionActivityMs: async (sessionId) => {
          // Strict: an unavailable liveness signal throws (fails closed), never "idle".
          const { resolveLastPresenceActivityAtMsStrict } = await import(
            "@minsky/domain/session/presence-activity"
          );
          const provider = getPersistenceProvider() as
            | { getDatabaseConnection?: () => Promise<unknown> }
            | undefined;
          return resolveLastPresenceActivityAtMsStrict(sessionId, provider);
        },
        dependenciesReady: async (dir) => {
          const { existsSync } = await import("fs");
          const { join } = await import("path");
          return !existsSync(join(dir, "package.json")) || existsSync(join(dir, "node_modules"));
        },
        resolveSessionDir: async (sessionId) => {
          const { resolveSessionDirectory } = await import(
            "@minsky/domain/session/resolve-session-directory"
          );
          return resolveSessionDirectory(sessionId, sessionProvider);
        },
        // Progress and recovery detail go to the log, never into the structured result.
        diagnostics: (line) => log.debug(`[tasks.prepare-claude-handoff] ${line}`),
        ...checks,
      };

      return prepareClaudeHandoff(
        {
          taskId,
          instructions: params.instructions,
          premise: {
            claim: params.premiseClaim,
            falsifier: params.premiseFalsifier,
            evidence: params.premiseEvidence,
          },
          type: params.type,
          scope: params.scope,
          scopeNotes: params.scopeNotes,
          model: params.model,
          callerAgentId: typeof params.callerActorId === "string" ? params.callerActorId : null,
        },
        deps
      );
    },
  });
}
