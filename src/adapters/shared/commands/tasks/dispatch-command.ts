import type { AuthorPathKind } from "@minsky/domain/session/parent-publication";
/**
 * Task Dispatch Command
 *
 * Composes subtask creation + session start + prompt generation into
 * a single MCP tool for streamlined subagent dispatch.
 *
 * Two modes (mt#2657):
 *   - New-task mode (`title`): create a subtask/root task, start a session, generate a prompt.
 *   - Existing-task mode (`taskId`): walk the task's current status to READY
 *     (TODO -> PLANNING -> READY, skipping already-satisfied steps), start a session, generate
 *     a prompt. Replaces the manual 5-call pipeline (tasks_status_set x2 + session_start +
 *     session_generate_prompt + Agent) for pre-filed tasks (e.g. audit-burndown shape).
 *
 * Guard composition (existing-task mode): the status walk calls `setTaskStatusFromParams` —
 * the same function `tasks_status_set` calls (both resolve the `@minsky/domain/tasks` barrel to
 * `packages/domain/src/tasks.ts`, NOT the transition-validating implementation in
 * `packages/domain/src/tasks/commands/mutation-commands.ts`, which is currently dead code on
 * this path — tracked separately, out of scope here). The bind/advance spec-read guard
 * (`.claude/hooks/check-task-spec-read.ts`) is extended to also match this tool when it carries
 * an existing `taskId`, since the guard is a harness-level PreToolUse hook keyed on tool name
 * and would otherwise never see the internal status-set/session-start calls this command makes
 * in-process. See that hook's `resolveTargetTaskId` for the DISPATCH_TOOL branch.
 *
 * Title mode (mt#6105): the call creates its own task, so it walks it to READY like an
 * existing one. An ordinary exception closes that task and names it in the error
 * (`dispatch-minted-task.ts`). A retained allocation keeps the task open for reconciliation.
 * Return both ids for a setup failure so a caller can inspect the existing workspace.
 *
 * Crash-safety (mt#2695): a `taskId` dispatch that fails mid-pipeline — after the status walk +
 * session_start but before prompt generation completes — is made re-dispatchable by RESUME,
 * not rollback. (A title-mode call whose process dies runs no cleanup; a `taskId` call for the
 * task it left takes this path.) A repeat `tasks_dispatch taskId:...` call detects the stranded state (task
 * IN-PROGRESS + a session with `SessionStatus.CREATED`, i.e. no commits yet) and completes the
 * remaining step (prompt generation) against the existing session instead of refusing or
 * rolling back the status/session. Resume was chosen deliberately over rollback: it is
 * idempotent-safe (worst case, a redundant prompt is regenerated for a session that's already
 * in progress), whereas rollback would need to either delete a session that might belong to a
 * human who just ran `session_start` (indistinguishable from a stranded dispatch by the same
 * IN-PROGRESS+CREATED signature) or revert task status — both destructive, neither reversible if
 * the assumption is wrong. See the resume-detection block in `execute()` for the full rationale
 * and its accepted tradeoff.
 */
import { z } from "zod";
import type { PersistenceProvider } from "@minsky/domain/persistence/types";
import type { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import { directionsField } from "./direction-field";
import { type CommandParameterMap, type InferParams } from "../../command-registry";
import {
  hasNativeSubagentSupport,
  resolveAgentHarness,
} from "@minsky/domain/runtime/harness-detection";
import { CALLER_ACTOR_ID_PARAM } from "../client-resolution";
import { log } from "@minsky/shared/logger";
import {
  conversationIdFromAgentId,
  resolveCallerActorId,
} from "@minsky/domain/agent-identity/index";
import { MinskyError, ValidationError, getLoggableErrorSummary } from "@minsky/domain/errors";
import { isDispatchModelId, DISPATCH_MODELS } from "@minsky/domain/ai/dispatch-models";
import type { SubagentDispatchTracker } from "../../../../mcp/subagent-dispatch-tracker";
import {
  validateEvidenceArgument,
  type EvidenceArgument,
} from "@minsky/domain/validation/evidence-argument";
import {
  analyzeNegativeConstraints,
  buildBareProhibitionMessage,
  ENFORCEMENT_ENABLED as BARE_PROHIBITION_ENFORCEMENT_ENABLED,
} from "@minsky/domain/validation/negative-constraint";
import { emitSessionStartedEvent, workspaceActor } from "../session/workspace-events.ts";
import {
  cloveBinaryParam,
  cloveFailure,
  requestedClovePilot,
  verifyWorkerSetup,
  workerSetupFailure,
} from "../session/local-clove";
import type { WorkspaceSetup } from "@minsky/domain/session/clove/workspace";
import { sessionStartCallerDir } from "../session/session-start-caller-dir";
import { closingMintedTask, walkTaskToReady } from "./dispatch-minted-task";
import type { MintedTask } from "./dispatch-minted-task";
import { WORKER_INSTRUCTIONS_DESCRIPTION } from "../session/worker-instructions-description";
import { startDispatchSession } from "./dispatch-session-start";
import type { DispatchSessionStarter } from "./dispatch-session-start";

import {
  DEFAULT_MODEL_NOTICE,
  checkWorkerWorkspace,
  explicitWorker,
  planWorker,
  preparedWorker,
  targetPrompt,
  workerParameters,
} from "../session/worker-handoff";

const tasksDispatchParams = {
  ...workerParameters,
  cloveBinary: cloveBinaryParam,
  title: {
    schema: z.string().optional(),
    description:
      "Title for a new subtask. Required unless `taskId` is provided (existing-task mode). " +
      "The new task is walked to READY. An ordinary dispatch error closes and names it. " +
      "On a pilot setup failure, inspect the reported task and workspace before retrying.",
    required: false,
  },
  taskId: {
    schema: z.string().optional(),
    description:
      "ID of an EXISTING task to dispatch (mt#2657). Alternative to `title`: walks the task's " +
      "current status to READY (TODO -> PLANNING -> READY as needed), starts a session, and " +
      "generates the prompt. Mutually exclusive with `title` (exactly one of the two is " +
      "required — supplying both is rejected), with `parentTaskId` (rejected — existing tasks " +
      "don't get a new parent edge here), and with `description` (rejected — existing-task " +
      "mode targets a task whose spec already exists; passing `description` here would be " +
      "silently ignored, so it's rejected instead). Crash-safety (mt#2695): if a PRIOR dispatch " +
      "for this same taskId crashed after starting a session but before finishing, re-calling " +
      "with the same taskId RESUMES that stranded session (detected via task IN-PROGRESS + an " +
      "untouched/CREATED session) instead of erroring — see the result's `resumed` field.",
    required: false,
  },
  instructions: {
    schema: z.string(),
    description: WORKER_INSTRUCTIONS_DESCRIPTION,
    required: true,
  },
  parentTaskId: {
    schema: z.string().optional(),
    description:
      "Parent task ID — creates a subtask. Omit for a root task. Only valid in new-task " +
      "(`title`) mode.",
    required: false,
  },
  type: {
    schema: z
      .enum(["implementation", "refactor", "review", "cleanup", "audit"])
      .default("implementation"),
    description: 'Prompt type for the subagent. Defaults to "implementation" when omitted.',
    required: false,
    // mt#2695: the Zod schema's own `.default("implementation")` above is INERT at both the
    // MCP boundary (convertMcpArgsToParameters, src/adapters/mcp/shared-command-integration.ts)
    // and the CLI boundary (normalizeCliParameters, src/adapters/shared/bridges/parameter-mapper.ts)
    // — neither calls `schema.parse()` on an omitted value; both only consult THIS sibling
    // `defaultValue` field. Omitting it crashed at
    // packages/domain/src/session/prompt-generation.ts:207 (`params.type.charAt(0)`) when a
    // caller omitted `type`. See the defensive `p.type = p.type ?? "implementation"` guard in
    // `execute()` below for the second layer of protection.
    defaultValue: "implementation",
  },
  scope: {
    schema: z.string().optional(),
    description:
      "Comma-separated FILE PATHS to constrain the subagent to. Paths only — this value is " +
      "comma-split, each chunk is rendered as a bullet under 'Only modify the following " +
      "files:', and the parallel-work guard re-reads it directly to detect PR collisions. " +
      "A chunk is path-shaped when it has NO internal whitespace AND either contains a '/' " +
      "or ends in a file extension; anything else (a prose fragment, or a bare word like " +
      "'tests') is REJECTED with an error naming it, rather than rendered as a fabricated " +
      "path (mt#1279). Put prose scope descriptions in `scopeNotes` instead.",
    required: false,
  },
  scopeNotes: {
    schema: z.string().optional(),
    description:
      "Free-prose description of what this dispatch covers (mt#1279). Renders as its own " +
      "'## Scope Notes' section in the generated prompt, kept separate from the `scope` " +
      "file list so prose can never be mistaken for a path. Use this for qualifications " +
      "like 'plus tests' or 'do NOT convert the render sites'.",
    required: false,
  },
  principalHoldQuote: {
    schema: z.string().optional(),
    description:
      "Principal-quoted authorization for an implementation hold that withholds commit, push, or pull-request steps. Without it, those instruction holds are refused (mt#6886).",
    required: false,
  },
  intent: {
    schema: z.enum(["read-only", "implementation", "parent-publishes"]).optional(),
    description:
      'Use "parent-publishes" for an explicit project implementation with an exact file scope. The parent owns checks and publication unless workerTestFiles names focused checks. ' +
      'Dispatch intent (mt#2865). Defaults to "implementation" — no behavior change from before ' +
      'this param existed. "read-only" adds an explicit read-only-bound section to the generated ' +
      "prompt AND writes a TTL-bound declaration to the dispatch-intent store for the dispatched " +
      "session — the PreToolUse write-gate guard (dispatch-intent-write-gate.ts) then DENIES " +
      "session-mutating/PR-mutating tools for ANY subagent operating in this session while the " +
      'declaration is live. IMPORTANT: on "read-only" the generated prompt also SILENTLY OMITS ' +
      "the commit/PR instructions (`session_commit`/`session_pr_create`) and forces the " +
      "read-only Operating Envelope regardless of `type` — since those tools are structurally " +
      "denied for this dispatch, the prompt never tells the agent to use them. Use for bounded " +
      "lookups, never for a task expected to write code.",
    required: false,
  },
  model: {
    schema: z.string().optional(),
    description:
      "With targetClient, use an exact worker model and an existing taskId. Otherwise, select a legacy Claude model. One of the " +
      "dispatch-model registry ids (sonnet | opus | haiku | fable; see " +
      "packages/domain/src/ai/dispatch-models.ts, the same registry the cockpit launch picker " +
      "uses). Returned to the caller as `suggestedModel` so it can be passed as the harness " +
      "Agent-spawn `model` arg. Omitted → the registry default. An unrecognized id is REJECTED " +
      "rather than silently defaulting, so a typo never quietly downgrades the dispatch.",
    required: false,
  },
  description: {
    schema: z.string().optional(),
    description:
      "Task description/spec content for a NEW task. Only valid in new-task (`title`) mode — " +
      "rejected when passed together with `taskId` (existing-task mode).",
    required: false,
  },
  premiseClaim: {
    schema: z.string(),
    description:
      "Evidence gate (mt#2488): the load-bearing premise this dispatch rests on — the " +
      "assumption that, if false, means the dispatch is misdirected. For premise-free / " +
      "greenfield work, state that as the claim. Required: dispatching a subagent on an " +
      "unverified premise (e.g. a fix on a misdiagnosed cause) is the R7 failure this gate retires.",
    required: true,
  },
  premiseFalsifier: {
    schema: z.string(),
    description:
      "Evidence gate (mt#2488): the CHEAPEST check that would disprove `premiseClaim` if it " +
      "were false (e.g. 'is this CI check red on main too?').",
    required: true,
  },
  premiseEvidence: {
    schema: z.string(),
    description:
      "Evidence gate (mt#2488): the result of actually running `premiseFalsifier` — not an " +
      "assertion that you would, the actual outcome.",
    required: true,
  },
  // mt#5153 (mt#4510): the harness check below reads the CALLER's identity
  // over MCP, not the daemon's environment. Server-injected for this tool.
  callerActorId: CALLER_ACTOR_ID_PARAM,
} satisfies CommandParameterMap;

type DispatchParams = InferParams<typeof tasksDispatchParams>;

/**
 * Validate the mode-selection params (mt#2657): exactly one of `taskId`/`title` must be
 * supplied (XOR — not "at least one"), and `parentTaskId`/`description` only apply to
 * new-task (`title`) mode.
 *
 * Declared at module scope (not inline in `execute()`) so its `throw new ValidationError`
 * statements live outside the AST `execute()` closure — per ADR-004 / the
 * `custom/no-validation-error-in-execute` lint rule, which flags a `ValidationError` thrown
 * directly inside a command's `execute()` body. `validateEvidenceArgument` (imported from the
 * domain layer) follows the same pattern for the premise gate.
 */
function validateDispatchMode(p: DispatchParams): void {
  if (!p.taskId && !p.title) {
    throw new ValidationError(
      "tasks.dispatch requires either `taskId` (dispatch an existing task) or `title` " +
        "(create a new task)."
    );
  }
  if (p.taskId && p.title) {
    throw new ValidationError(
      "`taskId` and `title` are mutually exclusive; pass exactly one. `taskId` dispatches an " +
        "EXISTING task; `title` creates a NEW one — supplying both is an ambiguous call shape."
    );
  }
  if (p.taskId && p.parentTaskId) {
    throw new ValidationError(
      "`parentTaskId` only applies to new-task creation (`title` mode); existing-task " +
        "dispatch (`taskId`) does not set parent edges. Use tasks_deps_add / " +
        "tasks_graph tooling to manage parent edges for existing tasks."
    );
  }
  if (p.taskId && p.description) {
    throw new ValidationError(
      "`description` only applies to new-task creation (`title` mode) as the new task's spec " +
        "content; existing-task dispatch (`taskId`) targets a task whose spec already exists. " +
        "Passing `description` alongside `taskId` would be silently ignored, which risks " +
        "operator confusion — omit `description` when dispatching an existing task."
    );
  }
  if (explicitWorker(p) && !p.taskId) {
    throw new ValidationError(
      "Use taskId for an explicit handoff. Retry with that same task after a failed launch."
    );
  }
  if (!explicitWorker(p) && p.model !== undefined && !isDispatchModelId(p.model)) {
    throw new ValidationError(
      `Unknown dispatch model "${p.model}". Valid ids: ` +
        `${DISPATCH_MODELS.map((m) => m.id).join(" | ")}. The dispatch-model registry is the ` +
        "single source of truth — an unrecognized id is rejected rather than silently falling " +
        "back to the default, so a typo'd model never quietly downgrades the dispatch."
    );
  }
}

/**
 * Bare-prohibition check for the dispatch `instructions` body (mt#3162).
 *
 * The mt#2488 evidence gate binds the dispatch's own POSITIVE premise ("the load-bearing
 * assumption this action rests on"). It never looks at `instructions`, where a NEGATIVE
 * constraint lives — and a prohibition written into a subagent's prompt is the worse failure:
 * it removes the receiving agent's standing to falsify it (mem#702). This closes that half.
 *
 * Declared at module scope (not inline in `execute()`) for the same ADR-004 /
 * `custom/no-validation-error-in-execute` reason as `validateDispatchMode` above, and wired via
 * `validateEvidenceArgument`'s existing `structuralCheck` option — the callback closes over the
 * call's `instructions`, so the shared primitive needs no signature change.
 *
 * CALIBRATION-FIRST (mt#3162 SC5, graduation tracked by mt#3167): while
 * `ENFORCEMENT_ENABLED` is false this WARNS and returns null (never blocks). Returning the
 * message instead is the one-line flip.
 */
function checkInstructionsForBareProhibition(instructions: string | undefined): string | null {
  const report = analyzeNegativeConstraints(instructions);
  if (report.bare.length === 0) return null;

  const message = buildBareProhibitionMessage(report);

  if (!BARE_PROHIBITION_ENFORCEMENT_ENABLED) {
    log.warn("[tasks.dispatch] Bare prohibition in dispatch instructions (mt#3162, calibration)", {
      phrases: report.bare.map((f) => f.phrase),
      hasLicenceToFalsify: report.hasLicenceToFalsify,
      enforcementEnabled: BARE_PROHIBITION_ENFORCEMENT_ENABLED,
    });
    return null;
  }

  return message;
}

/**
 * Bound applied ON TOP OF `getTracker`'s own (registry-setup.ts) timeout,
 * scoped specifically to Step 5's best-effort telemetry write (mt#3017 R1
 * BLOCKING #2). Deliberately much shorter than registry-setup.ts's 5s bound
 * — that bound exists to give `tasks.dispatch-recover` a real chance at a
 * genuine classification; Step 5 here is "write a row if the tracker is
 * already warm," not something the dispatch pipeline should ever wait
 * seconds for.
 */
const DISPATCH_TRACKER_LOOKUP_TIMEOUT_MS = 1500;

/**
 * Resolve the tracker for Step 5's invocation-row write, bounded by
 * `timeoutMs` (default `DISPATCH_TRACKER_LOOKUP_TIMEOUT_MS`) so a
 * slow-to-warm or hung tracker degrades to "skip the write" (same as the
 * pre-mt#3017 behavior) instead of adding latency to the dispatch pipeline
 * (mt#3017 R1 BLOCKING #2). Exported + timeout-injectable so a test can
 * exercise the timeout-loss branch with a small `timeoutMs` instead of
 * waiting out the real production bound.
 */
export async function getTrackerForDispatch(
  getTracker: (() => Promise<SubagentDispatchTracker | null>) | undefined,
  timeoutMs: number = DISPATCH_TRACKER_LOOKUP_TIMEOUT_MS
): Promise<SubagentDispatchTracker | null> {
  if (!getTracker) return null;
  const TIMEOUT_SENTINEL = Symbol("dispatch-tracker-lookup-timeout");
  // Arm before invoking the lookup. The shared raceAgainstTimeout takes an existing promise.
  const timeout = Promise.withResolvers<typeof TIMEOUT_SENTINEL>();
  const timer = setTimeout(() => timeout.resolve(TIMEOUT_SENTINEL), timeoutMs);
  try {
    const result = await Promise.race([getTracker(), timeout.promise]);
    return result === TIMEOUT_SENTINEL ? null : result;
  } catch (err: unknown) {
    log.debug("[tasks.dispatch] getTracker threw while resolving for Step 5", {
      error: getLoggableErrorSummary(err),
    });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function createTasksDispatchCommand(
  getPersistenceProvider: () => PersistenceProvider,
  getSessionProvider: () => Promise<
    import("@minsky/domain/session/types").SessionProviderInterface
  >,
  getTaskGraphService: () => TaskGraphService,
  getTaskService: () => import("@minsky/domain/tasks/taskService").TaskServiceInterface,
  /**
   * Optional tracker for recording subagent invocations (mt#1737).
   * When provided, a pending row is written at dispatch time so that
   * crashed subagents leave a stale-pending row that is classifiable later.
   * When absent (e.g., DB unavailable at startup), the write is skipped silently.
   *
   * Async (mt#3017) — `registry-setup.ts`'s `getTracker` now AWAITS an
   * in-flight DB-connection resolution (bounded by its OWN 5s timeout)
   * instead of returning null immediately on every call that races the
   * async init. Without awaiting here, the very first `tasks.dispatch` call
   * after every process restart would silently skip writing the invocation
   * row even though the DB was healthy and about to become available.
   *
   * mt#3017 R1 BLOCKING #2: awaiting registry-setup.ts's full 5s timeout
   * directly at this callsite would couple the WHOLE dispatch pipeline's
   * latency to DB availability for what is documented as a best-effort
   * telemetry write. `getTrackerForDispatch` below applies its OWN, much
   * shorter bound (`DISPATCH_TRACKER_LOOKUP_TIMEOUT_MS`) on top, so a slow
   * or warming-up tracker degrades to "skip the write" — same as the
   * pre-mt#3017 behavior — well before it could stall Step 5.
   */
  getTracker?: () => Promise<SubagentDispatchTracker | null>,
  startSession: DispatchSessionStarter = startDispatchSession,
  authorPathKind?: AuthorPathKind,
  verifySetup: typeof verifyWorkerSetup = verifyWorkerSetup,
  preparePlan: typeof planWorker = planWorker
) {
  const taskDeps = () => ({
    persistenceProvider: getPersistenceProvider(),
    taskService: getTaskService(),
  });

  const command = {
    id: "tasks.dispatch",
    name: "dispatch",
    description:
      "Create a subtask, start a session, and generate a subagent prompt — all in one call",
    parameters: tasksDispatchParams,
    execute: async (
      params: InferParams<typeof tasksDispatchParams>,
      context?: { interface?: string },
      // Filled as title mode creates things, so the wrapper below knows what to close.
      minted: MintedTask = {}
    ) => {
      const p = params;
      const clove = requestedClovePilot(p.cloveBinary, context);

      // Defensive default (mt#2695): `defaultValue: "implementation"` on the `type` param def
      // above is what actually applies the default at the MCP/CLI boundaries — the Zod
      // schema's `.default(...)` alone never reaches this function's caller. This assignment
      // is a second, cheap layer of protection so any calling path that bypasses the
      // parameter-map layer (a direct `command.execute()` call, a future refactor) still
      // cannot reach `params.type.charAt(0)` in prompt-generation.ts with `type` unset.
      p.type = p.type ?? "implementation";

      // Evidence gate (mt#2488): a subagent dispatch must carry the premise it rests on as
      // a STRUCTURED, mechanically-validated argument — generalizing the mt#2215 forceBypass
      // tool-boundary evidence gate. Dispatching on an unverified premise (R7: a fix subagent
      // spawned on a misdiagnosed CI failure) is the failure this retires. Throws
      // ValidationError when the premise is absent or not well-formed, blocking the dispatch.
      const premise: EvidenceArgument = validateEvidenceArgument(
        {
          claim: p.premiseClaim,
          falsifier: p.premiseFalsifier,
          evidence: p.premiseEvidence,
        },
        {
          action: "tasks.dispatch",
          // mt#3162: the negative half of the same gate — a prohibition in `instructions`
          // must carry its basis. mt#3167 narrowed the check here too: it once also required
          // an explicit licence to falsify, retired at 8/8 measured false positives.
          structuralCheck: () => checkInstructionsForBareProhibition(p.instructions),
        }
      );
      log.info("[tasks.dispatch] Evidence gate passed", {
        claim: premise.claim,
        falsifier: premise.falsifier,
      });

      // Mode selection (mt#2657): `taskId` dispatches an EXISTING task; `title` creates a new
      // one. Exactly one must be supplied — the two modes' remaining params don't compose.
      // Validated before the harness check (like the evidence gate above) so input-shape errors
      // are deterministic regardless of environment/harness capability.
      validateDispatchMode(p);
      const { refuseUnauthorizedImplementationHold, generateSubagentPrompt, parseScopeFileList } =
        await import("@minsky/domain/session/prompt-generation");
      refuseUnauthorizedImplementationHold({
        instructions: p.instructions,
        intent: p.intent,
        type: p.type,
        principalHoldQuote: p.principalHoldQuote,
      });
      const isExistingTaskMode = Boolean(p.taskId);
      const plan = explicitWorker(p) ? await preparePlan(p, context?.interface) : undefined;
      // Validate before walking task status, creating a task, or starting a workspace.
      if (plan || !isExistingTaskMode) parseScopeFileList(p.scope, "/");
      // A process can identify the client without identifying a conversation.
      // Explicit preparation in that case must not create or advance work.
      const existingOnly =
        plan &&
        (plan.catalogSource === "reported" ||
          plan.parentClient === "unknown" ||
          !conversationIdFromAgentId(workspaceActor(p.callerActorId, context?.interface)));

      // mt#5153 (closes mt#4510 SC1-2): over MCP the caller's identity is the
      // witness — this tool runs inside the shared daemon, whose environment is
      // its spawner's, which is how a Claude Code caller read as `standalone`
      // on 2026-08-24 and 2026-09-03. On the CLI path there is no caller id and
      // the environment is the process's own.
      const harness = resolveAgentHarness({
        callerAgentId: typeof p.callerActorId === "string" ? p.callerActorId : null,
      });

      if (!plan && !hasNativeSubagentSupport(harness)) {
        const witness =
          typeof p.callerActorId === "string"
            ? `the MCP client identity ${p.callerActorId}`
            : "this process's environment";
        return {
          success: false,
          error:
            `Standalone agent loop not yet available. ` +
            `Detected harness: "${harness}" (from ${witness}). ` +
            `For explicit preparation, supply taskId, targetClient and model, or use ` +
            `session_generate_prompt in your existing workspace. Launch separately on a supported client.`,
          harness,
        };
      }

      // Resolved once, used both by the existing-task-mode resume-detection check (crash-safety,
      // mt#2695 — see below) and by Step 3's session creation further down.
      const dispatchSessionProvider = await getSessionProvider();

      let taskId: string;
      const statusWalk: string[] = [];
      // Set when existing-task mode detects a stranded prior dispatch (crash-safety resume path,
      // mt#2695) — a non-undefined value here skips Step 3's `service.start()` call entirely.
      let resumedSessionId: string | undefined;

      if (isExistingTaskMode) {
        // Existing-task mode (mt#2657): walk the task's current status to READY, calling the
        // SAME domain function `tasks_status_set` calls (`setTaskStatusFromParams`) — see
        // module header "Guard composition" note for what that function does and doesn't
        // enforce today, and the "Crash-safety" note for the resume path below. See module
        // header also for the spec-read guard composition note (enforced by the harness hook,
        // not here).
        const { normalizeTaskIdInput } = await import(
          "@minsky/domain/tasks/commands/shared-helpers"
        );
        taskId = normalizeTaskIdInput(p.taskId);
        log.debug("[tasks.dispatch] Existing-task mode", { taskId });

        const { TASK_STATUS } = await import("@minsky/domain/tasks/taskConstants");

        // Never walk a task or allocate a workspace on a reported catalog or an unknown caller.
        const { status, walked } = existingOnly
          ? { status: (await getTaskService().getTask(taskId))?.status, walked: [] }
          : await walkTaskToReady(taskId, taskDeps());
        if (existingOnly && status !== TASK_STATUS.IN_PROGRESS) {
          throw new MinskyError(
            "Use an in-progress task with an existing workspace. Check the task and workspace before preparing a worker."
          );
        }
        statusWalk.push(...walked);

        if (status !== TASK_STATUS.READY) {
          // Crash-safety (mt#2695): RESUME, not rollback. Chosen deliberately — see module
          // header. A prior dispatch that crashed AFTER the status walk + session_start but
          // BEFORE prompt generation leaves the task IN-PROGRESS with a freshly-created
          // session that has SessionStatus.CREATED (start-session-operations.ts:392) and no
          // commits — CREATED only ever advances to ACTIVE on a first commit
          // (session-commands.ts:504-507). A repeat dispatch for the same task detects that
          // exact signature and completes the remaining step (prompt generation) against the
          // existing session instead of refusing outright.
          //
          // Resume was picked over rollback because it's idempotent-safe: reusing an untouched
          // session to regenerate a prompt has no destructive failure mode. Rollback (deleting
          // the CREATED session / reverting status) risks discarding a session that a human —
          // not a crashed dispatch — is genuinely about to start working in; there is also no
          // bypass for SessionService.start()'s "actively in use" refusal
          // (start-session-operations.ts:245-249) that a rollback-then-retry design could rely
          // on instead, since `recover` only ever applies to stale/orphaned liveness, never
          // "healthy" (which is what a just-created session always reports).
          //
          // Known tradeoff: this heuristic cannot structurally distinguish "stranded dispatch"
          // from "a human ran session_start moments ago and hasn't committed yet" — both look
          // identical (IN-PROGRESS task + CREATED session). Accepted as a rare, low-cost
          // false-positive: the worst case is a redundant prompt regenerated for a session
          // that's already in progress, not data loss.
          if (status === TASK_STATUS.IN_PROGRESS) {
            const existingSession = await dispatchSessionProvider.getSessionByTaskId(taskId);
            const { SessionStatus } = await import("@minsky/domain/session/types");

            if (plan && (!existingSession?.sessionId || existingSession.taskId !== taskId)) {
              throw new MinskyError(
                "Check the task's workspace identity. No new workspace was started."
              );
            }
            if (existingSession && existingSession.status === SessionStatus.CREATED) {
              resumedSessionId = existingSession.sessionId;
              log.debug("[tasks.dispatch] Detected stranded dispatch — resuming", {
                taskId,
                sessionId: resumedSessionId,
              });
            } else {
              return {
                success: false,
                error:
                  `Task ${taskId} is IN-PROGRESS with no resumable session ${
                    existingSession
                      ? `("${existingSession.sessionId}" already has committed work — status: ` +
                        `${existingSession.status}); another actor may be using it.`
                      : `(no session exists for this task).`
                  } If this is a genuine collision, coordinate with the other actor. If it's ` +
                  `safe to reset, the repair path is via PLANNING — IN-PROGRESS -> READY is NOT ` +
                  `a valid status-machine transition: tasks_status_set taskId:"${taskId}" ` +
                  `status:"PLANNING", then status:"READY", then re-dispatch.`,
                taskId,
                harness,
              };
            }
          } else {
            return {
              success: false,
              error:
                `Task ${taskId} is in status ${status}; tasks.dispatch existing-task mode walks ` +
                `TODO -> PLANNING -> READY automatically but cannot resolve from ${status}. ` +
                `Advance or resolve the task manually (e.g. via tasks_status_set), then dispatch.`,
              taskId,
              harness,
            };
          }
        }
        if (!resumedSessionId) {
          log.debug("[tasks.dispatch] Status walk complete", { taskId, statusWalk, from: status });
        }
      } else {
        // New-task mode: create the task, optionally wire a parent edge.
        log.debug("[tasks.dispatch] Creating task", { title: p.title, parent: p.parentTaskId });

        const { createTaskFromTitleAndSpec } = await import("@minsky/domain/tasks");
        const taskResult = await createTaskFromTitleAndSpec(
          {
            title: p.title as string,
            spec: p.description || p.instructions,
            workspace: process.cwd(),
            // mt#5136: a dispatch that mints its own task is an agent channel.
            origin: "agent",
          },
          { persistenceProvider: getPersistenceProvider(), taskService: getTaskService() }
        );

        taskId = taskResult.id;
        minted.taskId = taskId;
        minted.spec = p.description || p.instructions;
        log.debug("[tasks.dispatch] Task created", { taskId });

        if (p.parentTaskId) {
          try {
            const service = getTaskGraphService();
            await service.addParent(taskId, p.parentTaskId);
            log.debug("[tasks.dispatch] Parent edge added", { taskId, parent: p.parentTaskId });
          } catch (err) {
            log.warn(`[tasks.dispatch] Failed to set parent: ${err}`);
          }
        }

        // mt#6105: a new task is TODO, where no session may start.
        statusWalk.push(...(await walkTaskToReady(taskId, taskDeps())).walked);
      }

      // Step 3: Start a session for the task — SKIPPED when resuming a stranded dispatch
      // (mt#2695; see the resume-detection block above). Calling `service.start()` again here
      // would unconditionally throw "actively in use" against the just-created session (a
      // "healthy"-liveness session per SessionService.start's precondition check —
      // start-session-operations.ts:245-249 — has NO bypass; `recover` only covers
      // stale/orphaned liveness), so a resumed dispatch reuses the existing sessionId directly
      // instead of calling `.start()` at all.
      let sessionId: string;
      let setup: WorkspaceSetup | undefined;
      if (resumedSessionId) {
        sessionId = resumedSessionId;
        log.debug("[tasks.dispatch] Resuming stranded dispatch — reusing session", {
          taskId,
          sessionId,
        });
      } else {
        log.debug("[tasks.dispatch] Starting session", { taskId });
        let sessionResult: Awaited<ReturnType<DispatchSessionStarter>>;
        try {
          sessionResult = await startSession({
            taskId,
            clove,
            callerDir: sessionStartCallerDir(context),
            sessionProvider: dispatchSessionProvider,
            taskService: getTaskService(),
          });
        } catch (error) {
          // A reservation can outlive a failed start, even without a workspace row.
          return { ...cloveFailure(error), taskId, harness };
        }

        if (!sessionResult?.sessionId) {
          if (!isExistingTaskMode) throw new Error("session start returned no session");
          return {
            success: false,
            error: `Session start failed for task ${taskId}`,
            taskId,
            harness,
          };
        }

        sessionId = sessionResult.sessionId;
        minted.sessionId = sessionId;
        setup = sessionResult.setup;
        minted.managed = setup?.source === "clove" || (Boolean(clove) && !setup);
        await emitSessionStartedEvent(
          getPersistenceProvider,
          { sessionId, taskId },
          workspaceActor(p.callerActorId, context?.interface)
        );
        log.debug("[tasks.dispatch] Session started", { sessionId });
      }

      // Step 4: Generate the subagent prompt
      if (plan) {
        const record = await dispatchSessionProvider.getSession(sessionId);
        checkWorkerWorkspace(record, taskId, sessionId, "dispatch");
        if (plan.target.workerContext === "synthetic") {
          return {
            ...preparedWorker(plan, p, taskId, sessionId),
            ...(setup && { setup }),
            premise,
            statusWalk,
            mode: "existing",
            resumed: Boolean(resumedSessionId),
          };
        }
      }
      log.debug("[tasks.dispatch] Generating prompt", { taskId, type: p.type });
      const { resolveSessionDirectory } = await import(
        "@minsky/domain/session/resolve-session-directory"
      );

      const sessionProvider = dispatchSessionProvider;
      const unavailable = (reason: string) => ({
        ...workerSetupFailure(sessionId, taskId, reason, setup),
        harness,
      });
      if (setup && !setup.ready) return unavailable(setup.reason);
      if (clove && !resumedSessionId && !setup) return unavailable("missing-setup");

      let sessionDir: string;
      try {
        sessionDir = await resolveSessionDirectory(sessionId, sessionProvider);
      } catch (error) {
        if (!resumedSessionId && !setup) throw error;
        if (setup) setup = { ...setup, ready: false, reason: "verification" };
        // A provider can include a private mount path or credentials in the original error.
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        const detail =
          code === "ENOENT"
            ? "Workspace directory was not found."
            : code === "EACCES" || code === "EPERM"
              ? "Workspace directory access was denied."
              : "Could not resolve the workspace directory. Check the workspace record and path.";
        return { ...unavailable("workspace-directory"), detail };
      }
      try {
        const verified = await verifySetup(sessionId, sessionDir, setup);
        if (setup?.source === "clove" && verified?.source !== "clove") {
          setup = { ...setup, ready: false, reason: "verification" };
        } else {
          setup = verified ?? setup;
        }
      } catch (error) {
        if (!resumedSessionId && !setup) throw error;
        if (setup) setup = { ...setup, ready: false, reason: "verification" };
        return unavailable("verification");
      }
      if (setup && !setup.ready) return unavailable(setup.reason);
      const plainTaskId = taskId.replace(/^mt#/, "").replace(/^#/, "");

      // mt#1279: shared with session.generate_prompt — one split, one prose
      // rejection, one session-dir prefixing rule.
      const scope = parseScopeFileList(p.scope, sessionDir);

      // mt#6168: the brief and the answer carry the lines of the direction this task serves.
      // A dispatch is a hand-out: the worker's first opening of the task shows them again.
      const directions = await directionsField(
        taskId,
        () => ({ taskService: getTaskService(), graph: getTaskGraphService() }),
        {
          conversation: typeof p.callerActorId === "string" ? p.callerActorId : null,
          when: "handing-out",
        }
      );

      const promptResult = generateSubagentPrompt({
        sessionDir,
        sessionId,
        taskId: plainTaskId,
        type: p.type,
        instructions: p.instructions,
        scope,
        scopeNotes: p.scopeNotes,
        intent: p.intent,
        principalHoldQuote: p.principalHoldQuote,
        model: p.model,
        directions,
        // mt#5413: the caller-resolved harness, not the daemon's environment —
        // without it the generator re-detects from `process.env`, reads
        // `standalone`, and embeds every skill body inline (~150 KB).
        harness,
        ...(plan && { ...targetPrompt(plan, p, authorPathKind), workspacePath: sessionDir }),
      });

      // mt#2865: write the dispatch-intent declaration BEFORE returning the
      // prompt to the caller — see the parallel comment in
      // session/prompt-command.ts for the full rationale. Best-effort;
      // never blocks dispatch on a store-write failure.
      // Explicit plans have no launch yet. A workspace-wide restriction here could block the owner.
      if (!plan && p.intent === "read-only") {
        try {
          const { declareReadOnlyIntent } = await import(
            "@minsky/domain/session/dispatch-intent-writer"
          );
          // mt#5870: a failed lookup costs the short id only, never the declaration.
          const record = await dispatchSessionProvider.getSession(sessionId).catch(() => null);
          const declared = declareReadOnlyIntent(sessionId, {
            issuedBy: `tasks.dispatch:${taskId}`,
            taskId,
            shortId: record?.shortId,
            // Not pre-truncated here — the writer itself sanitizes (strips
            // newlines, caps length) at declaration time (mt#2865 PR #2033
            // R1 BLOCKING #2), so every caller gets the same guaranteed-clean
            // persisted shape regardless of what it passes.
            reason: p.instructions,
          });
          if (!declared) {
            log.warn(
              `[tasks.dispatch] Failed to write read-only dispatch-intent declaration for session ${sessionId}`
            );
          }
        } catch (err) {
          log.warn(`[tasks.dispatch] dispatch-intent declaration write threw: ${err}`);
        }
      }

      if (plan) {
        return {
          ...preparedWorker(plan, p, taskId, sessionId, promptResult),
          ...(setup && { setup }),
          premise,
          statusWalk,
          mode: "existing",
          resumed: Boolean(resumedSessionId),
          sessionDir,
          ...(directions && { directions }),
        };
      }

      // TODO(mt#441): When native subagent dispatch ships, set _meta["io.minsky/agent_id"]
      // on each MCP request the dispatched subagent makes. The value should be:
      //   `minsky.native-subagent:run:${taskId}@${callerAgentId}`
      // where callerAgentId is the agentId of the dispatching agent (resolved by the server
      // from the current request's extras). The subagent prompt or session record should
      // carry the parent agentId so the subagent knows its parent chain.
      // See: src/domain/agent-identity/resolve.ts for the resolver,
      //      src/domain/agent-identity/layer2.ts for the _meta key constant (AGENT_ID_META_KEY).

      // Step 5 (mt#1737): Write a pending invocation row at dispatch time.
      //
      // Outcome choice (mt#1770): `pending` — the dispatch-time placeholder the
      // SubagentStop classifier overwrites via upsert on subagentSessionId.
      //
      // This used to seed `crashed-no-output` as a "pessimistic default," with the
      // note "there is no `pending` enum value in the schema (deferred follow-up)."
      // That follow-up is mt#1770, and the pessimistic default turned out to be
      // actively wrong: `crashed-no-output` reads as an OBSERVATION to every
      // consumer, so a row that was merely never closed became indistinguishable
      // from a subagent that genuinely produced nothing. Measured 2026-07-31:
      // 6 of 19 dispatches in 48h carried that verdict while their tasks had
      // actually shipped, and `tasks_dispatch-recover` was spending its 2-attempt
      // auto-resume bound on the phantoms.
      //
      // If the SubagentStop hook never fires, the row now stays `pending` — which
      // is the truthful description of that state (nobody observed an outcome),
      // not a worst-case guess dressed as a measurement.
      //
      // Correlation key: PR #1053 R1 BLOCKING #1 — the upsert key MUST be the
      // subagent's Minsky session ID, which is known at BOTH dispatch time
      // (here, as `sessionId`) AND SubagentStop time (extracted from `cwd`).
      // The harness's `agent_id` is NOT used as the key — it's stored
      // separately in `agentSessionId` at Stop time. Without this correlation
      // the upsert would fail and the dispatch row would orphan as a duplicate.
      try {
        const tracker = await getTrackerForDispatch(getTracker);
        if (tracker) {
          const invocationId = await tracker.recordSubagentInvocation({
            taskId,
            subagentSessionId: sessionId, // Minsky session id of the subagent's workspace
            // mt#5610: the owner from the start, so a dispatch whose Agent call never
            // happens is still reported to the conversation that prepared it.
            parentAgentSessionId: conversationIdFromAgentId(resolveCallerActorId(p.callerActorId)),
            agentType: promptResult.agentType ?? p.type,
            suggestedModel: promptResult.suggestedModel ?? null,
            startedAt: new Date(),
            outcome: "pending",
          });
          log.debug("[tasks.dispatch] Pending invocation row written", { taskId, invocationId });

          // mt#2831 R1 BLOCKING #1: write the current-invocation marker so the
          // SubagentStop hook can bind its eventual Stop-time update to THIS exact
          // row (strong binding) instead of guessing by subagentSessionId — see
          // SubagentDispatchTracker.recordSubagentInvocation's docstring. Best-effort;
          // a write failure here just means the Stop hook falls back to the
          // heuristic upsert path, same as before this mechanism existed.
          //
          // mt#2831 R3 NB #3: nested try/catch for symmetry with
          // dispatch-recover-command.ts's marker-write guard (R3 BLOCKING #2) —
          // this whole Step 5 block is already inside the OUTER try/catch below,
          // so a throw here was already non-fatal to `tasks.dispatch`, but an
          // inner guard keeps a marker-write failure from masking whether the
          // INVOCATION ROW write (the more important of the two) itself
          // succeeded, and gives the marker failure its own distinct log line.
          if (invocationId) {
            try {
              const { writeCurrentInvocationMarker } = await import(
                "@minsky/domain/session/current-invocation-marker"
              );
              const wrote = await writeCurrentInvocationMarker(sessionDir, sessionId, invocationId);
              if (!wrote) {
                log.warn("[tasks.dispatch] Failed to write current-invocation marker", {
                  taskId,
                  sessionDir,
                });
              }
            } catch (err) {
              log.warn("[tasks.dispatch] current-invocation marker write threw unexpectedly", {
                taskId,
                sessionDir,
                error: getLoggableErrorSummary(err),
              });
            }
          }
        }
      } catch (err) {
        // Non-fatal: fail-safe. The invocation row is best-effort telemetry.
        log.warn(`[tasks.dispatch] Failed to write pending invocation row: ${err}`);
      }

      return {
        success: true,
        mode: isExistingTaskMode ? "existing" : "created",
        taskId,
        parentTaskId: isExistingTaskMode ? undefined : p.parentTaskId,
        statusWalk,
        // mt#2695: true when this dispatch resumed a stranded session left by a prior dispatch
        // that crashed after session creation but before prompt generation, rather than
        // creating a new session.
        resumed: Boolean(resumedSessionId),
        ...(setup && { setup }),
        sessionId,
        sessionDir,
        harness,
        prompt: promptResult.prompt,
        suggestedModel: promptResult.suggestedModel,
        ...(p.model === undefined && { modelNotice: DEFAULT_MODEL_NOTICE }),
        agentType: promptResult.agentType,
        skillsEmbedded: promptResult.skillsEmbedded,
        scopeWarning: promptResult.scopeWarning,
        batches: promptResult.batches,
        premise,
        ...(directions && { directions }),
      };
    },
  };

  return { ...command, execute: closingMintedTask(taskDeps, command.execute) };
}
