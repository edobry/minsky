import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { DISPATCH_MODELS } from "@minsky/domain/ai/dispatch-models";
import { PROJECT_WORKER_REQUIREMENTS } from "@minsky/domain/session/worker-preparation";
import { prepareIdentity, textDigest } from "@minsky/domain/session/worker-receipt";

const role = z.enum(["implementer", "reviewer", "auditor", "cleaner", "refactorer"]);
const text = z
  .string()
  .refine((value) => value.trim() !== "" && value.isWellFormed() && !value.includes("\0"));
const target = z
  .object({
    client: z.literal("claude-code"),
    provider: z.literal("anthropic"),
    billingRoute: z.literal("subscription"),
    workerContext: z.literal("project"),
    model: text,
  })
  .strict();
const generated = z.object({
  prompt: text,
  harness: z.literal("claude-code"),
  suggestedModel: text,
  agentType: role,
  publication: z.never().optional(),
  skillsNotEmbedded: z.never().optional(),
});
const packet = generated.extend({
  success: z.literal(true),
  status: z.literal("prepared"),
  taskId: z.string().regex(/^mt#[1-9]\d*$/),
  sessionId: z.string().uuid(),
  execution: z
    .object({ started: z.literal(false), workerState: z.literal("not-started") })
    .strict(),
  handoff: z.object({
    evidence: z.literal("unverified"),
    catalogSource: z.literal("registry"),
    delivery: z.literal("handoff-required"),
    launch: z
      .object({
        tool: z.literal("Agent"),
        subagent_type: role,
        model: text,
        input: z.literal("prompt"),
      })
      .strict(),
    required: z.array(text),
    target,
    prepared: z.unknown(),
    parentClient: z.enum(["codex", "unknown"]),
    batchIdentities: z.array(z.unknown()).optional(),
  }),
  batches: z
    .array(
      generated.extend({
        batchIndex: z.number(),
        totalBatches: z.number(),
        batches: z.never().optional(),
      })
    )
    .min(1)
    .optional(),
});

export interface ClaudeAssignment {
  readonly state: "prepared";
  readonly taskId: string;
  readonly sessionId: string;
  readonly parentClient: "codex" | "unknown";
  readonly preparationId: string;
  readonly assignmentDigest: string;
  readonly promptDigest: string;
  readonly batch: number;
  readonly role: z.infer<typeof role>;
  readonly model: string;
  readonly alias: string;
}

/** Both commands return the first batch twice. Compare every sibling, then select once. */
export function readAssignment(value: unknown, batch: number) {
  const parsed = packet.safeParse(value);
  if (!parsed.success || !Number.isSafeInteger(batch) || batch < 1) return;
  const { taskId, sessionId, batches, handoff, prompt, agentType, suggestedModel } = parsed.data;
  const { parentClient, target: route, batchIdentities, launch } = handoff;
  const { model } = route;
  const registered = DISPATCH_MODELS.filter((row) => row.modelId === model);
  const [match] = registered;
  if (
    !match ||
    registered.length !== 1 ||
    launch.subagent_type !== agentType ||
    launch.model !== model ||
    suggestedModel !== model ||
    !isDeepStrictEqual(handoff.required, PROJECT_WORKER_REQUIREMENTS) ||
    (batches
      ? batches[0]?.prompt !== prompt || batchIdentities?.length !== batches.length
      : batchIdentities !== undefined)
  )
    return;
  const bind = (body: string) =>
    prepareIdentity({
      taskId,
      sessionId,
      parentClient,
      target: route,
      prompt: body,
      readOnly: false,
    });
  const all = batches ?? [{ agentType, prompt, totalBatches: 1, batchIndex: 1, suggestedModel }];
  const selected = all[batch - 1];
  if (!selected) return;
  const identities = all.map((item) => bind(item.prompt));
  if (
    !isDeepStrictEqual(handoff.prepared, identities[0]) ||
    (batches && !isDeepStrictEqual(batchIdentities, identities)) ||
    all.some(
      (item, index) =>
        item.agentType !== agentType ||
        item.batchIndex !== index + 1 ||
        item.totalBatches !== all.length ||
        item.suggestedModel !== model
    ) ||
    new Set(identities.map((row) => row.preparationId)).size !== all.length
  )
    return;
  const prepared = identities[batch - 1];
  if (!prepared) return;
  const assignment: ClaudeAssignment = Object.freeze({
    state: "prepared",
    taskId,
    sessionId,
    parentClient,
    batch,
    role: agentType,
    model,
    alias: match.id,
    preparationId: prepared.preparationId,
    promptDigest: prepared.promptDigest,
    assignmentDigest: textDigest(JSON.stringify(identities.map((row) => row.preparationId))),
  });
  return { assignment, prepared, prompt: selected.prompt };
}
