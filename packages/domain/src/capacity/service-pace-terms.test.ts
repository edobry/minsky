import { describe, expect, test } from "bun:test";
import { promotionChangeSchema, type PromotionEvent } from "./promotions";
import { ratePosition, reviewClaudeRates } from "./service-pace-terms";
import { FABLE_SCOPE, SHARED_SCOPE, WEEK_MINUTES } from "./reset-use";
import type { WindowState } from "./service-pace";

const owner = "a".repeat(16);
const now = Date.UTC(2026, 11, 29, 9);
const resetAt = Date.UTC(2027, 0, 4, 7);
const jittered = resetAt + 400;

const boostTerms = [
  {
    endsAt: now + 4 * 60 * 60_000,
    basis: "measured-pace" as const,
    least: 2,
    most: 2,
    uncertain: [] as string[],
  },
];

const prior = ratePosition
  .array()
  .parse([{ owner, level: "shared-week", resetAt, terms: boostTerms }]);

const window = (
  scope: string,
  reset: number,
  coverage: WindowState["coverage"] = "current"
): WindowState => ({
  program: "claude",
  subject: owner,
  coverage,
  allowance: { limitId: "claude", scope, durationMinutes: WEEK_MINUTES },
  expectedBy: null,
  receivedAt: now,
  expiresAt: now + 60_000,
  observedAt: now,
  resetAt: reset,
  usedPercent: 85,
  holds: [],
});

const confirmedBoost = (): PromotionEvent[] =>
  [
    {
      action: "record",
      record: {
        id: "winter",
        provider: "anthropic",
        plan: "ultra",
        source: "public-announcement",
        observedAt: now - 60_000,
        timezone: "UTC",
        start: { exact: now - 60_000, notBefore: null, notAfter: null },
        endsAt: now + 4 * 60 * 60_000,
        terms: {
          kind: "usage-boost",
          maxFactor: 2,
          provenFactor: 2,
          pools: ["all"],
          models: ["all"],
          surfaces: ["cli", "desktop-app", "mobile-app", "web-app", "ide"],
          peakExceptions: "none",
          meterBasis: "includes-boost",
        },
      },
    },
    { action: "confirm", id: "winter", confirmedAt: now - 60_000, availability: "shown" },
  ].map((change, i) => ({
    seq: i + 1,
    appliedAt: now - 60_000,
    change: promotionChangeSchema.parse(change),
  }));

describe("reviewClaudeRates", () => {
  test("an unreadable history carries the prior position and files no review", () => {
    const windows = [window(SHARED_SCOPE, jittered), window(FABLE_SCOPE, jittered)];
    const rates = reviewClaudeRates(
      now,
      { owner, readings: [], plans: [], promotionEvents: null },
      windows,
      prior
    );
    expect(rates.review).toBeNull();
    expect(rates.positions).toEqual(prior);
  });

  test("renewal jitter still matches the prior period when terms change", () => {
    const events = confirmedBoost().concat({
      seq: 3,
      appliedAt: now - 60_000,
      change: promotionChangeSchema.parse({ action: "withdraw", id: "winter" }),
    });
    const windows = [window(SHARED_SCOPE, jittered), window(FABLE_SCOPE, jittered)];
    const rates = reviewClaudeRates(
      now,
      { owner, readings: [], plans: [], promotionEvents: events },
      windows,
      prior
    );
    expect(rates.review?.levels).toEqual(["shared-week"]);
  });
});
