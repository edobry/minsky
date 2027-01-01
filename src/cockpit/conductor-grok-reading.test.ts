import { expect, test } from "bun:test";
import { createGrokReader } from "./conductor-grok-reading";

test.each([
  { usedCents: 0, detail: "$0.00 of $1.00 in pay-as-you-go usage" },
  { usedCents: 51, detail: "$0.51 of $1.00 in pay-as-you-go usage" },
  { usedCents: null, detail: "$1.00 limit, usage unknown" },
])("preserves the CLI amount and caveat for $detail", async ({ usedCents, detail }) => {
  const now = Date.parse("2026-12-28T03:00:00Z");
  const meter = { mode: "limited", usedCents, limitCents: 100 };
  const read = createGrokReader(
    async () =>
      JSON.stringify({
        status: "ok",
        period: "weekly",
        plan: "Ultra",
        partialFailure: null,
        usedPercent: 10,
        resetsAt: new Date(now + 60_000).toISOString(),
        payAsYouGo: { ...meter, account: "private" },
      }),
    () => now
  );
  const result = await read();
  expect(result).toMatchObject({ payAsYouGo: meter, includedOnly: false, paidUsage: "unverified" });
  expect(result).toMatchObject({
    billingNotice: expect.stringContaining(
      `Grok CLI reports ${detail}. Usage & Billing may show a different total.`
    ),
  });
  expect(JSON.stringify(result)).not.toContain("private");
});

test("shares only a pending Grok read and retires the balance at renewal", async () => {
  let now = Date.parse("2026-12-28T03:00:00Z");
  const end = now + 60_000;
  let calls = 0;
  const read = createGrokReader(
    async () => {
      calls++;
      return JSON.stringify({
        status: "ok",
        period: "weekly",
        plan: "Premium",
        partialFailure: null,
        usedPercent: 100,
        resetsAt: new Date(end).toISOString(),
        payAsYouGo: { mode: "unlimited", usedCents: 0 },
      });
    },
    () => now
  );
  const [first, second] = await Promise.all([read(), read()]);
  expect(calls).toBe(1);
  expect(first).toEqual(second);
  expect(first).toMatchObject({
    observedAt: now,
    weekly: { remainingFraction: 0 },
    paidUsage: "none",
    includedOnly: false,
  });
  now = end;
  expect(await read()).toEqual({ status: "expired" });
  expect(calls).toBe(2);
});
