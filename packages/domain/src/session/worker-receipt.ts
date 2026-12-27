import { z } from "zod";
import { WORKER_CLIENTS, type WorkerTarget } from "./worker-preparation";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().trim().min(1);
const target = z
  .object({
    client: z.enum(WORKER_CLIENTS),
    provider: z.enum(["anthropic", "openai", "google"]),
    model: id,
    reasoningEffort: id.optional(),
    billingRoute: z.literal("subscription"),
    workerContext: z.enum(["project", "synthetic"]),
  })
  .strict();

const identity = z
  .object({
    taskId: id,
    sessionId: id,
    parentClient: id,
    target,
    readOnly: z.boolean(),
    promptDigest: digest,
  })
  .strict();

export function textDigest(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

// Parent-held checksums detect mixed inputs. They are not proof of authorship or permission.
function preparationId(row: z.infer<typeof identity>): string {
  return textDigest(JSON.stringify(identity.parse(row)));
}

export function prepareIdentity(input: {
  taskId: string;
  sessionId: string;
  parentClient: string;
  target: WorkerTarget;
  prompt: string;
  readOnly: boolean;
}) {
  const { prompt, ...rest } = input;
  const row = identity.parse({ ...rest, promptDigest: textDigest(prompt) });
  return { ...row, preparationId: preparationId(row) };
}

const attempt = { preparationId: digest, attemptId: id };
const actor = { ...attempt, launchId: id };
const event = z.discriminatedUnion("state", [
  z.object({ ...attempt, state: z.literal("busy") }).strict(),
  z.object({ ...attempt, state: z.literal("refused") }).strict(),
  z
    .object({
      ...actor,
      state: z.literal("started"),
      client: z.enum(WORKER_CLIENTS),
      provider: id,
      model: id,
      reasoningEffort: id.optional(),
      billingRoute: z.literal("subscription"),
      creditsDisabled: z.literal(true),
      promptDigest: digest,
    })
    .strict(),
  z
    .object({
      ...actor,
      state: z.literal("completed"),
      answerDigest: digest,
      normalExit: z.literal(true),
      tools: z.array(id),
      files: z.number().int().nonnegative(),
      isolated: z.boolean(),
      inheritedContext: z.boolean(),
      hook: z.enum(["observed", "absent", "unknown"]),
      streamVerified: z.literal(true),
      instructionsRead: z.boolean().optional(),
      memorySearch: z.boolean().optional(),
      memoryGet: z.boolean().optional(),
      readOnlyEnforced: z.boolean().optional(),
    })
    .strict(),
  z.object({ ...actor, state: z.literal("accepted"), answerDigest: digest }).strict(),
]);

const packet = z
  .object({
    prepared: identity.extend({ preparationId: digest }),
    attemptId: id,
    events: z.array(event).max(3),
  })
  .strict();

function rejected(reason: string) {
  return { state: "rejected", mayRetry: false, reason } as const;
}

/**
 * Compare the parent's independently observed evidence for ONE attempt, in order.
 * A failed check is a reconciliation request, never an instruction to relaunch.
 * No completion here writes to a live invocation or grants a worker a slot.
 */
export function checkWorkerReceipt(input: unknown) {
  const parsed = packet.safeParse(input);
  if (!parsed.success) return rejected("Missing, malformed or conflicting evidence.");
  const { prepared, attemptId, events } = parsed.data;
  const { preparationId: expected, ...binding } = prepared;
  if (
    preparationId(binding) !== expected ||
    events.some((e) => e.preparationId !== expected || e.attemptId !== attemptId)
  ) {
    return rejected("The preparation or attempt changed.");
  }
  const [start, finish, accept] = events;
  if (!start) return { state: "prepared", mayRetry: false } as const;
  if (start.state === "busy" || start.state === "refused") {
    return events.length === 1
      ? { state: start.state, mayRetry: true }
      : rejected("A refused attempt also has a launch. Check the worker host.");
  }
  if (start.state !== "started") return rejected("No matching start.");
  const route = prepared.target;
  if (
    start.model !== route.model ||
    start.client !== route.client ||
    start.provider !== route.provider ||
    (route.reasoningEffort !== undefined && start.reasoningEffort !== route.reasoningEffort) ||
    start.promptDigest !== prepared.promptDigest
  ) {
    return rejected("The host used a different route or assignment.");
  }
  if (!finish) return { state: "started", mayRetry: false } as const;
  if (
    finish.state !== "completed" ||
    finish.launchId !== start.launchId ||
    finish.answerDigest === textDigest("") ||
    finish.hook === "unknown"
  ) {
    return rejected("Expected a complete reply and hook observation on this launch.");
  }
  if (route.workerContext === "synthetic") {
    if (
      !prepared.readOnly ||
      !finish.isolated ||
      finish.inheritedContext ||
      finish.tools.length ||
      finish.files ||
      finish.hook !== "absent"
    ) {
      return rejected("The restricted worker was not isolated.");
    }
  } else {
    if (route.client === "codex" && finish.inheritedContext) {
      return rejected("The Codex worker inherited context despite the fresh launch requirement.");
    }
    if (
      !finish.instructionsRead ||
      !finish.memorySearch ||
      !finish.memoryGet ||
      !finish.tools.includes("memory_search") ||
      !finish.tools.includes("memory_get")
    ) {
      return rejected("Verify the worker's instructions and both memory operations.");
    }
    if (prepared.readOnly && (!finish.readOnlyEnforced || finish.files)) {
      return rejected("Read-only enforcement or the absence of writes is unverified.");
    }
  }
  if (!accept) return { state: "completed", mayRetry: false, hook: finish.hook } as const;
  if (
    accept.state !== "accepted" ||
    accept.launchId !== finish.launchId ||
    accept.answerDigest !== finish.answerDigest
  ) {
    return rejected("The parent did not accept this worker's exact reply.");
  }
  return { state: "accepted", mayRetry: false, hook: finish.hook } as const;
}
