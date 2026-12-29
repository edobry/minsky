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
} from "./types";

const grantSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("send"), turnId: label, original: originalSchema }),
  z.strictObject({ action: z.literal("read"), binding: bindingSchema }),
  z.strictObject({ action: z.literal("reconcile"), turnId: label, binding: bindingSchema }),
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
  requestId: string;
};
export type Permit = { binding: Binding; original?: Original };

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
  current(requestId: string): unknown;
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
  const result = policySchema.safeParse(host.current(call.requestId));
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
  if (!grant || (grant.action !== "read" && grant.turnId !== call.turnId)) return undefined;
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
