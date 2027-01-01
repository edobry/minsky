import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { resolveHandoffCaller } from "@minsky/domain/capacity/claude-handoff";
import {
  PARENT_PUBLISHES,
  requestedPublication,
  checkAuthorBatches,
} from "@minsky/domain/session/parent-publication";
import { prepareIdentity } from "@minsky/domain/session/worker-receipt";
import { MinskyError, ValidationError } from "@minsky/domain/errors";
import { SessionStatus } from "@minsky/domain/session/types";
import { clientFromAgentId } from "@minsky/domain/runtime/harness-detection";
import {
  selectWorker,
  workerReadOnly,
  WORKER_CLIENTS,
  type WorkerSelection,
  type WorkerTarget,
} from "@minsky/domain/session/worker-preparation";
import type {
  GeneratePromptResult,
  GeneratePromptParams,
} from "@minsky/domain/session/prompt-generation";
import { CONNECTOR_PROMPT_CALLER_ID } from "../../../../mcp/connector-caller";
import { grokLaunch } from "./grok-launch";
import { localWorkerModels, reportedWorkerModels } from "./worker-catalog";

export const DEFAULT_MODEL_NOTICE =
  "This legacy suggestion is for Claude Code only. Set targetClient and model to prepare a specific worker. No launch has been confirmed.";

export const workerParameters = {
  workerNewFiles: {
    schema: z.string().optional(),
    required: false,
    description:
      "For parent-publishes only. List the exact comma-separated files in scope to create. Their parent directories must already exist.",
  },
  workerTestFiles: {
    schema: z.string().optional(),
    required: false,
    description:
      "Only for parent-publishes. Comma-separated relative .test files for focused checks. Omit to leave every check with the parent. No extra write access.",
  },
  json: {
    schema: z.boolean().default(false),
    required: false,
    description: "Output the full handoff as JSON. Forward only the prompt field.",
  },
  targetClient: {
    schema: z.enum(WORKER_CLIENTS).optional(),
    required: false,
    description:
      "Prepare a worker for claude-code, codex, antigravity or grok (Grok Build). Pin model. Preparation never launches a worker. Check the returned handoff before launch.",
  },
  reasoningEffort: {
    schema: z.string().optional(),
    required: false,
    description:
      "Exact Codex or Grok effort from the worker picker. Antigravity effort is part of its model name.",
  },
  workerContext: {
    schema: z.enum(["project", "synthetic"]).optional(),
    required: false,
    description:
      "Use project for a workspace worker. Choose synthetic only for an isolated read-only Gemini review or audit with approved public text safe to expose in process arguments. Forward only prompt as directed by handoff.launch.",
  },
  workerCatalog: {
    schema: z.string().optional(),
    required: false,
    description:
      'For remote MCP, supply a JSON array from the worker host, e.g. [{"model":"<id>","efforts":[]}]. A reported list is for preparation in an existing workspace only. Verify it again before launch.',
  },
  billingRoute: {
    schema: z.literal("subscription").optional(),
    required: false,
    description:
      "Explicit worker requests require existing subscription authority. No paid fallback.",
  },
};

export interface WorkerRequest extends WorkerSelection {
  workerCatalog?: string;
  callerActorId?: string;
}

export interface WorkerPlan {
  target: WorkerTarget;
  parentClient: ReturnType<typeof resolveHandoffCaller>;
  catalogSource: "registry" | "local" | "reported";
}

/** Recheck the actual record after allocation or lookup. Dispatch may only resume untouched work. */
export function checkWorkerWorkspace(
  record: { taskId?: string; sessionId?: string; status?: string } | null | undefined,
  taskId: string,
  sessionId: string,
  mode: "direct" | "dispatch"
): void {
  if (
    !sessionId ||
    record?.sessionId !== sessionId ||
    record.taskId !== taskId ||
    (record.status !== SessionStatus.CREATED &&
      !(mode === "direct" && record.status === SessionStatus.ACTIVE))
  ) {
    throw new MinskyError(
      "Check the current workspace status and task identity before preparing a worker."
    );
  }
}

export function explicitWorker(input: WorkerRequest): boolean {
  return (
    input.intent === PARENT_PUBLISHES ||
    input.workerTestFiles !== undefined ||
    input.workerNewFiles !== undefined ||
    input.targetClient !== undefined ||
    input.reasoningEffort !== undefined ||
    input.workerContext !== undefined ||
    input.workerCatalog !== undefined ||
    input.billingRoute !== undefined
  );
}

// The host limit is shared with flags and the environment. Reserve room for both
// and fail before allocating a workspace or returning an unusable argument.
const MAX_PUBLIC_PROMPT_BYTES = 64 * 1024;

function checkArgument(prompt: string): void {
  if (Buffer.byteLength(prompt, "utf8") > MAX_PUBLIC_PROMPT_BYTES) {
    throw new ValidationError(
      `The approved public prompt exceeds ${MAX_PUBLIC_PROMPT_BYTES} UTF-8 bytes. Request a smaller assignment. Do not truncate it or switch channels.`
    );
  }
  if (!prompt.trim() || prompt.includes("\0") || !prompt.isWellFormed()) {
    throw new ValidationError(
      "The synthetic prompt must be valid nonempty text without NUL bytes."
    );
  }
}

export async function planWorker(
  input: WorkerRequest,
  callerInterface?: string
): Promise<WorkerPlan> {
  requestedPublication(input);
  const client = input.targetClient;
  if (!client || !WORKER_CLIENTS.includes(client)) {
    throw new ValidationError("Select targetClient and a model from its current worker list.");
  }
  if (
    input.callerActorId === CONNECTOR_PROMPT_CALLER_ID ||
    clientFromAgentId(input.callerActorId) === "cursor"
  ) {
    throw new ValidationError(
      "This client has no verified worker path. Use an authorized local worker host."
    );
  }
  const parentClient = resolveHandoffCaller({
    callerAgentId: input.callerActorId,
    env: callerInterface === "cli" ? process.env : {},
  });
  if (client === "antigravity" && input.workerContext === "synthetic") {
    checkArgument(input.instructions);
  }
  if (client === "claude-code") {
    if (input.workerCatalog !== undefined) {
      throw new ValidationError("The Claude registry supplies the model. Omit workerCatalog.");
    }
    return { target: selectWorker(input, []), parentClient, catalogSource: "registry" };
  }
  const reported = input.workerCatalog !== undefined;
  const rows =
    input.workerCatalog === undefined
      ? await localWorkerModels(client, callerInterface)
      : reportedWorkerModels(input.workerCatalog);
  return {
    target: selectWorker(input, rows),
    parentClient,
    catalogSource: reported ? "reported" : "local",
  };
}

export function targetPrompt(
  plan: WorkerPlan,
  input?: WorkerRequest,
  authorPathKind?: GeneratePromptParams["authorPathKind"]
): Partial<GeneratePromptParams> {
  const publication = input && requestedPublication(input);
  return {
    ...(publication && {
      workerTestFiles: publication.workerTestFiles,
      workerNewFiles: publication.workerNewFiles,
      authorPathKind,
    }),
    harness: plan.target.client === "claude-code" ? "claude-code" : "standalone",
    workerTarget: plan.target.client,
    model: plan.target.model,
  };
}

function launchFor(target: WorkerTarget, role: string | undefined, readOnly: boolean) {
  const { client, model, reasoningEffort } = target;
  if (client === "codex") {
    return {
      tool: "spawn_agent" as const,
      agent_type: role,
      model,
      fork_turns: "none",
      ...(reasoningEffort && { reasoning_effort: reasoningEffort }),
      input: "message",
    };
  }
  if (client === "claude-code") {
    return { tool: "Agent" as const, subagent_type: role, model, input: "prompt" };
  }
  if (client === "grok") return grokLaunch(target, readOnly);
  const isolated = target.workerContext === "synthetic";
  const settings = {
    useG1Credits: false,
    ...(isolated && {
      permissions: {
        deny: [
          "read_file(*)",
          "write_file(*)",
          "read_url(*)",
          "execute_url(*)",
          "download_url(*)",
          "command(*)",
          "mcp(*)",
        ],
      },
    }),
  };
  return {
    tool: "agy" as const,
    ...(isolated
      ? { input: "argument" as const, promptFlag: "--print" as const }
      : { input: "stream-json" as const }),
    cwd: isolated ? "empty-private-directory" : "workspace",
    args: [
      "--no-server",
      "--model",
      model,
      ...(readOnly ? ["--mode", "plan", "--sandbox"] : []),
      ...(isolated ? ["--disable-slash-commands"] : []),
      "--settings",
      JSON.stringify(settings),
      "--output-format",
      "stream-json",
      ...(isolated ? [] : ["--input-format", "stream-json"]),
    ],
  };
}

function inputInstructions(launch: ReturnType<typeof launchFor>): string {
  if (launch.tool === "grok") {
    return "Use buildGrokInput on the worker host. Check the signed-in included allowance and disabled paid fallback. Pass only the unchanged prompt on stdin without a shell";
  }
  if (launch.tool !== "agy") return "Send only prompt";
  if (launch.input === "argument") {
    return "Only use approved non-secret synthetic text safe to expose in process arguments. The parent adapter appends launch.promptFlag and the exact prompt as two separate arguments to launch.args without a shell and closes stdin";
  }
  return 'Write one JSON line with event "user" and message.content set to the exact prompt on stdin. Close stdin and keep all project text out of process arguments';
}

export function preparedWorker(
  plan: WorkerPlan,
  input: WorkerRequest,
  taskId: string,
  sessionId: string,
  generated?: GeneratePromptResult
) {
  const isolated = plan.target.workerContext === "synthetic";
  if (!isolated && !generated) throw new ValidationError("Generate the project prompt first.");
  const readOnly = workerReadOnly(input);
  checkAuthorBatches(input, plan.target, generated);
  const prompt = generated?.prompt ?? input.instructions;
  const bind = (body: string, publication: GeneratePromptResult["publication"]) =>
    prepareIdentity({
      taskId,
      sessionId,
      parentClient: plan.parentClient,
      target: plan.target,
      readOnly,
      prompt: body,
      ...(publication && { publication }),
    });
  const prepared = bind(prompt, generated?.publication);
  const launch = launchFor(plan.target, generated?.agentType, readOnly);
  const delivery =
    plan.target.client === "antigravity" || plan.target.client === "grok"
      ? "local-cli"
      : plan.parentClient === plan.target.client
        ? "native"
        : "handoff-required";
  const hostStep =
    delivery === "handoff-required" ? "Arrange a handoff to the target client first. " : "";
  const safeguards = isolated
    ? "Verify isolation with no tools, files or inherited context. Use checkRestrictedGemini (docs/worker-handoff.md) before launch to observe hook sources through exit. A saved receipt cannot verify their absence."
    : `Verify scoped rules at launch and check actual tool access.${
        readOnly
          ? " Confirm read-only enforcement before sending. Preparation writes no workspace declaration."
          : ""
      }`;
  const authorStep = prepared.publication
    ? " Compare each batch with the original assignment. Verify the role, resolved paths, exact tool limits and parent-only publication before sending. Reconcile the complete diff and tool history on return. Stop if recovery cannot preserve this scoped assignment."
    : "";
  const required = isolated
    ? [
        "approved-synthetic-input",
        "safe-for-process-arguments",
        "empty-private-directory",
        "no-inherited-context",
        "no-tools",
        "no-files",
        "live-hook-observation",
      ]
    : [
        "workspace-instructions",
        ...(plan.target.client === "grok" ? ["included-usage-only", "verify-grok-client"] : []),
        "verify-scoped-rules-at-launch",
        "memory_search",
        "memory_get",
        "verify-hooks",
        "scope-and-review",
        ...(readOnly ? ["read-only-enforcement"] : []),
        ...(prepared.publication ? [PARENT_PUBLISHES, "verify-effective-scope"] : []),
      ];
  return {
    ...generated,
    success: true,
    status: "prepared",
    taskId,
    sessionId,
    prompt,
    suggestedModel: plan.target.model,
    execution: { started: false, workerState: "not-started" },
    handoff: {
      ...plan,
      delivery,
      launch,
      required,
      prepared,
      evidence: "unverified",
      ...(generated?.batches && {
        batchIdentities: generated.batches.map((batch) => bind(batch.prompt, batch.publication)),
      }),
      nextStep: `${hostStep}Check ownership, slot, authorization, current model and subscription on the target host. ${safeguards}${authorStep} Stop on uncertainty. ${inputInstructions(launch)}. Verify the observed launch and return.`,
    },
  };
}

/** Bind a caller-approved channel to one preparation. Never log the result or run a shell. */
export function buildAgyInput(
  result: Pick<
    ReturnType<typeof preparedWorker>,
    "taskId" | "sessionId" | "prompt" | "handoff" | "publication" | "agentType"
  >,
  channel: "public-synthetic" | "project"
): { args: string[]; stdin?: string } {
  const { prompt, taskId, sessionId, handoff } = result;
  const { prepared, target, launch, parentClient } = handoff;
  const { readOnly } = prepared;
  const isolated = target.workerContext === "synthetic";
  if (
    target.client !== "antigravity" ||
    target.provider !== "google" ||
    target.workerContext !== (channel === "public-synthetic" ? "synthetic" : "project") ||
    (channel !== "public-synthetic" && channel !== "project") ||
    (isolated && !readOnly) ||
    !isDeepStrictEqual(prepared.publication, result.publication) ||
    (prepared.publication && (isolated || readOnly || result.agentType !== undefined)) ||
    launch.tool !== "agy"
  ) {
    throw new ValidationError("The prepared worker and approved input channel must match.");
  }
  const binding = prepareIdentity({
    taskId,
    sessionId,
    parentClient,
    target,
    prompt,
    readOnly,
    ...(prepared.publication && { publication: prepared.publication }),
  });
  const expected = launchFor(target, undefined, readOnly);
  if (
    expected.tool !== "agy" ||
    !isDeepStrictEqual(prepared, binding) ||
    !isDeepStrictEqual(launch, expected)
  ) {
    throw new ValidationError(
      "The prepared prompt or launch plan changed. Reconcile before launch."
    );
  }
  if (expected.input === "argument") {
    checkArgument(prompt);
    return { args: [...expected.args, expected.promptFlag, prompt] };
  }
  return {
    args: expected.args,
    stdin: `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`,
  };
}
