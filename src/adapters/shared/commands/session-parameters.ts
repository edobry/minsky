/**
 * Session Command Parameters
 *
 * This module contains all parameter definitions for session commands,
 * extracted from the main session commands file for better organization.
 */

import { z } from "zod";
import { type CommandParameterMap } from "../../shared/command-registry";
import {
  CommonParameters,
  SessionParameters,
  GitParameters,
  composeParams,
} from "../common-parameters";

/**
 * Parameters for the session list command
 */
export const sessionListCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
    json: CommonParameters.json,
  },
  {}
) satisfies CommandParameterMap;

/**
 * Parameters for the session get command
 */
export const sessionGetCommandParams = composeParams(
  {
    sessionId: SessionParameters.sessionId,
    task: CommonParameters.task,
    repo: CommonParameters.repo,
    json: CommonParameters.json,
  },
  {}
) satisfies CommandParameterMap;

/**
 * Parameters for the session start command
 */
export const sessionStartCommandParams = composeParams(
  {
    task: CommonParameters.task,
    repo: CommonParameters.repo,
    json: CommonParameters.json,
    quiet: CommonParameters.quiet,
    skipInstall: SessionParameters.skipInstall,
    packageManager: SessionParameters.packageManager,
  },
  {
    description: {
      schema: z.string().min(1),
      description: "Description for auto-created task (required if --task not provided)",
      required: false,
    },
    branch: {
      schema: z.string(),
      description: "Branch name to create (defaults to session ID)",
      required: false,
    },
    noStatusUpdate: {
      schema: z.boolean(),
      description: "Skip updating task status when starting a session with a task",
      required: false,
      defaultValue: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the session dir command
 */
export const sessionDirCommandParams = composeParams(
  {
    sessionId: SessionParameters.sessionId,
    json: CommonParameters.json,
  },
  {}
) satisfies CommandParameterMap;

/**
 * Parameters for the session delete command
 *
 * NOTE (mt#3021 R2): this export is DEAD CODE — the `session.delete` command
 * actually registered in `management-commands.ts` imports its
 * `sessionDeleteCommandParams` from the SIBLING file
 * `src/adapters/shared/commands/session/session-parameters.ts` (relative
 * import `"./session-parameters"` from inside the `session/` directory,
 * distinct from this file at `src/adapters/shared/commands/session-parameters.ts`).
 * The two files share several export names by coincidence; only
 * `sessionCommitCommandParams` in THIS file is live (consumed by
 * `workflow-commands.ts` via `"../session-parameters"`). The
 * `overrideReason` field for `session delete` lives in the other
 * file's `sessionDeleteCommandParams` — see it for the real implementation.
 * Left unedited here to avoid maintaining two copies of a param that only
 * one of which does anything.
 */
export const sessionDeleteCommandParams = composeParams(
  {
    sessionId: SessionParameters.sessionId,
    force: CommonParameters.force,
    json: CommonParameters.json,
  },
  {}
) satisfies CommandParameterMap;

/**
 * Parameters for the session update command
 */
export const sessionUpdateCommandParams = composeParams(
  {
    sessionId: SessionParameters.sessionId,
    force: CommonParameters.force,
    json: CommonParameters.json,
    noStash: GitParameters.noStash,
    noPush: GitParameters.noPush,
  },
  {
    branch: {
      schema: z.string(),
      description: "Update branch name",
      required: false,
    },
    skipConflictCheck: {
      schema: z.boolean(),
      description: "Skip proactive conflict detection before update",
      required: false,
      defaultValue: false,
    },
    autoResolveDeleteConflicts: {
      schema: z.boolean(),
      description: "Automatically resolve delete/modify conflicts by accepting deletions",
      required: false,
      defaultValue: false,
    },
    dryRun: {
      schema: z.boolean(),
      description: "Check for conflicts without performing actual update",
      required: false,
      defaultValue: false,
    },
    skipIfAlreadyMerged: {
      schema: z.boolean(),
      description: "Skip update if session changes are already in base branch",
      required: false,
      defaultValue: false,
    },
    // mt#3205: mirrors session.commit's commitTimeoutMs/pushTimeoutMs pattern
    // — operator-configurable, not just a test-injection seam. Bounds the
    // push step's wall-clock wait (see pushWithConfirmation's
    // DEFAULT_PUSH_CONFIRM_TIMEOUT_MS in push-operations.ts for the default).
    pushTimeoutMs: {
      schema: z.number().int().positive(),
      description:
        "Override the push-phase wall-clock bound in milliseconds. Defaults to 15 minutes, sized to clear the pre-push tests on a busy machine. " +
        "On timeout the push is stopped, and the remote branch is read before the outcome is reported.",
      required: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the session approve command
 */
export const sessionApproveCommandParams = composeParams(
  {
    sessionId: SessionParameters.sessionId,
    noStash: GitParameters.noStash,
    json: CommonParameters.json,
  },
  {}
) satisfies CommandParameterMap;

/**
 * Parameters for the session pr command
 */
export const sessionPrCommandParams: CommandParameterMap = {
  sessionId: {
    schema: z.string().min(1),
    description: "Session identifier (ID or task ID)",
    required: false, // Changed to allow using name or task instead
  },
  title: {
    schema: z.string().min(1),
    description: "Title for the PR (optional for existing PRs)",
    required: false,
  },
  body: {
    schema: z.string(),
    description: "Body text for the PR",
    required: false,
  },
  bodyPath: {
    schema: z.string(),
    description: "Path to file containing PR body text",
    required: false,
  },
  noStatusUpdate: {
    schema: z.boolean(),
    description: "Skip updating task status",
    required: false,
    defaultValue: false,
  },
  debug: {
    schema: z.boolean(),
    description: "Enable debug output",
    required: false,
    defaultValue: false,
  },

  autoResolveDeleteConflicts: {
    schema: z.boolean(),
    description: "Automatically resolve delete/modify conflicts by accepting deletions",
    required: false,
    defaultValue: false,
  },
  skipConflictCheck: {
    schema: z.boolean(),
    description: "Skip proactive conflict detection during update",
    required: false,
    defaultValue: false,
  },
} satisfies CommandParameterMap;

/**
 * Parameters for the session inspect command
 */
export const sessionInspectCommandParams = {
  json: {
    schema: z.boolean(),
    description: "Output in JSON format",
    required: false,
    defaultValue: false,
  },
} satisfies CommandParameterMap;

/**
 * Parameters for the session commit command
 */
export const sessionCommitCommandParams = composeParams(
  {
    sessionId: SessionParameters.sessionId,
    // mt#2816: convenience-resolution alias — same semantics as
    // session_start/session_exec (`task` resolves to the session bound to
    // that task via resolveSessionIdForCommand). sessionId still wins when
    // both are supplied.
    task: CommonParameters.task,
    json: CommonParameters.json,
  },
  {
    // mt#6293: decides whether the result carries `waitCommand`. Server-injected
    // (`CALLER_ACTOR_ID_TOOL_NAMES` in src/mcp/server.ts), never hand-passable.
    callerActorId: {
      schema: z.string(),
      description: "The caller's resolved agentId, server-injected; not supplied by hand.",
      required: false,
      cliHidden: true,
      mcpHidden: true,
    },
    message: {
      schema: z.string().min(1),
      description: "Commit message",
      required: true,
    },
    all: {
      schema: z.boolean(),
      description: "Stage all changes including deletions",
      required: false,
      defaultValue: false,
    },
    amend: {
      schema: z.boolean(),
      description: "Amend the previous commit",
      required: false,
      defaultValue: false,
    },
    noStage: {
      schema: z.boolean(),
      description: "Skip staging changes",
      required: false,
      defaultValue: false,
    },
    oneline: {
      schema: z.boolean(),
      description: "Print a single-line summary",
      required: false,
      defaultValue: false,
    },
    noFiles: {
      schema: z.boolean(),
      description:
        "Allow committing without staged file changes (uses --allow-empty when tree is clean) — used to wake webhooks or produce audit-trail commits",
      required: false,
      defaultValue: false,
    },
    // mt#3049 review R1: exposed as operator-configurable, not just a
    // test-injection seam — a slower environment (larger repo, loaded
    // machine) may legitimately need more headroom than the defaults
    // (DEFAULT_COMMIT_PHASE_TIMEOUT_MS / DEFAULT_PUSH_PHASE_TIMEOUT_MS in
    // session-commands.ts) without a code change.
    commitTimeoutMs: {
      schema: z.number().int().positive(),
      description:
        "Override the commit-phase (staging + pre-commit hooks) wall-clock bound in milliseconds. Defaults to 12 minutes.",
      required: false,
    },
    pushTimeoutMs: {
      schema: z.number().int().positive(),
      description:
        "Override the push-phase wall-clock bound in milliseconds. Defaults to 15 minutes, sized to clear the pre-push tests on a busy machine. " +
        "On timeout the push is stopped, and the remote branch is read before the outcome is reported in `pushState`.",
      required: false,
    },
    // mt#3021 SC3: justification required to push a commit whose staged
    // delta trips the mass-deletion sanity gate.
    overrideReason: {
      schema: z.string().min(1),
      description:
        "Justification to override the mass-deletion sanity gate when the staged delta deletes an abnormal number of tracked files. Required (non-empty) to bypass the gate; recorded in a structured audit event. " +
        "It overrides ONLY that gate: it is not passed to the git pre-commit hook, whose steps read MINSKY_HOOK_OVERRIDE from the committing process's environment.",
      required: false,
    },
  }
) satisfies CommandParameterMap;
