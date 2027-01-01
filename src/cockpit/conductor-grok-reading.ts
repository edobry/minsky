import { grokBillingNotice, grokPlan } from "@minsky/domain/capacity/grok";

/** One per private server. Authorize each caller before joining, and never cache across logins. */
export function createGrokReader(usage: () => Promise<string | null>, now = Date.now) {
  async function collect() {
    try {
      const raw = await usage();
      const observedAt = now();
      const { weekly, plan, includedOnly, paidUsage, payAsYouGo, reason } = grokPlan(
        raw,
        observedAt
      );
      if (!weekly) return reason === "expired" ? { status: "expired" as const } : null;
      // Pages opened before paidUsage existed refuse a reading without includedOnly.
      const billingNotice = paidUsage === "unverified" ? grokBillingNotice(payAsYouGo) : null;
      const billing = { includedOnly, paidUsage, payAsYouGo, billingNotice };
      return { source: "grok-cli" as const, observedAt, plan, weekly, ...billing };
    } catch {
      // intentional-swallow: the route must not disclose private CLI or account diagnostics.
      return null;
    }
  }

  let pending: ReturnType<typeof collect> | undefined;
  return () => {
    pending ??= collect().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}
