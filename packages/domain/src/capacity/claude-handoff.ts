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
import { generateSubagentPrompt, parseScopeFileList } from "../session/prompt-generation";
import type { PromptType } from "../session/prompt-generation";
import { SessionStatus } from "../session/types";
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

export interface ClaudeHandoffDeps {
  env: NodeJS.ProcessEnv;
  now: () => number;
  /** Current task status, or null when the task does not exist. */
  taskStatus: (taskId: string) => Promise<string | null>;
  findSessionByTask: (taskId: string) => Promise<HandoffSession | null>;
  /**
   * Start a session for the task WITHOUT updating task status. Returns the structured
   * session id; any progress output belongs on the diagnostics sink, never in the result.
   */
  startSession: (taskId: string) => Promise<{ sessionId: string }>;
  resolveSessionDir: (sessionId: string) => Promise<string>;
  /** Optional sink for progress/diagnostic lines; kept out of the structured result. */
  diagnostics?: (line: string) => void;
}

export type ClaudeHandoffBlockReason =
  | "unknown-caller"
  | "task-not-found"
  | "task-terminal"
  | "prompt-too-large"
  | "scope-too-large"
  | "session-not-reusable"
  | "session-isolation"
  | "session-unverified"
  | "session-start-failed";

export interface ClaudeHandoffBlocked {
  status: "blocked";
  reason: ClaudeHandoffBlockReason;
  message: string;
  /** The next usable step, so a blocked caller is never left at a dead end. */
  nextStep: string;
  detail?: string;
}

export interface ClaudeHandoffPrepared {
  status: "prepared";
  caller: HandoffCaller;
  taskId: string;
  sessionId: string;
  sessionDir: string;
  /** True when an existing session for the task was reused instead of started. */
  reused: boolean;
  recoveredFromPartialStart: boolean;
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
  const taskStatus = await deps.taskStatus(input.taskId);
  if (taskStatus === null) {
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
    let started: { sessionId: string } | null = null;
    let startError: string | null = null;
    try {
      started = await deps.startSession(input.taskId);
    } catch (err) {
      startError = errorMessage(err);
      note(`session start reported an error: ${startError}`);
    }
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
    recoveredFromPartialStart = startError !== null;
  }

  const sessionDir = await deps.resolveSessionDir(session.sessionId);

  // 6. Lean prompt for the CLAUDE worker: harness is fixed to claude-code so skill bodies
  //    are referenced, not embedded (the 147314-character fallback on mt#5579).
  const suggestedModel = input.model ?? DEFAULT_DISPATCH_MODEL_ID;
  const scope = parseScopeFileList(input.scope, sessionDir);
  const generated = generateSubagentPrompt({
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

  return {
    status: "prepared",
    caller,
    taskId: input.taskId,
    sessionId: session.sessionId,
    sessionDir,
    reused,
    recoveredFromPartialStart,
    preparedAt: new Date(deps.now()).toISOString(),
    prompt: generated.prompt,
    promptChars: generated.prompt.length,
    skillsEmbedded: generated.skillsEmbedded,
    suggestedModel,
    launch: {
      steps: [
        `cd ${sessionDir}`,
        `Start Claude Code there on the suggested model: claude --model ${suggestedModel}`,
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
  };
}
