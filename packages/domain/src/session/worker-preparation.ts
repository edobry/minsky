import { z } from "zod";
import { DISPATCH_MODELS } from "../ai/dispatch-models";
import { ValidationError } from "../errors";
import type { DispatchIntent, PromptType } from "./prompt-generation";

export const WORKER_CLIENTS = ["claude-code", "codex", "antigravity", "grok"] as const;
export type WorkerClient = (typeof WORKER_CLIENTS)[number];
export type CatalogClient = Exclude<WorkerClient, "claude-code">;
export interface WorkerModel {
  model: string;
  efforts: string[];
}
export type WorkerCatalog = (client: CatalogClient) => Promise<WorkerModel[]>;

export interface WorkerSelection {
  targetClient?: WorkerClient;
  model?: string;
  reasoningEffort?: string;
  workerContext?: "synthetic" | "project";
  billingRoute?: "subscription";
  type: PromptType;
  intent?: DispatchIntent;
  instructions: string;
  scope?: string;
  workerTestFiles?: string;
  workerNewFiles?: string;
  scopeNotes?: string;
  omitOperatingEnvelope?: boolean;
}

// The capability requested of the host and the scope of a review are separate.
export function workerReadOnly({
  intent,
  type,
}: Pick<WorkerSelection, "intent" | "type">): boolean {
  if (intent !== undefined) return intent === "read-only";
  return type === "review" || type === "audit";
}

export interface WorkerTarget {
  client: WorkerClient;
  provider: "anthropic" | "google" | "openai" | "xai";
  model: string;
  reasoningEffort?: string;
  workerContext: "synthetic" | "project";
  billingRoute: "subscription";
}

const codexModels = z.object({
  models: z.array(
    z.object({
      slug: z.string(),
      visibility: z.string(),
      supported_reasoning_levels: z.array(z.object({ effort: z.string() })).optional(),
    })
  ),
});

const MODEL_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const MODEL_COMMAND = {
  codex: "codex debug models",
  antigravity: "agy models",
  grok: "grok models",
};

// The subscription catalog also advertises paid third-party models and automatic routing.
// Keep only the documented Grok IDs and the effort levels each model actually supports.
const GROK_EFFORTS = new Map([
  ["grok-4.7", ["low", "medium", "high", "xhigh"]],
  ["grok-4.6", ["low", "medium", "high", "xhigh"]],
  ["grok-4.5", ["low", "medium", "high"]],
]);

export function isGrokModel(model: string, effort?: string): boolean {
  const efforts = GROK_EFFORTS.get(model);
  return !!efforts && (effort === undefined || efforts.includes(effort));
}

export function catalogError(client: CatalogClient): ValidationError {
  return new ValidationError(
    `Cannot verify the ${client} model catalog. Check \`${MODEL_COMMAND[client]}\` on the worker host and retry preparation.`
  );
}

/** Keep only visible names and effort levels. The Codex catalog also contains model instructions. */
export function parseWorkerModels(client: CatalogClient, output: string): WorkerModel[] {
  let rows: WorkerModel[];
  if (client === "codex") {
    try {
      const catalog = codexModels.parse(JSON.parse(output));
      rows = catalog.models
        .filter((row) => row.visibility === "list" && MODEL_NAME.test(row.slug))
        .map((row) => ({
          model: row.slug,
          efforts: row.supported_reasoning_levels?.map((r) => r.effort) ?? [],
        }));
    } catch {
      throw catalogError(client);
    }
  } else if (client === "grok") {
    rows = [];
    for (const line of output.split(/\r?\n/)) {
      const model = /^\s*[*-]\s+([\w.-]+)(?:\s+\(default\))?\s*$/.exec(line)?.[1];
      const efforts = model && GROK_EFFORTS.get(model);
      if (model && efforts) rows.push({ model, efforts: [...efforts] });
    }
  } else {
    rows = [];
    for (const line of output.split(/\r?\n/)) {
      const [name, label] = line.split("\t");
      if (name && label?.trim() && MODEL_NAME.test(name)) rows.push({ model: name, efforts: [] });
    }
  }
  if (!rows.length) throw catalogError(client);
  return rows;
}

export function selectWorker(input: WorkerSelection, rows: readonly WorkerModel[]): WorkerTarget {
  const { targetClient: client, model, reasoningEffort, instructions } = input;
  const workerContext = input.workerContext ?? "project";
  if (!client || !WORKER_CLIENTS.includes(client)) {
    throw new ValidationError("Specify targetClient and a model from that client's worker list.");
  }
  if (!model || !MODEL_NAME.test(model)) {
    throw new ValidationError("Select an exact model from the target client's current list.");
  }
  if (input.billingRoute !== undefined && input.billingRoute !== "subscription") {
    throw new ValidationError(
      "Only the subscription route is supported. Check the account and capacity before launch."
    );
  }
  if (!instructions.trim()) throw new ValidationError("Supply the approved worker assignment.");
  if (workerContext === "synthetic") {
    if (
      client !== "antigravity" ||
      input.intent !== "read-only" ||
      (input.type !== "review" && input.type !== "audit") ||
      input.scope !== undefined ||
      input.scopeNotes !== undefined
    ) {
      throw new ValidationError(
        "Synthetic delivery needs a read-only Antigravity review or audit. Pass only the approved assignment without scope or notes."
      );
    }
  } else if (workerContext !== "project") {
    throw new ValidationError("Choose project or synthetic for workerContext.");
  }
  if (input.omitOperatingEnvelope) {
    throw new ValidationError(
      "Leave omitOperatingEnvelope unset. Project instructions are required and synthetic packets already exclude them."
    );
  }
  const base = { workerContext, billingRoute: "subscription" } as const;
  if (client !== "codex" && client !== "grok" && reasoningEffort !== undefined) {
    throw new ValidationError(
      "A separate reasoningEffort is only supported for Codex or Grok Build. Choose a listed model."
    );
  }
  if (client === "claude-code") {
    const entry = DISPATCH_MODELS.find((row) => row.id === model || row.modelId === model);
    if (!entry)
      throw new ValidationError(
        `Unknown Claude model. Choose a registered id (${DISPATCH_MODELS.map((r) => r.id).join(", ")}) or its full model name.`
      );
    return { ...base, client, provider: "anthropic", model: entry.modelId };
  }
  const matches = rows.filter((row) => row.model === model);
  const [choice] = matches;
  if (!choice || matches.length !== 1)
    throw new ValidationError(
      `No unique model on this route. Check \`${MODEL_COMMAND[client]}\` and the parent's worker picker.`
    );
  if (client === "codex" || client === "grok") {
    if (client === "grok" && !isGrokModel(model)) {
      throw new ValidationError("Choose an exact included Grok Build model.");
    }
    if (
      reasoningEffort !== undefined &&
      (!choice.efforts.includes(reasoningEffort) ||
        (client === "grok" && !isGrokModel(model, reasoningEffort)))
    ) {
      throw new ValidationError(
        `Unsupported reasoning effort. Choose an effort listed for this exact ${client === "grok" ? "Grok Build" : "Codex"} worker model.`
      );
    }
    return {
      ...base,
      client,
      model,
      provider: client === "grok" ? "xai" : "openai",
      ...(reasoningEffort && { reasoningEffort }),
    };
  }
  if (!model.startsWith("gemini-") || model.includes("orchestrator")) {
    throw new ValidationError(
      "Use a listed Gemini worker model. Other providers and orchestrators need a separately verified route."
    );
  }
  return { ...base, client, model, provider: "google" };
}
