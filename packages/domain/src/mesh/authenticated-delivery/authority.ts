import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { goalOwner, readRegister } from "../../watch/supervisor-register";
import {
  bindingSchema,
  tenure,
  identifier,
  label,
  originalSchema,
  COUNTER,
  type Original,
  type Binding,
  type EvidenceGuard,
} from "./types";

const callback = z.strictObject({ turnId: label, callId: label });
const grantSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("send"), callback, original: originalSchema }),
  // The host may promise a lookup before the recipient has a turn. Null cannot release text.
  z.strictObject({
    action: z.literal("read"),
    callback: callback.nullable(),
    binding: bindingSchema,
  }),
  z.strictObject({ action: z.literal("reconcile"), callback, binding: bindingSchema }),
]);
const policySchema = z.strictObject({
  projectId: identifier,
  generation: identifier,
  revision: label,
  register: z.string(),
  // The protected owner transition increments these per-area counters, even if the
  // clock repeats. Neither a conversation id nor a holder timestamp is a revision.
  tenures: z.record(label, tenure),
  grants: z.array(grantSchema).max(grantSchema.options.length),
});

export type Policy = z.infer<typeof policySchema>;
export type Call = {
  action: Policy["grants"][number]["action"];
  threadId: string;
  turnId: string;
  callId: string;
  requestId: string;
};
export type Permit = { binding: Binding; original?: Original };

/**
 * One exclusive controller owns the entire grant set for this pair. Invalidate old callbacks
 * immediately. Publish a successor only after every admitted transaction has settled, including
 * the interval between its last authorization check and the database confirming the commit.
 * The controller must also fence the former process before beginning another generation.
 */
export class DeliveryPolicies {
  #views: ReadonlyMap<string, unknown> | undefined;
  #epoch = Symbol();
  readonly #commits = new Set<Promise<void>>();

  constructor(snapshots: ReadonlyMap<string, unknown>) {
    this.#views = structuredClone(snapshots);
  }

  current(requestId: string): unknown {
    return structuredClone(this.#views?.get(requestId));
  }

  async replace(snapshots: ReadonlyMap<string, unknown>): Promise<boolean> {
    const epoch = Symbol();
    this.#epoch = epoch;
    this.#views = undefined;
    const next = structuredClone(snapshots);
    if (this.#commits.size) await Promise.all(this.#commits);
    if (epoch !== this.#epoch) return false;
    this.#views = next;
    return true;
  }

  guard(authorized: () => boolean): EvidenceGuard {
    const epoch = this.#epoch;
    const enabled = this.#views !== undefined;
    const fresh = () => enabled && epoch === this.#epoch && authorized();
    let used = false;
    return {
      fresh,
      commit: async (write) => {
        if (used || !fresh()) return false;
        used = true;
        const settled = Promise.withResolvers<void>();
        this.#commits.add(settled.promise);
        try {
          return await write(fresh);
        } finally {
          this.#commits.delete(settled.promise);
          settled.resolve();
        }
      },
    };
  }
}

/**
 * Only the protected writer supplies this synchronous view for one request. Invalidation
 * must happen before another holder can act. A lost lease yields no view. The generation
 * is unique for the lifetime of this host, never read from peer arguments or the register.
 */
export interface Authority {
  readonly projectId: string;
  readonly generation: string;
  readonly sender: string;
  readonly recipient: string;
  readonly maxOriginalBytes: number;
  readonly policies: DeliveryPolicies;
}

function held(policy: Policy, binding: Binding, nowMs: number) {
  try {
    const owners = readRegister(policy.register);
    return [binding.sender, binding.recipient].every(
      ({ chat, holder, since, tenure: expected }) => {
        const current = goalOwner(owners, chat, nowMs);
        return (
          current?.app === "codex" &&
          current.holder === holder &&
          // The register checks exact strings. A differently cased UUID can still be
          // the same endpoint. Reject ambiguity without accepting a noncanonical caller.
          !Object.entries(owners).some(
            ([area, other]) =>
              area !== current.area &&
              (other.holder?.toLowerCase() === holder || other.next?.id.toLowerCase() === holder)
          ) &&
          current.since === since &&
          Object.hasOwn(policy.tenures, current.area) &&
          policy.tenures[current.area] === expected
        );
      }
    );
  } catch {
    // intentional-swallow: a malformed, ambiguous or transitioning register grants nothing.
    return false;
  }
}

export function withinLimit(body: string, limit: number) {
  return Number.isSafeInteger(limit) && limit > 0 && Buffer.byteLength(body, "utf8") <= limit;
}

/** Called again just before each protected effect, including the synchronous read reply. */
export function authorize(host: Authority, call: Call, nowMs: number): Permit | undefined {
  const result = policySchema.safeParse(host.policies.current(call.requestId));
  if (!result.success || !Number.isSafeInteger(nowMs)) return undefined;
  const { projectId, generation, revision, grants } = result.data;
  if (
    projectId !== host.projectId ||
    generation !== host.generation ||
    host.sender === host.recipient ||
    new Set(grants.map((grant) => grant.action)).size !== grants.length
  )
    return undefined;
  const grant = grants.find((candidate) => candidate.action === call.action);
  if (
    !grant?.callback ||
    grant.callback.turnId !== call.turnId ||
    grant.callback.callId !== call.callId
  )
    return undefined;
  const binding = grant.action === "send" ? grant.original.binding : grant.binding;
  if (
    binding.projectId !== projectId ||
    binding.requestId !== call.requestId ||
    binding.sender.holder !== host.sender ||
    binding.recipient.holder !== host.recipient ||
    binding.revision !== revision ||
    binding.expiresAtMs <= nowMs ||
    call.threadId !== (call.action === "read" ? host.recipient : host.sender) ||
    !held(result.data, binding, nowMs)
  )
    return undefined;
  if (grant.action !== "send") return { binding };
  const { original } = grant;
  if (!withinLimit(original.body, host.maxOriginalBytes)) return undefined;
  if (
    original.presentation.kind === COUNTER &&
    !grants.some((other) => other.action === "read" && isDeepStrictEqual(other.binding, binding))
  )
    return undefined;
  return { binding, original };
}
