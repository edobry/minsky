import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { authorize, withinLimit, type Authority, type Call, type Permit } from "./authority";
import { currentOutputLimits, type OutputLimits } from "./output-limits";
import { confirmItem, deliveryInput, identifyReceipt, READ_TOOL } from "./receipts";
import {
  COUNTER,
  identifier,
  label,
  type Archive,
  type Binding,
  type EvidenceGuard,
  type RecordState,
} from "./types";

export const SEND_TOOL = "minsky_deliver_message";
export const RECONCILE_TOOL = "minsky_check_insertion";
const PENDING = { state: "pending" } as const;
const INSERTED = { state: "inserted" } as const;
const UNAVAILABLE = { state: "unavailable" } as const;
type Outcome =
  | typeof PENDING
  | typeof INSERTED
  | typeof UNAVAILABLE
  | { state: "original"; text: string };

function readOutput(binding: Binding, body: string): string {
  return JSON.stringify({ state: "original", binding, body });
}

const actions = {
  [SEND_TOOL]: "send",
  [RECONCILE_TOOL]: "reconcile",
  [READ_TOOL]: "read",
} as const;
const callback = z.object({
  id: z.union([label, z.int()]),
  method: z.literal("item/tool/call"),
  params: z.strictObject({
    supportedResultFormat: z.literal("structuredContent").optional(),
    namespace: z.null(),
    tool: z.enum([SEND_TOOL, RECONCILE_TOOL, READ_TOOL]),
    threadId: identifier,
    turnId: label,
    callId: label,
    arguments: z.strictObject({ requestId: identifier }),
  }),
});
const accepted = z.object({ turn: z.object({ id: label }) });

/** Register only when launching these two new threads on private App Server connections. */
export function deliveryTools(side: "sender" | "recipient") {
  const tools: ReadonlyArray<readonly [keyof typeof actions, string]> =
    side === "sender"
      ? ([
          [SEND_TOOL, "Deliver a separately approved message once."],
          [RECONCILE_TOOL, "Check recorded insertion. This grants no authority to act."],
        ] as const)
      : ([[READ_TOOL, "Read the exact original of one authorized message."]] as const);
  return tools.map(([name, description]) => ({
    type: "function" as const,
    name,
    description,
    inputSchema: {
      type: "object",
      properties: { requestId: { type: "string" } },
      required: ["requestId"],
      additionalProperties: false,
    },
  }));
}

export interface Reply {
  success: boolean;
  contentItems: [{ type: "inputText"; text: string }];
}
export type OnCall = (packet: unknown, reply: (result: Reply) => void) => Promise<void>;

/**
 * A private host-owned port, never a peer-supplied request forwarder. active() comes from
 * turn lifecycle events. The port correlates RPC ids and flushes call/reply synchronously
 * before awaiting I/O. Route only these tools to onRequest and unregister on disconnect.
 */
export interface AppServer {
  readonly threadId: string;
  active(): string | undefined;
  onRequest(handler: OnCall): () => void;
  call(
    method: "turn/start" | "thread/read" | "thread/items/read",
    params: Record<string, unknown>
  ): Promise<unknown>;
}

interface Host {
  authority: Authority;
  archive: Archive;
  sender: AppServer;
  recipient: AppServer;
  nowMs(): number;
  /** Synchronous, independent evidence for this receiver. Withdraw on any policy change. */
  outputLimits(): unknown;
}

interface Admission {
  permit: Permit;
  limits: OutputLimits | undefined;
  guard: EvidenceGuard;
}

async function deliver(host: Host, { permit, guard, limits }: Admission): Promise<Outcome> {
  const { fresh } = guard;
  const { original, binding } = permit;
  if (!original || !limits) return UNAVAILABLE;
  // Check the projection before making a durable reservation. Only the insert winner sends.
  const input = deliveryInput(original);
  if (!withinLimit(input.toolOutput.output, limits.deliveryBytes)) return UNAVAILABLE;
  // A reference is useful only if the independently entitled original also fits.
  if (
    original.presentation.kind === COUNTER &&
    !withinLimit(readOutput(binding, original.body), limits.readBytes)
  )
    return UNAVAILABLE;
  if (!fresh()) return UNAVAILABLE;
  const won = await host.archive.reserve(original);
  if (!fresh()) return UNAVAILABLE;
  const stored = await host.archive.read(binding);
  if (!stored || !isDeepStrictEqual(stored.original, original)) return UNAVAILABLE;
  if (stored.evidence.state === "inserted") return INSERTED;
  if (!won || stored.evidence.state !== "reserved") return PENDING;
  if (!fresh()) return UNAVAILABLE;
  try {
    const result = accepted.safeParse(await host.recipient.call("turn/start", input));
    if (result.success && fresh()) {
      await host.archive.advance(stored, { state: "accepted", turnId: result.data.turn.id }, guard);
    }
  } catch {
    // intentional-swallow: ambiguous admission stays reserved. Only reconciliation may advance it.
  }
  return PENDING;
}

async function reconcile(host: Host, stored: RecordState, guard: EvidenceGuard): Promise<Outcome> {
  const { fresh } = guard;
  if (stored.evidence.state === "inserted") return INSERTED;
  const { original, evidence } = stored;
  const threadId = original.binding.recipient.holder;
  const expected = evidence.state === "accepted" ? evidence.turnId : undefined;
  const history = await host.recipient.call("thread/read", { threadId, includeTurns: true });
  const receipt = identifyReceipt(original, history, expected);
  if (!receipt || !fresh()) return PENDING;
  const row = await host.recipient.call("thread/items/read", {
    threadId,
    turnId: receipt.turnId,
    itemIds: [receipt.itemId],
  });
  if (!confirmItem(original, receipt, row) || !fresh()) return PENDING;
  const changed = await host.archive.advance(stored, { state: "inserted", receipt }, guard);
  return changed ? INSERTED : PENDING;
}

async function perform(host: Host, call: Call, admission: Admission): Promise<Outcome> {
  if (call.action === "send") return deliver(host, admission);
  const { binding } = admission.permit;
  const stored = await host.archive.read(binding);
  if (!stored || !isDeepStrictEqual(stored.original.binding, binding) || !admission.guard.fresh()) {
    return UNAVAILABLE;
  }
  if (call.action === "reconcile") return reconcile(host, stored, admission.guard);
  const { body } = stored.original;
  if (!withinLimit(body, host.authority.maxOriginalBytes)) return UNAVAILABLE;
  // A separately authorized read is independent of insertion and display history.
  const text = readOutput(binding, body);
  if (!admission.limits || !withinLimit(text, admission.limits.readBytes)) return UNAVAILABLE;
  return { state: "original", text };
}

/** The only caller ingress is the callback on the enrolled port. There is no MCP send endpoint. */
export function installDelivery(host: Host): () => void {
  const { authority, sender, recipient } = host;
  if (
    sender === recipient ||
    sender.threadId === recipient.threadId ||
    sender.threadId !== authority.sender ||
    recipient.threadId !== authority.recipient
  ) {
    throw new Error("Invalid delivery enrollment");
  }
  let open = true;
  // Share the high-water mark across both ends and across replacement grants.
  // A backward wall-clock step must never revive an expired disclosure.
  let observedAt = 0;

  function listen(port: AppServer, threadId: string) {
    let active: string | undefined;
    const calls = new Set<string>();

    function admit(packet: unknown) {
      const parsed = callback.safeParse(packet);
      if (!parsed.success) return undefined;
      const { params } = parsed.data;
      const { turnId, callId, tool } = params;
      const connected = () =>
        open &&
        threadId === port.threadId &&
        turnId === port.active() &&
        sender.threadId === authority.sender &&
        recipient.threadId === authority.recipient;
      if (params.threadId !== threadId || !connected()) return undefined;
      if (active !== turnId) {
        calls.clear();
        active = turnId;
      }
      if (calls.has(callId)) return undefined;
      calls.add(callId);
      const call = {
        action: actions[tool],
        threadId,
        turnId,
        callId,
        requestId: params.arguments.requestId,
      };
      // A synchronous host refresh can replace a policy with identical data.
      // Keep its epoch across both admission and the last disclosure check.
      const epoch = authority.policies.guard(() => open);
      const current = () => {
        const evidence =
          call.action === "reconcile" ? undefined : structuredClone(host.outputLimits());
        if (!connected()) return undefined;
        const now = host.nowMs();
        if (!Number.isSafeInteger(now) || now <= 0 || now < observedAt) return undefined;
        observedAt = now;
        const permit = authorize(authority, call, now);
        if (!permit || !epoch.fresh()) return undefined;
        // Reconciliation discloses no message and must survive a withdrawn output allowance.
        if (call.action === "reconcile") return { permit, limits: undefined };
        const limits = currentOutputLimits(evidence, permit.binding, authority.generation, now);
        return limits && { permit, limits };
      };
      const access = current();
      if (!access) return undefined;
      const guard = authority.policies.guard(
        () => connected() && isDeepStrictEqual(access, current())
      );
      return { call, ...access, guard };
    }

    return port.onRequest(async (packet, reply) => {
      let result: Outcome = UNAVAILABLE;
      try {
        const admission = admit(packet);
        if (admission) {
          const outcome = await perform(host, admission.call, admission);
          // There must be no await between this last check and writing the private response.
          if (admission.guard.fresh()) result = outcome;
        }
      } catch {
        // intentional-swallow: authority and storage errors must not disclose private inputs.
        result = UNAVAILABLE;
      }
      const text = result.state === "original" ? result.text : JSON.stringify(result);
      reply({
        success: result.state !== UNAVAILABLE.state,
        contentItems: [{ type: "inputText", text }],
      });
    });
  }

  const offSender = listen(sender, authority.sender);
  try {
    const offRecipient = listen(recipient, authority.recipient);
    return () => {
      if (!open) return;
      open = false;
      try {
        offSender();
      } finally {
        offRecipient();
      }
    };
  } catch (error) {
    open = false;
    offSender();
    throw error;
  }
}
