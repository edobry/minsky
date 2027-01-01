import { describe, expect, test } from "bun:test";
import { grokPlan } from "./grok";

const now = Date.parse("2026-12-28T20:00:00Z");
const resetsAt = "2027-01-03T20:00:00Z";
// The unified CLI reports one plan frame, with usage in percentage points.
const frame = {
  status: "ok",
  plan: "Premium",
  period: "weekly",
  usedPercent: 42.5,
  resetsAt,
  payAsYouGo: { mode: "disabled" },
  partialFailure: null,
};
const read = (patch: Record<string, unknown>) =>
  grokPlan(JSON.stringify({ ...frame, ...patch }), now);

describe("Grok Build plan usage", () => {
  test("projects one shared week and keeps private fields out of both representations", () => {
    const result = read({ account: "private", payAsYouGo: { mode: "disabled", id: "private" } });
    expect(result).toMatchObject({
      program: "grok",
      name: "Grok Build",
      provider: "xai",
      plan: "Premium",
      availability: "headroom",
      includedOnly: true,
      weekly: { remainingFraction: 0.575, resetsAt },
    });
    expect(result.how).toContain("57.5%");
    expect(JSON.stringify(result)).not.toContain("private");
  });

  test("distinguishes full and exhausted from an unobserved balance", () => {
    expect(read({ usedPercent: 0 }).weekly?.remainingFraction).toBe(1);
    expect(read({ usedPercent: 100 })).toMatchObject({
      availability: "exhausted",
      weekly: { remainingFraction: 0 },
    });
    for (const raw of [null, "", "not JSON", "null", "{}", JSON.stringify({ tokens: 83 })]) {
      expect(grokPlan(raw, now)).toMatchObject({ availability: "unknown", weekly: null });
    }
  });

  test("rejects incomplete, invalid, expired and implausible readings without repeating input", () => {
    for (const patch of [
      { status: "error" },
      { period: "monthly" },
      { partialFailure: "private" },
      { usedPercent: -1 },
      { usedPercent: 101 },
      { usedPercent: "42" },
      { usedPercent: null },
      { usedPercent: undefined },
      { resetsAt: "private" },
      { resetsAt: "2026-12-28T20:00:00Z" },
      { resetsAt: "2027-01-04T20:00:01Z" },
    ]) {
      const result = read(patch);
      expect(result).toMatchObject({ availability: "unknown", weekly: null, includedOnly: false });
      expect(JSON.stringify(result)).not.toContain("private");
    }
    expect(read({ resetsAt: "2026-12-26T20:00:00Z" }).reason).toBe("expired");
  });

  test("does not turn unknown billing, partial billing or an arbitrary plan into launch permission", () => {
    for (const patch of [
      { payAsYouGo: undefined },
      { payAsYouGo: { mode: "enabled" } },
      { payAsYouGo: { mode: "private" } },
      { plan: "private" },
    ]) {
      const result = read(patch);
      expect(result.includedOnly).toBe(false);
      expect(JSON.stringify(result)).not.toContain("private");
    }
    expect(read({ payAsYouGo: { mode: "enabled" } }).weekly?.remainingFraction).toBe(0.575);
  });

  test("counts an unset monthly limit while no paid usage is reported, without calling fallback off", () => {
    for (const plan of ["Free", "Plus", "Premium", "Super", "Ultra"]) {
      const result = read({ plan, payAsYouGo: { mode: "unlimited", usedCents: 0 } });
      // includedOnly stays false: starting a worker needs paid fallback to be off.
      expect(result).toMatchObject({ paidUsage: "none", includedOnly: false });
      expect(result.how).toContain("No monthly limit on paid usage is set");
      expect(result.how).not.toContain("Check billing");
    }
    expect(read({})).toMatchObject({ paidUsage: "off", includedOnly: true });
  });

  test("keeps a capped CLI zero separate from verified account usage", () => {
    // mt#7244: Grok's dashboard showed additional usage despite this CLI reading.
    const meter = { mode: "limited", usedCents: 0, limitCents: 100 };
    const result = read({ plan: "Ultra", payAsYouGo: { ...meter, email: "private" } });
    expect(result).toMatchObject({
      payAsYouGo: meter,
      paidUsage: "unverified",
      includedOnly: false,
      weekly: { remainingFraction: 0.575 },
    });
    expect(result.how).toContain("Grok CLI reports $0.00 of $1.00");
    expect(result.how).toContain("Usage & Billing");
    expect(JSON.stringify(result)).not.toContain("private");
  });

  test("shows reported cents without inventing an amount or echoing unknown fields", () => {
    const payAsYouGo = { mode: "limited", usedCents: 51, limitCents: 200 };
    const result = read({ payAsYouGo });
    expect(result).toMatchObject({ payAsYouGo, paidUsage: "unverified", includedOnly: false });
    expect(result.how).toContain("Grok CLI reports $0.51 of $2.00");
    for (const usedCents of [undefined, null, "0", -1, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
      const partial = read({ payAsYouGo: { ...payAsYouGo, usedCents } });
      expect(partial).toMatchObject({
        payAsYouGo: { mode: "limited", usedCents: null, limitCents: 200 },
        paidUsage: "unverified",
      });
      expect(partial.how).toContain("$2.00 limit");
      expect(partial.how).toContain("usage unknown");
      expect(partial.how).not.toContain("$0.00");
    }
    expect(read({ payAsYouGo: { mode: "private" } })).toMatchObject({ payAsYouGo: null });
    expect(grokPlan(null, now)).toMatchObject({ payAsYouGo: null });
  });

  test("asks for a billing check once paid usage appears, or when it cannot be ruled out", () => {
    for (const patch of [
      { payAsYouGo: { mode: "unlimited", usedCents: 1 } },
      { payAsYouGo: { mode: "unlimited", usedCents: -1 } },
      { payAsYouGo: { mode: "unlimited", usedCents: "0" } },
      { payAsYouGo: { mode: "unlimited" } },
      { payAsYouGo: { mode: "limited", usedCents: 0, limitCents: 5000 } },
      { payAsYouGo: { mode: "noPersonalLimit", usedCents: 0 } },
      { payAsYouGo: { mode: "private", usedCents: 0 } },
      { payAsYouGo: undefined },
      // Teams share one balance. Pro and Pro+ are older plans that are billed afterwards.
      { plan: "Teams", payAsYouGo: { mode: "unlimited", usedCents: 0 } },
      { plan: "Pro", payAsYouGo: { mode: "unlimited", usedCents: 0 } },
      { plan: "Pro+", payAsYouGo: { mode: "unlimited", usedCents: 0 } },
    ]) {
      const result = read(patch);
      expect(result).toMatchObject({ paidUsage: "unverified", includedOnly: false });
      expect(result.how).toContain("Check billing before assigning work.");
    }
    expect(grokPlan(null, now).paidUsage).toBe("unverified");
  });
});
