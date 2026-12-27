import { z } from "zod";
import { resolveHandoffCaller } from "@minsky/domain/capacity/claude-handoff";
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
import { localWorkerModels, reportedWorkerModels } from "./worker-catalog";

export const DEFAULT_MODEL_NOTICE =
  "This legacy suggestion is for Claude Code only. Set targetClient and model to prepare a specific worker. No launch has been confirmed.";

export const workerParameters = {
  json: {
    schema: z.boolean().default(false),
    required: false,
    description: "Output the full handoff as JSON. Forward only the prompt field.",
  },
  targetClient: {
    schema: z.enum(WORKER_CLIENTS).optional(),
    required: false,
    description:
      "Prepare a worker for claude-code, codex or antigravity. Pin model. Preparation never launches a worker. Check the returned handoff before launch.",
  },
  reasoningEffort: {
    schema: z.string().optional(),
    required: false,
    description:
      "Exact Codex effort from the worker picker. Antigravity effort is part of its model name.",
  },
  workerContext: {
    schema: z.enum(["project", "synthetic"]).optional(),
    required: false,
    description:
      "Use project for a workspace worker. For an isolated read-only Gemini review choose synthetic and supply only approved synthetic instructions. Send only prompt.",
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
    input.targetClient !== undefined ||
    input.reasoningEffort !== undefined ||
    input.workerContext !== undefined ||
    input.workerCatalog !== undefined ||
    input.billingRoute !== undefined
  );
}

export async function planWorker(
  input: WorkerRequest,
  callerInterface?: string
): Promise<WorkerPlan> {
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

export function targetPrompt(plan: WorkerPlan): Partial<GeneratePromptParams> {
  return {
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
    input: "stdin",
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
      "--print",
    ],
  };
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
  const prompt = generated?.prompt ?? input.instructions;
  const bind = (body: string) =>
    prepareIdentity({
      taskId,
      sessionId,
      parentClient: plan.parentClient,
      target: plan.target,
      readOnly,
      prompt: body,
    });
  const prepared = bind(prompt);
  const launch = launchFor(plan.target, generated?.agentType, readOnly);
  const delivery =
    plan.target.client === "antigravity"
      ? "local-cli"
      : plan.parentClient === plan.target.client
        ? "native"
        : "handoff-required";
  const hostStep =
    delivery === "handoff-required" ? "Arrange a handoff to the target client first. " : "";
  const safeguards = isolated
    ? "Verify isolation with no tools, files or inherited context."
    : `Verify scoped rules at launch and check actual tool access.${
        readOnly
          ? " Confirm read-only enforcement before sending. Preparation writes no workspace declaration."
          : ""
      }`;
  const required = isolated
    ? [
        "approved-synthetic-input",
        "empty-private-directory",
        "no-inherited-context",
        "no-tools",
        "no-files",
      ]
    : [
        "workspace-instructions",
        "verify-scoped-rules-at-launch",
        "memory_search",
        "memory_get",
        "verify-hooks",
        "scope-and-review",
        ...(readOnly ? ["read-only-enforcement"] : []),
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
        batchIdentities: generated.batches.map((batch) => bind(batch.prompt)),
      }),
      nextStep: `${hostStep}Check ownership, slot, authorization, current model and subscription on the target host. ${safeguards} Stop on uncertainty. Send only prompt, then verify the observed launch and return.`,
    },
  };
}
