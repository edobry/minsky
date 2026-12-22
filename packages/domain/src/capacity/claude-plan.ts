/**
 * Claude plan evidence (mt#5630). Pure: no I/O, no clock.
 *
 * The refresh helper already asks the client for `auth status` on every check. That
 * answer may name a plan tier; the helper keeps it in a private note bound to the
 * verified account and to the one usage reading that check produced, and the sampler
 * copies it onto that reading only. The client may cache the tier after an upgrade, so
 * it is what the client reported at that time, not proof of when an entitlement changed.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { PLAN_TYPES_BY_PROVIDER, type PlanType } from "./plan-evidence";

/** The private note in the conductor state directory. */
export const CLAUDE_PLAN_FILE = "claude-plan.json";

/**
 * Only tiers with a source are mapped. `max_20x`: Anthropic renamed Max 20x to Ultra on
 * 2026-10-30 and moved existing subscribers (https://claude.com/changelog/ultra-plan).
 * The changelog does not say how the client labels the plan, so this rests on the rename.
 */
export function parseClaudePlanTier(value: unknown): PlanType | null {
  return value === "max_20x" ? "ultra" : null;
}

const noteSchema = z.strictObject({
  binding: z.string().regex(/^[0-9a-f]{64}$/),
  observedAt: z.int().nonnegative(),
  planType: z.enum(PLAN_TYPES_BY_PROVIDER.anthropic),
});

// A one-way digest: the note names no account.
const bindingOf = (account: string) =>
  createHash("sha256")
    .update("minsky.capacity.claude-plan.v1\0")
    .update(account.toLowerCase())
    .digest("hex");

export function claudePlanNote(account: string, observedAt: number, planType: PlanType): string {
  return JSON.stringify(noteSchema.parse({ binding: bindingOf(account), observedAt, planType }));
}

/** The noted plan of exactly this account's reading, or null. Never throws. */
export function claudePlanFor(
  raw: string | null,
  account: string,
  observedAt: number
): PlanType | null {
  if (raw === null) return null;
  try {
    const note = noteSchema.safeParse(JSON.parse(raw));
    if (!note.success) return null;
    const { binding, planType } = note.data;
    return binding === bindingOf(account) && note.data.observedAt === observedAt ? planType : null;
  } catch {
    // intentional-swallow: an unparseable note is unknown, never a plan.
    return null;
  }
}
