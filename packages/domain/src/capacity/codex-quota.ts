/** On-demand local reads. The app server's account and raw reply never enter the snapshot store. */
import { z } from "zod";
import { codexEventToFrame } from "./codex-source";
import { isIdentity, type CapacitySnapshot, type UnknownReason } from "./collector";
import { answerOf, readingsFromFrame } from "./snapshot-cache";
import {
  verifyCodexQuotaAccount,
  verifyNativeCodexAccount,
  type VerifiedAccount,
} from "./subscriptions";

export interface CodexClient {
  readonly read: (signal: AbortSignal) => Promise<unknown>;
  readonly readMeta: (id: string, signal: AbortSignal) => Promise<string>;
  readonly deadlineMs: number;
}

const windowSchema = z
  .object({
    usedPercent: z.number().min(0).max(100),
    windowDurationMins: z.number().int().positive(),
    resetsAt: z.number().int().positive(),
  })
  .transform((window) => ({
    used_percent: window.usedPercent,
    window_minutes: window.windowDurationMins,
    resets_at: window.resetsAt,
  }));

// Parse only the canonical Codex allowance. Other entries may be model-specific or monetary.
const replySchema = z.object({
  accountId: z.string().refine(isIdentity),
  ordinaryUsageAllowed: z.boolean(),
  rateLimits: z.object({
    limitId: z.literal("codex"),
    primary: windowSchema,
    secondary: windowSchema.nullable(),
    planType: z.string().nullish(),
    spendControlReached: z.boolean().nullish(),
  }),
  rateLimitResetCredits: z.object({ availableCount: z.number().int().nonnegative() }).nullish(),
});

export type CodexQuota =
  | Extract<CapacitySnapshot, { kind: "unknown" }>
  | (Extract<CapacitySnapshot, { kind: "collected" }> & {
      readonly proof: VerifiedAccount;
      readonly availableResetCredits: number | null;
      readonly livePlan: { observed: "promax"; observedAt: number } | null;
    });

function unknown(reason: UnknownReason): CodexQuota {
  return { kind: "unknown", provider: "openai", reason };
}

export async function collectCodexQuota(
  client: CodexClient,
  conversation: string | null,
  now: () => number
): Promise<CodexQuota> {
  if (conversation !== null && !isIdentity(conversation)) return unknown("invalid-request");
  const signal = AbortSignal.timeout(client.deadlineMs);
  try {
    const parsed = replySchema.safeParse(await client.read(signal));
    if (!parsed.success) return unknown("malformed");
    const { accountId, rateLimits, ordinaryUsageAllowed, rateLimitResetCredits } = parsed.data;
    const accountRef = accountId.toLowerCase();
    const proof = verifyCodexQuotaAccount(parsed.data);
    if (conversation !== null) {
      const meta = await client.readMeta(conversation, signal);
      if (!verifyNativeCodexAccount(meta, conversation).matches(accountRef)) {
        return unknown("identity-conflict");
      }
    }
    if (signal.aborted) return unknown("timeout");
    const receivedAt = now();
    const { primary, secondary, planType } = rateLimits;
    // Reuse the event adapter's units, normalization and duplicate-window checks. Only the
    // in-memory projection changes provenance. No synthetic log event is written.
    const result = codexEventToFrame(
      {
        type: "event_msg",
        timestamp: new Date(receivedAt).toISOString(),
        payload: {
          type: "token_count",
          rate_limits: { limit_id: rateLimits.limitId, plan_type: planType, primary, secondary },
        },
      },
      { receivedAt, account: { kind: "bound", accountRef } }
    );
    if (result.kind !== "frame") return unknown("malformed");
    const converted = readingsFromFrame(result.frame, []);
    if (converted.kind !== "readings") return unknown("malformed");
    if (
      (!ordinaryUsageAllowed || rateLimits.spendControlReached) &&
      !converted.readings.some((row) => row.usedPercent === 100)
    )
      return unknown("unavailable");
    const readings = converted.readings.map((row) => ({ ...row, source: "codex-app-server" }));
    return {
      kind: "collected",
      provider: "openai",
      accountRef,
      proof,
      readings,
      accountState: { latestAnswer: answerOf(readings), boundaries: {} },
      availableResetCredits: rateLimitResetCredits?.availableCount ?? null,
      // This live tier is not part of the historical database's plan enum.
      livePlan: planType === "promax" ? { observed: "promax", observedAt: receivedAt } : null,
    };
  } catch {
    // intentional-swallow: client errors may carry account data or local paths.
    return unknown(signal.aborted ? "timeout" : "unavailable");
  }
}
