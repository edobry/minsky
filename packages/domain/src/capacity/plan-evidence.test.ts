import { describe, expect, test } from "bun:test";
import {
  latestKnownPlan,
  parsePlanType,
  planTransitions,
  segmentByPlan,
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
  planType: parsePlanType(planType),
});

describe("parsePlanType", () => {
  test("accepts allowlisted values only; anything else stays unknown", () => {
    expect(parsePlanType("prolite")).toBe("prolite");
    expect(parsePlanType("pro")).toBe("pro");
    expect(parsePlanType("PRO")).toBe("pro");
    expect(parsePlanType("totally-new-tier")).toBeNull();
    expect(parsePlanType("")).toBeNull();
    expect(parsePlanType(undefined)).toBeNull();
    expect(parsePlanType(null)).toBeNull();
    expect(parsePlanType(7)).toBeNull();
    expect(parsePlanType({ toString: () => "pro" })).toBeNull();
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

describe("segmentByPlan", () => {
  const plan = (p: string | null) => ({ planType: parsePlanType(p) });
  const run = (plans: (string | null)[]) =>
    segmentByPlan(plans.map(plan), (r) => r.planType).map((s) => [s.plan, s.items.length]);

  test("splits at a change between two known plans, never at unknown", () => {
    expect(run(["plus", "plus", "pro", "pro"])).toEqual([
      ["plus", 2],
      ["pro", 2],
    ]);
    expect(run(["plus", null, "plus", null])).toEqual([["plus", 4]]);
    expect(run(["plus", null, "pro"])).toEqual([
      ["plus", 2],
      ["pro", 1],
    ]);
  });

  test("a series with no plan evidence is one segment with unknown plan", () => {
    expect(run([null, null])).toEqual([[null, 2]]);
    expect(run([])).toEqual([]);
  });

  test("leading unknown rows join the first known plan's segment", () => {
    expect(run([null, "pro", "pro"])).toEqual([["pro", 3]]);
  });
});
