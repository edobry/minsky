import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { bindingSchema, identifier, label, type Binding } from "./types";

const limits = z.strictObject({
  projectId: identifier,
  generation: identifier,
  recipient: bindingSchema.shape.recipient,
  revision: label,
  expiresAtMs: z.int().positive(),
  deliveryBytes: z.int().positive(),
  readBytes: z.int().positive(),
});

export type OutputLimits = z.infer<typeof limits>;

// The binding already contains validated UTC timestamps. Date.parse drops
// sub-millisecond precision, which could admit the first callback too early.
function started(since: string, nowMs: number): boolean {
  const start = Date.parse(since);
  return start < nowMs || (start === nowMs && !/\.\d{3}0*[1-9]/u.test(since));
}

/** Snapshot evidence from the protected receiver. Neither message content nor a receipt sets it. */
export function currentOutputLimits(
  evidence: unknown,
  binding: Binding,
  generation: string,
  nowMs: number
): OutputLimits | undefined {
  const result = limits.safeParse(evidence);
  if (!result.success || !Number.isSafeInteger(nowMs)) return undefined;
  const proof = result.data;
  if (
    proof.projectId !== binding.projectId ||
    proof.generation !== generation ||
    proof.revision !== binding.revision ||
    proof.expiresAtMs <= nowMs ||
    !started(binding.sender.since, nowMs) ||
    !started(binding.recipient.since, nowMs) ||
    !isDeepStrictEqual(proof.recipient, binding.recipient)
  )
    return undefined;
  return proof;
}
