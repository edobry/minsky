/**
 * Claude plan evidence (mt#5630). Pure: no I/O, no clock.
 *
 * The refresh helper already asks the client for `auth status` on every check. That
 * answer may name a plan tier. A plan belongs to the account at an instant, not to the
 * process that wrote the usage cache, so what is recorded is "the client reported this
 * tier for this account during this check": the helper keeps it in a private note for the
 * reading of that account observed inside the check, whichever client fetched it, and the
 * sampler copies it onto that reading only. The client may cache the tier after an
 * upgrade, so it is not proof of when an entitlement changed.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { PLAN_TYPES_BY_PROVIDER, type PlanType } from "./plan-evidence";

/** The private note in the conductor state directory. */
export const CLAUDE_PLAN_FILE = "claude-plan.json";

// A tier name is a short token; anything else is not a tier the client reported.
const TIER_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Only tiers with a source are mapped. `max_20x`: Anthropic renamed Max 20x to Ultra on
 * 2026-10-30 and moved existing subscribers (https://claude.com/changelog/ultra-plan).
 * The changelog does not say how the client labels the plan, so this rests on the rename.
 * Any other reported tier is `other`, which says the plan is one we do not recognize; a
 * missing or malformed tier is null, which says nothing. The raw text is never kept.
 */
export function parseClaudePlanTier(value: unknown): PlanType | null {
  if (typeof value !== "string" || !TIER_NAME.test(value)) return null;
  return value === "max_20x" ? "ultra" : "other";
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

/**
 * The note one check may write, or null. The reading must belong to the account verified
 * before the check and have been observed between the start of the sign-in check and the
 * end of the last command the check ran, both inclusive.
 */
export function claudePlanCheckNote(check: {
  readonly planTier: unknown;
  readonly account: string;
  readonly reading: { readonly account: string; readonly fetched: number };
  readonly startedAt: number;
  readonly endedAt: number;
}): string | null {
  const { account, reading, startedAt, endedAt } = check;
  const planType = parseClaudePlanTier(check.planTier);
  if (planType === null || reading.account.toLowerCase() !== account.toLowerCase()) return null;
  if (reading.fetched < startedAt || reading.fetched > endedAt) return null;
  return claudePlanNote(account, reading.fetched, planType);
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
