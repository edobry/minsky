import type { AuthorPathKind } from "@minsky/domain/session/parent-publication";
/**
 * Session Generate Prompt Command
 *
 * Generates complete subagent prompt strings for session work.
 */
import { CommandCategory, type CommandDefinition, type InferParams } from "../../command-registry";
import { type LazySessionDeps, withErrorLogging } from "./types";
import { z } from "zod";
import { SubagentDispatchTracker } from "../../../../mcp/subagent-dispatch-tracker";
import { CONNECTOR_PROMPT_CALLER_ID } from "../../../../mcp/connector-caller";
import { log } from "@minsky/shared/logger";
import { CALLER_ACTOR_ID_PARAM } from "../client-resolution";
import type { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import { directionsField } from "../tasks/direction-field";
import { WORKER_INSTRUCTIONS_DESCRIPTION } from "./worker-instructions-description";
import { resolveAgentHarness } from "@minsky/domain/runtime/harness-detection";
import {
  conversationIdFromAgentId,
  resolveCallerActorId,
} from "@minsky/domain/agent-identity/index";

import { normalizeTaskIdInput } from "@minsky/domain/tasks/commands/shared-helpers";
import { MinskyError } from "@minsky/domain/errors";
import { verifyWorkerSetup, workerSetupFailure } from "./local-clove";
import {
  DEFAULT_MODEL_NOTICE,
  checkWorkerWorkspace,
  explicitWorker,
  planWorker,
  preparedWorker,
  targetPrompt,
  workerParameters,
} from "./worker-handoff";

import {
  checkCheckoutTarget,
  checkoutForPrompt,
  checkoutHandoff,
  prepareAtCheckout,
  type WorkerCheckoutInspection,
} from "./worker-checkout";

type PromptDeps = Awaited<ReturnType<LazySessionDeps>> & {
  inspectWorkerCheckout?: WorkerCheckoutInspection;
};

const promptCommandParams = {
  ...workerParameters,
  workerCheckout: {
    schema: z.string(),
    description:
      "A verified project worker in an existing checkout. " +
      "Omit for local preparation. " +
      "Pass JSON {expected:{checkout,live,binding,controllerHost,required,shellMarker,fileMarker,writeMarker,replaceMarker},observed:{checkout,live,shell,files,routes,publication,cleanup,tools,steps}}. " +
      "Supply the assignment and a fresh independent observation. checkout={host,root,repository,revision,runId}, with the full commit and physical absolute root. live={taskId,sessionId,owner,version}. " +
      "Each of shell and files reports {host,root,read} from its actual tool, reading the other tool's distinct marker. " +
      "Use a nonsecret label for the worker MCP connection in binding. " +
      "In routes supply {binding,host,root,read} per prescribed tool. " +
      "session_read_file reads shellMarker. When commands are required, session_exec reads fileMarker before edits. " +
      "For session_write_file and session_search_replace record before and read in the worker shell. " +
      "The writer changes fileMarker to writeMarker, then replacement changes writeMarker to replaceMarker. Use distinct markers. " +
      "If the worker publishes, resolve session_commit and session_pr_create separately without publishing. " +
      "For each name supply observed.publication[name]={operation,binding,host,root,repository,revision,runId,taskId,sessionId,read}. " +
      "Use that operation's destination to read replaceMarker. Stop if inspection is unavailable. " +
      "After all reads remove only the two probes. Supply observed.cleanup={host,root,before,after}. " +
      "Before probing and after cleanup, record probesAbsent=true and matching SHA-256 digests for index and worktree including untracked files. " +
      "Map tools to exercised, unverified or unavailable. " +
      "Project receipts require memory_search and memory_get. " +
      "List assignment needs in required, including workspace, hooks, bun or session_exec as applicable. " +
      "Optional steps contain {name,host,durationMs}. " +
      "Use relative file scope. " +
      "Confirm handoff.checkout matches the current run before sending. " +
      "Recheck on resume. " +
      "No launch or permission change.",
    required: false,
  },
  model: {
    schema: z.string().optional(),
    description:
      "Pin an exact worker model with targetClient. Choose a listed model or a registered Claude alias.",
    required: false,
  },
  task: { schema: z.string(), description: "Task ID (required)", required: true },
  type: {
    schema: z.enum(["implementation", "refactor", "review", "cleanup", "audit"]),
    description: "Prompt type: implementation, refactor, review, cleanup, or audit",
    required: true,
  },
  instructions: {
    schema: z.string(),
    description: WORKER_INSTRUCTIONS_DESCRIPTION,
    required: true,
  },
  scope: {
    schema: z.string(),
    description:
      "Comma-separated list of FILE PATHS to constrain the subagent to. Paths only — this " +
      "value is comma-split, each chunk is rendered as a bullet under 'Only modify the " +
      "following files:', and the parallel-work guard re-reads it to detect PR collisions. " +
      "A chunk is path-shaped when it has NO internal whitespace AND either contains a '/' " +
      "or ends in a file extension; anything else (a prose fragment, or a bare word like " +
      "'tests') is REJECTED with an error naming it, rather than rendered as a fabricated " +
      "path (mt#1279). Put prose scope descriptions in `scopeNotes` instead.",
    required: false,
  },
  scopeNotes: {
    schema: z.string(),
    description:
      "Free-prose description of what this dispatch covers (mt#1279). Renders as its own " +
      "'## Scope Notes' section in the generated prompt, kept separate from the `scope` " +
      "file list so prose can never be mistaken for a path. Use this for qualifications " +
      "like 'plus tests' or 'do NOT convert the render sites'.",
    required: false,
  },
  omitOperatingEnvelope: {
    schema: z.boolean(),
    description:
      "Suppress the Operating Envelope block (budget awareness, graceful exit, handoff-note convention). Default: envelope is included.",
    required: false,
  },
  principalHoldQuote: {
    schema: z.string(),
    description:
      "Principal-quoted authorization for an implementation hold that withholds commit, push, or pull-request steps. Without it, those instruction holds are refused (mt#6886).",
    required: false,
  },
  intent: {
    schema: z.enum(["read-only", "implementation", "parent-publishes"]),
    description:
      'Use "parent-publishes" for an explicit project implementation with an exact file scope. The parent owns checks and publication unless workerTestFiles names focused checks. ' +
      'Dispatch intent (mt#2865). Defaults to "implementation" — no behavior change from before ' +
      'this param existed. "read-only" adds an explicit read-only-bound section to the generated ' +
      "prompt AND writes a TTL-bound declaration to the dispatch-intent store for this session — " +
      "the PreToolUse write-gate guard (dispatch-intent-write-gate.ts) then DENIES every session " +
      "tool that changes files, commits, this session or its pull request (posting a review stays " +
      "allowed) for ANY subagent operating in this session while the declaration is live, " +
      "regardless of which specific agent_id makes the call (covers a context-inheriting `fork`, " +
      "not just the dispatched agent itself). IMPORTANT: on " +
      '"read-only" the generated prompt also SILENTLY OMITS the commit/PR instructions ' +
      "(the `session_commit`/`session_pr_create` sections present in an `implementation`-intent " +
      "prompt) and forces the read-only Operating Envelope regardless of `type` — since those " +
      "tools are structurally denied for this dispatch, the prompt never tells the agent to use " +
      "them. Use this for bounded lookups (memory search, code investigation, review) dispatched " +
      "from inside an active implementation context — never fork for those; see " +
      "subagent-routing.mdc.",
    required: false,
  },
  // mt#5413: the prompt's shape (lean vs skills-embedded) follows the CALLER's
  // harness, not the shared daemon's environment. Server-injected for this tool.
  callerActorId: CALLER_ACTOR_ID_PARAM,
};

type PromptInput = InferParams<typeof promptCommandParams>;

export function createSessionGeneratePromptCommand(
  getDeps: () => Promise<PromptDeps>,
  getTaskGraphService?: () => TaskGraphService,
  authorPathKind?: AuthorPathKind,
  verifySetup: typeof verifyWorkerSetup = verifyWorkerSetup
): CommandDefinition {
  return {
    id: "session.generate_prompt",
    category: CommandCategory.SESSION,
    name: "generate_prompt",
    description: "Generate a complete subagent prompt for session work",
    parameters: promptCommandParams,
    execute: withErrorLogging("session.generate_prompt", async (params: PromptInput, context) => {
      const { SessionService } = await import("@minsky/domain/session/session-service");
      const { generateSubagentPrompt, parseScopeFileList } = await import(
        "@minsky/domain/session/prompt-generation"
      );
      const { resolveSessionDirectory } = await import(
        "@minsky/domain/session/resolve-session-directory"
      );

      const plan =
        explicitWorker(params) || params.model !== undefined
          ? await planWorker(params, context?.interface)
          : undefined;
      checkCheckoutTarget(params.workerCheckout, plan);
      const deps = await getDeps();
      const service = new SessionService(deps);

      const {
        task,
        type,
        instructions,
        scope: scopeRaw,
        scopeNotes,
        omitOperatingEnvelope,
        intent,
      } = params;

      const session = await service.get({ task });

      if (!session) {
        throw new Error(`No session found for task '${task}'`);
      }

      const sessionId = session.sessionId;
      const qualified = normalizeTaskIdInput(task);
      if (plan) {
        if (session.taskId !== qualified || !sessionId) {
          throw new MinskyError(
            "Check the current workspace and task identity before preparing a worker."
          );
        }
        const current = await deps.taskService.getTask(qualified);
        if (!current || normalizeTaskIdInput(current.id) !== qualified) {
          throw new MinskyError(
            "The task must exist and match the current workspace before preparation."
          );
        }
        const stored = await deps.sessionProvider.getSession(sessionId);
        checkWorkerWorkspace(stored, qualified, sessionId, "direct");
        if (plan.target.workerContext === "synthetic") {
          return preparedWorker(plan, params, qualified, sessionId);
        }
      }
      const sessionDir = await resolveSessionDirectory(sessionId, deps.sessionProvider);
      // A workspace can exist while its install is changing or awaiting verification.
      // Stop before preparing project access or recording a pending invocation.
      const setup = await verifySetup(sessionId, sessionDir);
      if (setup && !setup.ready) {
        return workerSetupFailure(sessionId, session.taskId ?? qualified, setup.reason, setup);
      }

      // mt#1279: one shared parser for the split + prose rejection + session-dir
      // prefixing, so this command and tasks.dispatch cannot drift.
      const scope = parseScopeFileList(scopeRaw, sessionDir);
      const checkout = checkoutForPrompt(params.workerCheckout, {
        repository: session.repoName,
        sessionId,
        taskId: qualified,
        root: sessionDir,
        scope: scopeRaw,
      });

      const taskId = task.replace(/^mt#/, "").replace(/^#/, "");

      // mt#6168: the brief prints the lines of the direction this task serves, and so does
      // the answer. A brief is a hand-out: the worker's first opening shows them again.
      const directions = await directionsField(
        session.taskId ?? task,
        () => {
          if (!getTaskGraphService) throw new Error("TaskGraphService not available");
          return { taskService: deps.taskService, graph: getTaskGraphService() };
        },
        {
          conversation: typeof params.callerActorId === "string" ? params.callerActorId : null,
          when: "handing-out",
        }
      );

      const result = generateSubagentPrompt(
        prepareAtCheckout(
          {
            sessionDir,
            sessionId,
            taskId,
            type,
            instructions,
            scope,
            scopeNotes,
            omitOperatingEnvelope,
            intent,
            principalHoldQuote: params.principalHoldQuote,
            directions,
            harness: resolveAgentHarness({
              callerAgentId: typeof params.callerActorId === "string" ? params.callerActorId : null,
            }),
            nameSkills: params.callerActorId === CONNECTOR_PROMPT_CALLER_ID,
            ...(plan && {
              ...targetPrompt(plan, params, authorPathKind),
              workspacePath: sessionDir,
            }),
          },
          checkout,
          checkout ? deps.inspectWorkerCheckout : undefined
        )
      );

      // mt#2865: write the dispatch-intent declaration BEFORE the caller
      // dispatches the subagent (this call returns the prompt text; the
      // caller passes it to the Agent tool next) — so the write-gate guard
      // is already live by the time the subagent (or a fork it later
      // spawns, inheriting the SAME session) makes its first tool call.
      // Best-effort: never blocks prompt generation on a store-write
      // failure — the declaration is defense-in-depth, not correctness-
      // critical for the prompt text itself (which already states the
      // read-only bound regardless of whether the write succeeded).
      // Explicit plans have no launch yet. A workspace-wide restriction here could block the owner.
      if (!plan && intent === "read-only") {
        try {
          const { declareReadOnlyIntent } = await import(
            "@minsky/domain/session/dispatch-intent-writer"
          );
          const declared = declareReadOnlyIntent(sessionId, {
            issuedBy: `session.generate_prompt:${task}`,
            taskId: session.taskId,
            shortId: session.shortId,
            // Not pre-truncated here — the writer itself sanitizes (strips
            // newlines, caps length) at declaration time (mt#2865 PR #2033
            // R1 BLOCKING #2), so every caller gets the same guaranteed-clean
            // persisted shape regardless of what it passes.
            reason: instructions,
          });
          if (!declared) {
            log.warn(
              `[session.generate_prompt] Failed to write read-only dispatch-intent declaration for session ${sessionId}`
            );
          }
        } catch (err) {
          log.warn(`[session.generate_prompt] dispatch-intent declaration write threw: ${err}`);
        }
      }

      if (plan) {
        return {
          ...checkoutHandoff(preparedWorker(plan, params, qualified, sessionId, result), checkout),
          ...(setup && { setup }),
          ...(directions && { directions }),
        };
      }

      // mt#2796: write a pending dispatch-time invocation row so
      // `suggested_model` is populated before the subagent even starts,
      // mirroring tasks.dispatch's Step 5 pending-row pattern (see
      // dispatch-command.ts). This is the primary dispatch path — a main
      // agent calling session_generate_prompt directly (per the Subagent
      // Routing convention) then dispatching via the Agent tool — which,
      // unlike tasks_dispatch, previously wrote no row at all until
      // SubagentStop. The SubagentStop hook upserts on subagentSessionId
      // and never clobbers suggestedModel (it doesn't include the field in
      // its own object literal), so this pending row's value survives.
      // Best-effort — never blocks prompt generation on a tracker failure.
      //
      // R1 BLOCKING fix: `task` is the raw, loosely-formatted caller input
      // (any of "mt#2796" / "2796" / "#2796" — the Zod schema is a bare
      // `z.string()`). Every other writer of `subagent_invocations.task_id`
      // (tasks.dispatch's `taskId`, and the SubagentStop hook's
      // `resolveTaskId`) always produces the qualified "mt#N" form — writing
      // `task` verbatim here would silently store an unqualified id on a
      // bare-numeric or "#N" input, breaking JOINs/reporting against every
      // other qualified taskId in the table.
      //
      // Prefer `session.taskId` — the canonical qualified value already
      // resolved from storage (`service.get({ task })` above), which can't
      // diverge from `session_records.task_id` even when `task` was resolved
      // via auto-detection rather than matched literally. Fall back to
      // `normalizeTaskIdInput` (the same helper dispatch-command.ts uses for
      // its existing-task-mode taskId — NOT `validateQualifiedTaskId`, which
      // qualifies bare input to the legacy "md#" prefix, not "mt#") for the
      // rare case where the resolved session record has no taskId set.
      try {
        const tracker = SubagentDispatchTracker.getInstance();
        await tracker.recordSubagentInvocation({
          taskId: session.taskId ?? qualified,
          subagentSessionId: sessionId,
          // mt#5610: the owner from the start. A prompt handed to a worker outside
          // the Agent tool gets no later write that could name it.
          parentAgentSessionId: conversationIdFromAgentId(
            resolveCallerActorId(
              typeof params.callerActorId === "string" ? params.callerActorId : undefined
            )
          ),
          agentType: result.agentType ?? type,
          suggestedModel: result.suggestedModel ?? null,
          startedAt: new Date(),
          // mt#1770: dispatch-time placeholder, not a classification. This is the
          // seed site that actually FIRES — `session_generate_prompt` is the real
          // dispatch path, while `tasks_dispatch` is effectively unused (mt#2292).
          // Seeding `crashed-no-output` here is what put a false crash verdict on
          // rows that were merely never closed.
          outcome: "pending",
        });
      } catch (err) {
        log.warn(`[session.generate_prompt] Failed to write pending invocation row: ${err}`);
      }

      return {
        success: true,
        ...result,
        modelNotice: DEFAULT_MODEL_NOTICE,
        ...(directions && { directions }),
      };
    }),
  };
}
