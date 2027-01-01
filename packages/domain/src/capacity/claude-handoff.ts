/**
 * Prepare-only Claude worker handoff for a Codex supervisor (mt#5591).
 *
 * Given a task, a premise and the work instructions, produce what a supervisor needs to
 * hand the work to a Claude Code worker it launches itself: a validated task session, a
 * bounded lean prompt and supported launch steps. It is PREPARATION only:
 *
 *   - it never starts a model, spawns a process, or marks a worker running — the result
 *     carries `execution: { started: false, workerState: "not-started" }`;
 *   - it never claims native subagent support (`nativeSubagent: false`) — launching stays
 *     with the caller, or with `tasks_dispatch` from inside Claude Code;
 *   - it never moves the task's status (the session is started with no status update);
 *   - it reads no credential, account file or capacity state, so it has nothing to elevate:
 *     `trustElevated` is always false and a remote caller gains no local authority.
 *
 * Retry is idempotent: the session is looked up by task first and reused, so repeating the
 * call yields one task, one workspace and a byte-identical prompt. A start that fails after
 * the session record was written (the 2026-12-20 `session start --json` run printed install
 * progress, then failed to parse) is recovered by task lookup. Session identity is always
 * taken from the structured session record — never parsed out of CLI output.
 *
 * Every I/O seam is injected, including the clock, so the logic is testable with synthetic
 * data only.
 */
import { clientFromAgentId } from "../runtime/harness-detection";
import {
  isDispatchModelId,
  DISPATCH_MODELS,
  DEFAULT_DISPATCH_MODEL_ID,
} from "../ai/dispatch-models";
import { ValidationError } from "../errors";
import {
  generateSubagentPrompt,
  parseScopeFileList,
  PROMPT_TYPE_TO_AGENT_TYPE,
} from "../session/prompt-generation";
import type { PromptType } from "../session/prompt-generation";
import { CloveStartError, type ClovePilot, type WorkspaceSetup } from "../session/clove/workspace";
import { SessionStatus } from "../session/types";
import type { DirectionLines } from "../tasks/direction-lines";
import { sessionStartBlockedReason } from "../session/session-startability";
import {
  describeCompileWarning,
  type CheckoutCompileOutcome,
} from "../compile/run-checkout-compile";
import { validateEvidenceArgument, type EvidenceArgument } from "../validation/evidence-argument";

export const CLAUDE_HANDOFF_COMMAND_ID = "tasks.prepare-claude-handoff";

/**
 * Upper bound on the handoff prompt. The lean prompt for a normal task is a few thousand
 * characters; the 2026-12-20 fallback produced 147314 by embedding skill bodies. A prompt
 * over this bound is refused rather than truncated: a clipped prompt can drop the very test
 * and review rules the worker must keep.
 */
export const CLAUDE_HANDOFF_MAX_PROMPT_CHARS = 40_000;

const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set(["DONE", "CLOSED"]);
const REUSABLE_SESSION_STATUSES: ReadonlySet<SessionStatus> = new Set([
  SessionStatus.CREATED,
  SessionStatus.ACTIVE,
]);

/** A session's activity inside this window means another worker may be using it. */
const SESSION_IN_USE_WINDOW_MS = 15 * 60 * 1000;

export type HandoffDependencyOutcome =
  | { status: "installed"; packageManager?: string }
  | { status: "skipped"; reason: string }
  | { status: "failed"; error: string };

export type HandoffCaller = "codex" | "claude-code" | "unknown";

export interface HandoffSession {
  sessionId: string;
  taskId: string;
  status?: SessionStatus;
}

export interface ClaudeHandoffInput {
  taskId: string;
  instructions: string;
  premise: Partial<EvidenceArgument> | undefined;
  type?: PromptType;
  scope?: string;
  scopeNotes?: string;
  model?: string;
  /** The caller's resolved agentId (ADR-006); absent on the CLI path. */
  callerAgentId?: string | null;
}

/** What a session start hands back to the handoff. */
export interface HandoffStartedSession {
  setup?: WorkspaceSetup;
  sessionId: string;
  dependencies?: HandoffDependencyOutcome;
  /**
   * What generating the files compiled from `.minsky/` did in the new workspace: the `compile`
   * field of `session_start`. The pilot requires a verified setup. Ordinary starts may warn.
   */
  compile?: CheckoutCompileOutcome;
}

export interface ClaudeHandoffDeps {
  env: NodeJS.ProcessEnv;
  now: () => number;
  /** Current task status and kind, or null when the task does not exist. */
  task: (taskId: string) => Promise<{ status: string; kind?: string } | null>;
  findSessionByTask: (taskId: string) => Promise<HandoffSession | null>;
  /**
   * Start a session for the task WITHOUT updating task status. Returns the structured
   * session id and dependency-install outcome; any progress output belongs on the
   * diagnostics sink, never in the result.
   */
  startSession: (taskId: string, clove?: ClovePilot) => Promise<HandoffStartedSession>;
  /** A trusted CLI adapter may supply this for one start only. */
  clove?: ClovePilot;
  verifyWorkerSetup?: (
    id: string,
    path: string,
    setup?: WorkspaceSetup
  ) => Promise<WorkspaceSetup | undefined>;
  resolveSessionDir: (sessionId: string) => Promise<string>;
  /** Whether the session workspace on disk is usable. */
  workspaceReady: (sessionDir: string) => Promise<boolean>;
  /** Whether the workspace's dependencies are installed (re-checked on every call). */
  dependenciesReady: (sessionDir: string) => Promise<boolean>;
  /**
   * Epoch ms of the freshest tool activity in the session, or null when the signal is
   * AVAILABLE and no activity was ever recorded. An unavailable signal MUST throw — it is
   * never reported as null, because null means "idle".
   */
  lastSessionActivityMs: (sessionId: string) => Promise<number | null>;
  /** Optional sink for progress/diagnostic lines; kept out of the structured result. */
  diagnostics?: (line: string) => void;
  /**
   * The lines of the direction list the task serves (mt#6168), for the prompt and for the
   * answer. Optional, and it must not throw: a list that could not be read comes back as
   * `couldNotLook`.
   */
  directions?: (taskId: string) => Promise<HandoffDirections | undefined>;
}

/** The lines as a task command answers them: with the hint when some were left out. */
export type HandoffDirections = DirectionLines & { hint?: string };

export type ClaudeHandoffBlockReason =
  | "unknown-caller"
  | "task-not-found"
  | "task-terminal"
  | "prompt-too-large"
  | "scope-too-large"
  | "task-not-startable"
  | "session-not-reusable"
  | "session-in-use"
  | "dependencies-failed"
  | "session-isolation"
  | "session-unverified"
  | "workspace-not-ready"
  | "session-start-failed";

export interface ClaudeHandoffBlocked
  extends Pick<HandoffStartedSession, "setup" | "dependencies" | "compile"> {
  sessionId?: string;
  taskId?: string;
  allocation?: "retained" | "stopped";
  status: "blocked";
  reason: ClaudeHandoffBlockReason;
  message: string;
  /** The next usable step, so a blocked caller is never left at a dead end. */
  nextStep: string;
  detail?: string;
}

export interface ClaudeHandoffPrepared {
  setup?: WorkspaceSetup;
  status: "prepared";
  caller: HandoffCaller;
  taskId: string;
  sessionId: string;
  sessionDir: string;
  /** True when an existing session for the task was reused instead of started. */
  reused: boolean;
  recoveredFromPartialStart: boolean;
  /** Dependency-install outcome of a fresh start; absent when the session was reused. */
  dependencies?: HandoffDependencyOutcome;
  /**
   * What generating the files compiled from `.minsky/` did in a freshly started workspace, as on
   * the result of `session_start`: `failed` carries the warning with the command to run by hand,
   * `skipped` the reason. Absent when the session was reused, as no start ran.
   */
  compile?: CheckoutCompileOutcome;
  /** The Claude Code agent definition the launch selects; it preloads the skills. */
  launchAgent: string;
  preparedAt: string;
  prompt: string;
  promptChars: number;
  skillsEmbedded: string[];
  suggestedModel: string;
  launch: { steps: string[] };
  /** Always false: Minsky does not dispatch a native subagent from this path. */
  nativeSubagent: false;
  execution: { started: false; workerState: "not-started" };
  /** Always false: preparation reads no credential and grants no authority. */
  trustElevated: false;
  /** Always false: the task's status is left untouched. */
  statusUpdated: false;
  notes: string[];
  diagnostics: string[];
  /**
   * The lines of the direction list the task serves (mt#6168), the same that the prompt
   * prints: the supervisor that called reads them here. Absent when the task serves no
   * recorded direction; with `couldNotLook` when the list could not be read.
   */
  directions?: HandoffDirections;
}

export type ClaudeHandoffResult = ClaudeHandoffPrepared | ClaudeHandoffBlocked;

/**
 * Who is calling. A supplied agent id is the witness (the shared daemon's environment
 * describes its spawner, not the caller — see `resolveAgentHarness`); with none, the
 * process environment is. Anything unrecognized is `unknown`: never guessed.
 */
export function resolveHandoffCaller(input: {
  callerAgentId?: string | null;
  env: NodeJS.ProcessEnv;
}): HandoffCaller {
  if (input.callerAgentId) {
    const client = clientFromAgentId(input.callerAgentId);
    if (client === "codex") return "codex";
    if (client === "claude-code") return "claude-code";
    return "unknown";
  }
  if (input.env.CODEX_THREAD_ID || input.env.CODEX_SESSION_ID) return "codex";
  // Only the injected env is read, so the answer is deterministic under test.
  if (
    input.env.CLAUDECODE ||
    input.env.CLAUDE_CODE_ENTRYPOINT ||
    input.env.CLAUDE_CODE_SESSION_ID
  ) {
    return "claude-code";
  }
  return "unknown";
}

function blocked(
  reason: ClaudeHandoffBlockReason,
  message: string,
  nextStep: string,
  detail?: string
): ClaudeHandoffBlocked {
  return { status: "blocked", reason, message, nextStep, ...(detail ? { detail } : {}) };
}

const MANUAL_FALLBACK =
  "Fall back to the manual path: session_start for the task, session_generate_prompt for " +
  "the prompt, then launch the worker yourself.";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function prepareClaudeHandoff(
  input: ClaudeHandoffInput,
  deps: ClaudeHandoffDeps
): Promise<ClaudeHandoffResult> {
  // 1. Premise gate: before any lookup or side effect (mt#2488).
  validateEvidenceArgument(input.premise, {
    action: CLAUDE_HANDOFF_COMMAND_ID,
  });
  if (input.model !== undefined && !isDispatchModelId(input.model)) {
    throw new ValidationError(
      `Unknown dispatch model "${input.model}". Valid ids: ` +
        `${DISPATCH_MODELS.map((m) => m.id).join(" | ")}.`
    );
  }

  const diagnostics: string[] = [];
  const note = (line: string) => {
    diagnostics.push(line);
    deps.diagnostics?.(line);
  };

  // 2. Caller identity.
  const caller = resolveHandoffCaller({ callerAgentId: input.callerAgentId, env: deps.env });
  if (caller === "unknown") {
    return blocked(
      "unknown-caller",
      "The caller's harness could not be recognized as Codex or Claude Code, so no handoff " +
        "was prepared and nothing was created.",
      `${MANUAL_FALLBACK} Or retry from a recognized Codex or Claude Code client.`
    );
  }

  // 3. Bound the work text before creating anything.
  if (input.instructions.length > CLAUDE_HANDOFF_MAX_PROMPT_CHARS) {
    return blocked(
      "prompt-too-large",
      `The instructions are ${input.instructions.length} characters; the handoff prompt is ` +
        `bounded at ${CLAUDE_HANDOFF_MAX_PROMPT_CHARS}.`,
      "Shorten the instructions and point the worker at the task spec (tasks_spec_get) " +
        "instead of pasting it."
    );
  }

  // 4. The task must exist and still be open.
  const task = await deps.task(input.taskId);
  const taskStatus = task?.status ?? null;
  if (task === null || taskStatus === null) {
    return blocked(
      "task-not-found",
      `Task ${input.taskId} does not exist.`,
      "Check the task id with tasks_list or tasks_search, or create the task first."
    );
  }
  if (TERMINAL_TASK_STATUSES.has(taskStatus)) {
    return blocked(
      "task-terminal",
      `Task ${input.taskId} is ${taskStatus}; there is nothing to hand off.`,
      "Pick an open task, or reopen this one deliberately before handing it off."
    );
  }

  // 5. Session: reuse by task, else start (status untouched), recovering a partial start.
  let session = await deps.findSessionByTask(input.taskId);
  let reused = false;
  let recoveredFromPartialStart = false;
  let startError: string | null = null;
  let setup: WorkspaceSetup | undefined;
  let dependencies: HandoffDependencyOutcome | undefined;
  let compile: CheckoutCompileOutcome | undefined;
  function unready(id: string, reason: string): ClaudeHandoffBlocked {
    return {
      ...blocked(
        "workspace-not-ready",
        `Workspace ${id} for ${input.taskId} could not be verified.`,
        "Inspect the existing workspace and repair its setup before retrying.",
        reason
      ),
      taskId: input.taskId,
      sessionId: id,
      ...(setup && { setup: { ...setup, ready: false, reason } }),
      ...(dependencies && { dependencies }),
      ...(compile && { compile }),
    };
  }

  // The startability gate is enforced HERE, independent of the status update the session
  // start skips: a fresh session for an unplanned implementation task is never handed to an
  // autonomous worker. An existing workspace bypasses it, as in session start.
  if (!session) {
    if (task.kind === "work-package") {
      return blocked(
        "task-not-startable",
        `Task ${input.taskId} is a work package, not a session target.`,
        "Claim the package, then hand off its member tasks individually."
      );
    }
    const gate = sessionStartBlockedReason(task.status, task.kind);
    if (gate) {
      return blocked(
        "task-not-startable",
        gate,
        "Move the task through planning to READY (tasks_status_set), then retry."
      );
    }
  }

  if (session) {
    if (session.taskId !== input.taskId) {
      return blocked(
        "session-isolation",
        `The session found for ${input.taskId} belongs to ${session.taskId}; it was not used.`,
        "Resolve the session record with session_get, then retry once it names this task."
      );
    }
    if (session.status !== undefined && !REUSABLE_SESSION_STATUSES.has(session.status)) {
      return blocked(
        "session-not-reusable",
        `The task's session is ${session.status} and is past implementation; it was not reused.`,
        "Continue from the existing pull request (session_pr_get), or reopen the task for new work."
      );
    }
    reused = true;
  } else {
    let started: HandoffStartedSession | null = null;
    try {
      started = await deps.startSession(input.taskId, deps.clove);
      setup = started.setup;
      dependencies = started.dependencies;
      compile = started.compile;
    } catch (err) {
      if (err instanceof CloveStartError) {
        return { ...unready(err.sessionId, err.reason), allocation: err.status };
      }
      startError = errorMessage(err);
      note(`session start reported an error: ${startError}`);
    }
    if (started && setup && !setup.ready) return unready(started.sessionId, setup.reason);
    if (started && deps.clove && !setup) return unready(started.sessionId, "missing-setup");
    session = await deps.findSessionByTask(input.taskId);
    if (!session) {
      if (startError !== null) {
        return blocked(
          "session-start-failed",
          `Starting a session for ${input.taskId} failed and no session was created.`,
          "Fix the cause below, then retry; the retry is safe and creates at most one session.",
          startError
        );
      }
      return blocked(
        "session-unverified",
        `A session start returned ${started?.sessionId ?? "no id"} but no session record exists for ${input.taskId}.`,
        "Check session_get for the task, then retry."
      );
    }
    if (session.taskId !== input.taskId) {
      return blocked(
        "session-isolation",
        `The session found for ${input.taskId} belongs to ${session.taskId}; it was not used.`,
        "Resolve the session record with session_get, then retry once it names this task."
      );
    }
    if (started && started.sessionId !== session.sessionId) {
      return blocked(
        "session-unverified",
        `The started session ${started.sessionId} does not match the record ${session.sessionId} for ${input.taskId}.`,
        "Check session_get for the task, then retry."
      );
    }
    if (session.status !== undefined && !REUSABLE_SESSION_STATUSES.has(session.status)) {
      return blocked(
        "session-not-reusable",
        `The new session is ${session.status}; it was not handed off.`,
        "Check session_get for the task; continue from its pull request if one exists."
      );
    }
    recoveredFromPartialStart = startError !== null;
    if (dependencies?.status === "failed") {
      return blocked(
        "dependencies-failed",
        `Session ${session.sessionId} was created but installing dependencies failed.`,
        `Run bun install in the session (session_exec with sessionId ${session.sessionId}), ` +
          "then retry; the retry reuses this session.",
        dependencies.error
      );
    }
  }

  // Common verification for EVERY path (new, reuse, recovery, retry). Nothing is persisted
  // between calls, so each call re-derives readiness from observable state; any lookup
  // that is unavailable or uncertain blocks rather than assuming the session is idle.
  if (session.status === SessionStatus.ACTIVE) {
    let lastActivity: number | null;
    try {
      lastActivity = await deps.lastSessionActivityMs(session.sessionId);
    } catch (err) {
      return blocked(
        "session-unverified",
        `Could not check whether session ${session.sessionId} is in use: ${errorMessage(err)}`,
        "Confirm with session_ps that no other worker is attached, then retry."
      );
    }
    if (lastActivity !== null && deps.now() - lastActivity < SESSION_IN_USE_WINDOW_MS) {
      return blocked(
        "session-in-use",
        `Session ${session.sessionId} shows tool activity at ` +
          `${new Date(lastActivity).toISOString()}; another worker may be using it.`,
        "Wait for that worker to finish, coordinate with it, or retry after the window passes."
      );
    }
    if (lastActivity === null) {
      note("liveness signal available but no activity recorded; treating the session as idle");
    }
  }

  let sessionDir: string;
  let workspaceOk = false;
  let dependenciesOk = false;
  try {
    sessionDir = await deps.resolveSessionDir(session.sessionId);
    const verified = await deps.verifyWorkerSetup?.(session.sessionId, sessionDir, setup);
    if (setup?.source === "clove" && verified?.source !== "clove") {
      return unready(session.sessionId, "verification");
    }
    setup = verified ?? setup;
    if (setup && !setup.ready) return unready(session.sessionId, setup.reason);
    workspaceOk = await deps.workspaceReady(sessionDir);
    dependenciesOk = workspaceOk && (await deps.dependenciesReady(sessionDir));
  } catch (err) {
    return {
      ...blocked(
        "session-unverified",
        `Could not verify the workspace of session ${session.sessionId}: ${errorMessage(err)}`,
        "Check session_get and session_dir for the task, then retry."
      ),
      sessionId: session.sessionId,
      taskId: input.taskId,
    };
  }
  if (!workspaceOk) {
    return blocked(
      recoveredFromPartialStart ? "session-start-failed" : "workspace-not-ready",
      `The workspace of session ${session.sessionId} for ${input.taskId} is not usable.`,
      "Repair or recreate the session workspace, then retry; the retry reuses the session record.",
      startError ?? undefined
    );
  }
  if (!dependenciesOk) {
    return blocked(
      "dependencies-failed",
      `Session ${session.sessionId} has no installed dependencies.`,
      `Run bun install in the session (session_exec with sessionId ${session.sessionId}), ` +
        "then retry; the retry reuses this session.",
      startError ?? undefined
    );
  }

  // 6. Lean prompt for the CLAUDE worker: harness is fixed to claude-code so skill bodies
  //    are referenced, not embedded (the 147314-character fallback on mt#5579).
  const suggestedModel = input.model ?? DEFAULT_DISPATCH_MODEL_ID;
  const launchAgent = PROMPT_TYPE_TO_AGENT_TYPE[input.type ?? "implementation"];
  const scope = parseScopeFileList(input.scope, sessionDir);
  const directions = await deps.directions?.(input.taskId);
  const generated = generateSubagentPrompt({
    directions,
    sessionDir,
    sessionId: session.sessionId,
    taskId: input.taskId.replace(/^mt#/, "").replace(/^#/, ""),
    type: input.type ?? "implementation",
    instructions: input.instructions,
    scope,
    scopeNotes: input.scopeNotes,
    model: suggestedModel,
    harness: "claude-code",
    workspacePath: sessionDir,
  });
  if (generated.batches && generated.batches.length > 0) {
    return blocked(
      "scope-too-large",
      "The scope needs more than one prompt batch; one bounded handoff cannot carry it.",
      "Split the work into smaller tasks, or narrow `scope` to a single batch of files."
    );
  }
  if (generated.prompt.length > CLAUDE_HANDOFF_MAX_PROMPT_CHARS) {
    return blocked(
      "prompt-too-large",
      `The generated prompt is ${generated.prompt.length} characters; the bound is ${CLAUDE_HANDOFF_MAX_PROMPT_CHARS}.`,
      "Shorten the instructions or scope notes and retry."
    );
  }

  const notes = [
    "Prepare-only: no worker was started and the task status was not changed.",
    "Execution is separate: launch the worker yourself with the steps below.",
  ];
  if (caller === "claude-code") {
    notes.push(
      "You are already inside Claude Code: tasks_dispatch starts a native subagent directly."
    );
  }
  // The worker reads rules, skills and hooks from the compiled files, so whoever launches it is
  // told here when they may be out of date.
  notes.push(...describeCompileWarning(compile));

  return {
    status: "prepared",
    caller,
    taskId: input.taskId,
    sessionId: session.sessionId,
    sessionDir,
    reused,
    recoveredFromPartialStart,
    ...(dependencies ? { dependencies } : {}),
    ...(setup && { setup }),
    ...(compile ? { compile } : {}),
    launchAgent,
    preparedAt: new Date(deps.now()).toISOString(),
    prompt: generated.prompt,
    promptChars: generated.prompt.length,
    skillsEmbedded: generated.skillsEmbedded,
    suggestedModel,
    launch: {
      steps: [
        `cd ${sessionDir}`,
        `Start Claude Code there with the ${launchAgent} agent (it preloads the skills the ` +
          `prompt references, including the test and PR rules): ` +
          `claude --agent ${launchAgent} --model ${suggestedModel}`,
        "Paste the `prompt` field as the first message. The worker commits and opens its " +
          "pull request with the session tools named in the prompt.",
        `Check progress with session_status (session ${session.sessionId}); this call does not track the worker.`,
      ],
    },
    nativeSubagent: false,
    execution: { started: false, workerState: "not-started" },
    trustElevated: false,
    statusUpdated: false,
    notes,
    diagnostics,
    ...(directions ? { directions } : {}),
  };
}
