import { describe, expect, test } from "bun:test";
import {
  latestKnownPlan,
  parsePlanType,
  planTransitions,
  accountTimelines,
  EMPTY_PLAN_TIMELINE,
  placeInPlanTimeline,
  planTimeline,
  type PlanTimeline,
  plansConflict,
  type PlanSample,
} from "./plan-evidence";

const at = (minutes: number) => 1_800_000_000_000 + minutes * 60_000;
const sample = (
  minutes: number,
  planType: string | null,
  allowance = "weekly",
  subscription = "sub-1"
): PlanSample => ({
  subscription,
  allowance,
  observedAt: at(minutes),
  planType: parsePlanType(planType, "openai"),
});

describe("parsePlanType", () => {
  test("accepts allowlisted values only; anything else stays unknown", () => {
    expect(parsePlanType("prolite", "openai")).toBe("prolite");
    expect(parsePlanType("pro", "openai")).toBe("pro");
    expect(parsePlanType("PRO", "openai")).toBe("pro");
    expect(parsePlanType("totally-new-tier", "openai")).toBeNull();
    expect(parsePlanType("", "openai")).toBeNull();
    expect(parsePlanType(undefined, "openai")).toBeNull();
    expect(parsePlanType(null, "openai")).toBeNull();
    expect(parsePlanType(7, "openai")).toBeNull();
    expect(parsePlanType({ toString: () => "pro" }, "openai")).toBeNull();
  });
});

describe("plansConflict", () => {
  test("only two different known plans conflict", () => {
    expect(plansConflict("prolite", "pro")).toBe(true);
    expect(plansConflict("pro", "pro")).toBe(false);
    expect(plansConflict(null, "pro")).toBe(false);
    expect(plansConflict("pro", null)).toBe(false);
    expect(plansConflict(null, null)).toBe(false);
  });
});

describe("planTransitions", () => {
  test("prolite at 97% to pro at 0% with a new reset yields one bounded interval", () => {
    const result = planTransitions([sample(0, "prolite"), sample(10, "pro")]);
    expect(result).toEqual([
      { subscription: "sub-1", from: "prolite", to: "pro", notBefore: at(0), notAfter: at(10) },
    ]);
  });

  test("a change under an unchanged reset boundary is still detected", () => {
    // Plan evidence is independent of resets: rows carry no reset information here.
    const result = planTransitions([sample(0, "plus"), sample(5, "plus"), sample(6, "pro")]);
    expect(result.map((t) => [t.from, t.to, t.notBefore, t.notAfter])).toEqual([
      ["plus", "pro", at(5), at(6)],
    ]);
  });

  test("unknown readings never create or bound a change", () => {
    const flapping = [
      sample(0, "pro"),
      sample(1, null),
      sample(2, "pro"),
      sample(3, null),
      sample(4, "pro"),
    ];
    expect(planTransitions(flapping)).toEqual([]);
  });

  test("unknown gap between differing plans widens the interval to the known bounds", () => {
    const result = planTransitions([sample(0, "plus"), sample(1, null), sample(9, "pro")]);
    expect(result).toEqual([
      { subscription: "sub-1", from: "plus", to: "pro", notBefore: at(0), notAfter: at(9) },
    ]);
  });

  test("windows are independent; the subscription's merged chronology decides", () => {
    const result = planTransitions([
      sample(0, "plus", "weekly"),
      sample(1, "plus", "five-hour"),
      sample(8, "pro", "five-hour"),
      sample(9, "pro", "weekly"),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ from: "plus", to: "pro", notBefore: at(1), notAfter: at(8) });
  });

  test("a downgrade is a transition too, and sequences chain", () => {
    const result = planTransitions([sample(0, "pro"), sample(5, "plus"), sample(9, "pro")]);
    expect(result.map((t) => `${t.from}>${t.to}`)).toEqual(["pro>plus", "plus>pro"]);
  });

  test("contradictory plans at one instant are ambiguous and dropped", () => {
    const result = planTransitions([sample(0, "plus"), sample(4, "plus"), sample(4, "pro")]);
    expect(result).toEqual([]);
  });

  test("input order does not matter and subscriptions never mix", () => {
    const result = planTransitions([
      sample(10, "pro", "weekly", "sub-1"),
      sample(0, "plus", "weekly", "sub-1"),
      sample(0, "pro", "weekly", "sub-2"),
      sample(10, "pro", "weekly", "sub-2"),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]?.subscription).toBe("sub-1");
  });

  test("legacy rows without plan evidence produce nothing", () => {
    expect(planTransitions([sample(0, null), sample(5, null)])).toEqual([]);
    expect(planTransitions([])).toEqual([]);
  });
});

describe("latestKnownPlan", () => {
  test("returns the most recent known plan, or null when none was observed", () => {
    expect(latestKnownPlan([sample(0, "plus"), sample(5, "pro"), sample(9, null)])).toBe("pro");
    expect(latestKnownPlan([sample(0, null)])).toBeNull();
    expect(latestKnownPlan([])).toBeNull();
  });
});

describe("placeInPlanTimeline", () => {
  const timeline = (entries: [number, string | null][]) =>
    planTimeline(entries.map(([m, p]) => ({ at: at(m), planType: parsePlanType(p, "openai") })));
  const place = (tl: ReturnType<typeof timeline>, m: number) => placeInPlanTimeline(tl, at(m));

  test("never labels an earlier instant with a plan observed later", () => {
    const tl = timeline([[10, "pro"]]);
    expect(place(tl, 0)).toEqual({ key: "lead", plan: null });
    expect(place(tl, 10)).toEqual({ key: "run0", plan: "pro" });
    expect(place(tl, 99)).toEqual({ key: "run0", plan: "pro" });
  });

  test("unknown readings and repeats of one plan stay in one run", () => {
    const tl = timeline([
      [0, "plus"],
      [5, null],
      [10, "plus"],
    ]);
    expect(place(tl, 7).key).toBe(place(tl, 12).key);
  });

  test("an instant between two different plans is a gap that neither plan owns", () => {
    const tl = timeline([
      [0, "plus"],
      [20, "pro"],
    ]);
    expect(place(tl, 0)).toEqual({ key: "run0", plan: "plus" });
    expect(place(tl, 10)).toEqual({ key: "gap0", plan: null });
    expect(place(tl, 20)).toEqual({ key: "run1", plan: "pro" });
  });

  test("a returning plan is a new run, not a continuation of the earlier one", () => {
    const tl = timeline([
      [0, "plus"],
      [10, "pro"],
      [20, "plus"],
    ]);
    expect(place(tl, 0).key).not.toBe(place(tl, 20).key);
  });

  test("contradicting plans at one instant are a run of their own with no plan", () => {
    const tl = planTimeline([
      { at: at(0), planType: "plus" },
      { at: at(5), planType: "plus" },
      { at: at(5), planType: "pro" },
    ]);
    expect(placeInPlanTimeline(tl, at(5)).plan).toBeNull();
    expect(placeInPlanTimeline(tl, at(5)).key).not.toBe(placeInPlanTimeline(tl, at(0)).key);
  });

  test("no evidence places everything in the leading, unlabeled segment", () => {
    expect(placeInPlanTimeline(EMPTY_PLAN_TIMELINE, at(3))).toEqual({ key: "lead", plan: null });
  });
});

describe("accountTimelines", () => {
  test("pools every allowance of one account and keeps accounts apart", () => {
    const rows = [
      { acct: "a", t: at(0), plan: parsePlanType("plus", "openai"), window: "weekly" },
      { acct: "a", t: at(9), plan: parsePlanType("pro", "openai"), window: "five-hour" },
      { acct: "b", t: at(5), plan: parsePlanType("team", "openai"), window: "weekly" },
      { acct: "b", t: at(6), plan: null, window: "weekly" },
    ];
    const tls = accountTimelines(
      rows,
      (r) => r.acct,
      (r) => r.t,
      (r) => r.plan
    );
    expect(placeInPlanTimeline(tls.get("a") as PlanTimeline, at(4)).key).toBe("gap0");
    expect(placeInPlanTimeline(tls.get("b") as PlanTimeline, at(6)).plan).toBe("team");
  });
});

describe("an account on a tier we do not map", () => {
  test("repeated `other` readings are one run, apart from the named plans around it", () => {
    const at4 = (i: number) => at(i * 10);
    const tl = planTimeline(
      (["pro", "other", "other", "other", "max"] as const).map((planType, i) => ({
        at: at4(i),
        planType,
      }))
    );
    expect(tl.runs).toEqual([0, 1, 1, 1, 2]);
    const key = (i: number) => placeInPlanTimeline(tl, at4(i)).key;
    expect(key(1)).toBe(key(3));
    expect(placeInPlanTimeline(tl, at(25)).key).toBe(key(1));
    expect(placeInPlanTimeline(tl, at4(2)).plan).toBeNull();
    expect(key(0)).not.toBe(key(1));
    expect(key(4)).not.toBe(key(3));
  });
});
