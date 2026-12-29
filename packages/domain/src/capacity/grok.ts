import { z } from "zod";

export const GROK = "grok";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const plans = z.enum(["Free", "Plus", "Premium", "Super", "Ultra", "Pro", "Pro+", "Teams"]);
const usage = z.object({
  status: z.literal("ok"),
  period: z.literal("weekly"),
  plan: plans,
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.iso.datetime({ offset: true }),
  partialFailure: z.null(),
  payAsYouGo: z.unknown().optional(),
});
const included = z.object({ mode: z.literal("disabled") });
const identity = {
  program: GROK,
  name: "Grok Build",
  provider: "xai",
} as const;

function unavailable(reason: "unavailable" | "expired" | "invalid") {
  return {
    ...identity,
    plan: null,
    paidBy: "unknown",
    basis: "unrecorded",
    namedAt: null,
    reason,
    availability: "unknown",
    weekly: null,
    includedOnly: false,
    how:
      reason === "expired"
        ? "The reported week has ended. Check again for the new allowance."
        : "Check Grok Build sign-in and run grok usage --json with the 2.x CLI.",
  } as const;
}

/** Read only the plan frame from grok usage --json. A per-conversation cost is not a limit. */
export function grokPlan(stdout: string | null, now: number) {
  if (!stdout) return unavailable("unavailable");
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    // intentional-swallow: neither private client output nor the parser error may leave the host.
    return unavailable("invalid");
  }
  const data = usage.safeParse(value).data;
  if (!data || !Number.isSafeInteger(now) || now <= 0) return unavailable("invalid");
  const end = Date.parse(data.resetsAt);
  if (end <= now) return unavailable("expired");
  if (!Number.isFinite(end) || end - now > WEEK_MS) return unavailable("invalid");
  const left = 100 - data.usedPercent;
  const includedOnly = included.safeParse(data.payAsYouGo).success;
  const billing = includedOnly ? "Pay-as-you-go is off." : "Check billing before assigning work.";
  const remaining = left > 0 && left < 0.01 ? "<0.01" : String(Number(left.toFixed(2)));
  return {
    ...identity,
    plan: data.plan,
    paidBy: "plan",
    basis: "own-sign-in",
    namedAt: new Date(now).toISOString(),
    reason: undefined,
    availability: left === 0 ? "exhausted" : "headroom",
    weekly: { remainingFraction: left / 100, resetsAt: data.resetsAt },
    includedOnly,
    how: `Grok reports ${remaining}% left this week. Renews ${data.resetsAt}. ${billing}`,
  } as const;
}

export type GrokPlan = ReturnType<typeof grokPlan>;
