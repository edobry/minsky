/** Claude plan evidence (mt#5630). Invented identifiers and readings only. */
import { describe, expect, test } from "bun:test";
import { claudePlanFor, claudePlanNote, parseClaudePlanTier } from "./claude-plan";
import { currentPlanPeriod, type HistoryReading } from "./demand-proposal";
import { prepareQuota, type QuotaObservation } from "./history-store";
import { parsePlanType, planTransitions, type PlanType } from "./plan-evidence";
import { collectSample } from "./sampler";

const ACCOUNT = "abcdabcd-0000-4000-8000-00000000ffff";
const OTHER = "abcdabcd-0000-4000-8000-00000000dddd";
const NOW = Date.UTC(2026, 11, 22);
const FETCHED = NOW - 60_000;

describe("parseClaudePlanTier", () => {
  test("maps only the tier with a source; everything else stays unknown", () => {
    expect(parseClaudePlanTier("max_20x")).toBe("ultra");
    for (const tier of ["max_5x", "max", "ultra", "pro", "MAX_20X", "", null, undefined, 20]) {
      expect(parseClaudePlanTier(tier)).toBeNull();
    }
  });
});

describe("plans are allowlisted per provider", () => {
  test("Anthropic accepts its own names; OpenAI keeps exactly its earlier list", () => {
    for (const plan of ["pro", "max", "ultra"]) {
      expect(parsePlanType(plan, "anthropic")).toBe(plan as PlanType);
    }
    expect(parsePlanType("plus", "anthropic")).toBeNull();
    expect(parsePlanType("max", "openai")).toBeNull();
    expect(parsePlanType("ultra", "openai")).toBeNull();
    expect(parsePlanType("max_20x", "anthropic")).toBeNull();
  });

  test("history refuses a plan that belongs to the other provider", () => {
    const row = (provider: "openai" | "anthropic", planType: PlanType): QuotaObservation => ({
      provider,
      accountRef: ACCOUNT,
      sessionRef: null,
      source: provider === "anthropic" ? "claude-usage" : "codex-session-log",
      limitId: provider === "anthropic" ? "claude" : "codex",
      scope: provider === "anthropic" ? "all" : "none",
      durationMinutes: 10_080,
      usedPercent: 24,
      observedAt: FETCHED,
      resetAt: null,
      receivedAt: NOW,
      share: null,
      planType,
      epoch: null,
    });
    expect(prepareQuota([row("anthropic", "ultra")])[0]?.planType).toBe("ultra");
    expect(() => prepareQuota([row("anthropic", "plus")])).toThrow("Invalid quota history");
    expect(() => prepareQuota([row("openai", "ultra")])).toThrow("Invalid quota history");
  });
});

describe("the plan note binds one account and one reading", () => {
  const note = claudePlanNote(ACCOUNT, FETCHED, "ultra");

  test("matches only the same account at the same fetch, in either UUID case", () => {
    expect(claudePlanFor(note, ACCOUNT, FETCHED)).toBe("ultra");
    expect(claudePlanFor(note, ACCOUNT.toUpperCase(), FETCHED)).toBe("ultra");
    expect(claudePlanFor(note, OTHER, FETCHED)).toBeNull();
    // Stale evidence never labels a newer or an older reading.
    expect(claudePlanFor(note, ACCOUNT, FETCHED + 1)).toBeNull();
    expect(claudePlanFor(note, ACCOUNT, FETCHED - 1)).toBeNull();
  });

  test("stores no account identifier", () => {
    expect(note.toLowerCase()).not.toContain(ACCOUNT);
    expect(note).not.toContain("ffff-");
  });

  test("an absent, corrupt or foreign-shaped note is unknown", () => {
    const widened = JSON.stringify({ ...JSON.parse(note), planType: "plus" });
    for (const raw of [null, "", "{", "[]", widened]) {
      expect(claudePlanFor(raw, ACCOUNT, FETCHED)).toBeNull();
    }
  });
});

describe("the sampler carries the plan with the reading from that check", () => {
  const sample = (raw: string | null) =>
    collectSample(
      { provider: "anthropic", claudeVersion: "2.1.353" },
      {
        now: () => NOW,
        deadlineMs: 1_000,
        timers: { set: () => 0, clear: () => {} },
        codex: { readMetaLine: async () => "", readLatestRateLimitLine: async () => null },
        claude: {
          read: async () => ({
            accountUuid: ACCOUNT,
            usageCache: {
              accountUuid: ACCOUNT,
              fetchedAtMs: FETCHED,
              utilization: {
                limits: [{ kind: "weekly_all", percent: 24, scope_key: null, resets_at: null }],
              },
            },
          }),
        },
        claudePlan: (account, observedAt) => claudePlanFor(raw, account, observedAt),
      }
    );
  const plans = async (raw: string | null) => {
    const result = await sample(raw);
    if (result.kind !== "ready") throw new Error(`fixture sample ${result.reason}`);
    return result.rows.map((r) => r.planType ?? null);
  };

  test("a matching note labels the row; none, stale or foreign leaves it unknown", async () => {
    expect(await plans(claudePlanNote(ACCOUNT, FETCHED, "ultra"))).toEqual(["ultra"]);
    expect(await plans(null)).toEqual([null]);
    expect(await plans(claudePlanNote(ACCOUNT, FETCHED - 1, "ultra"))).toEqual([null]);
    expect(await plans(claudePlanNote(OTHER, FETCHED, "ultra"))).toEqual([null]);
  });
});

describe("Claude plan history", () => {
  const reading = (observedAt: number, planType: PlanType | null): HistoryReading => ({
    subscription: "synthetic",
    limitId: "weekly_all",
    scope: "shared",
    durationMinutes: 10_080,
    observedAt,
    receivedAt: observedAt,
    usedPercent: 10,
    resetAt: null,
    planType,
  });

  test("rows stored before a plan stay outside the period that starts with the first one", () => {
    const history = [reading(FETCHED - 2_000, null), reading(FETCHED - 1_000, null)];
    expect(currentPlanPeriod(history, "synthetic", NOW)).toEqual({
      kind: "unknown",
      reason: "no-plan-evidence",
    });
    expect(
      currentPlanPeriod([...history, reading(FETCHED, "ultra")], "synthetic", NOW)
    ).toMatchObject({ kind: "known", plan: "ultra", since: FETCHED });
  });

  test("a plan change between readings is a transition bounded by both", () => {
    const sampleOf = (observedAt: number, planType: PlanType) => ({
      subscription: "synthetic",
      allowance: "weekly",
      observedAt,
      planType,
    });
    expect(planTransitions([sampleOf(1_000, "max"), sampleOf(2_000, "ultra")])).toEqual([
      { subscription: "synthetic", from: "max", to: "ultra", notBefore: 1_000, notAfter: 2_000 },
    ]);
  });
});
