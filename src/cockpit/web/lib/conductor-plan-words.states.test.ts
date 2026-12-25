/**
 * The states the read can give that have no fixture of their own: ahead of plan, stopped for
 * today (at the day's limit, and at the plan's stop line) and a missed reset. Each is an invented
 * reading made from a fixture by changing the one block that names the state.
 */
import { describe, expect, test } from "bun:test";
import { checkPaceRead, type PaceRead } from "./conductor-plan";
import { planView, type PlanView } from "./conductor-plan-words";
import { fixtures } from "./conductor-plan.states.fixtures";

const UTC = "UTC";
const viewWith = (name: "behind" | "tonight", change: Partial<PaceRead>): PlanView => {
  const { now, read } = fixtures[name];
  return planView({ state: "read", read: { ...read, ...change } }, { now, timeZone: UTC });
};
const row = (view: PlanView, label: string) =>
  view.rows.find((item) => item.label === label)?.line.text ?? "";

test("the existing verdict consumer recognizes an assignment without a usage target", () => {
  const { now, read } = fixtures.tonight;
  const clock = { now, timeZone: UTC };
  const result = (usedPercent: unknown) =>
    planView(
      checkPaceRead({
        ...read,
        plan: { ...read.plan, name: "North only", targets: [] },
        verdict: { value: "no-pace-target", usedPercent },
      }),
      clock
    );
  expect(result(61)).toMatchObject({ verdict: "North only", tone: "calm" });
  expect(result(58)).toMatchObject({ verdict: "Can't tell.", tone: "cant-tell" });
  expect(result(-1)).toMatchObject({ verdict: "Can't tell.", tone: "cant-tell" });
});

describe("ahead of plan", () => {
  const view = viewWith("behind", {
    verdict: {
      value: "ahead",
      usedPercent: 48,
      expectedPercent: 41,
      differencePoints: 7,
      tolerancePoints: 3,
    },
  });
  test("the verdict says so, in the calm colour and with no blame", () => {
    expect(view.verdict.startsWith("Ahead of plan.")).toBe(true);
    expect(view.tone).toBe("calm");
    expect(`${view.verdict} ${view.sub}`).not.toMatch(/too (fast|much)|over ?spen|should/i);
  });
});

describe("stopped for today", () => {
  test("at the day's limit: planned, with the limit and when work goes on", () => {
    const view = viewWith("behind", {
      verdict: {
        value: "stopped-for-today",
        usedPercent: 45,
        linePercent: 45,
        line: "today-limit",
      },
    });
    expect(view.verdict).toBe("Stopped for today.");
    expect(view.sub).toBe(
      "That is planned: 45% of the week is used and the limit for today is 45%. Work goes on Friday at 12:00 AM."
    );
    expect(view.tone).toBe("calm");
  });
  test("at the plan's stop line: planned, with the line and the week's renewal", () => {
    const view = viewWith("behind", {
      verdict: { value: "stopped-for-today", usedPercent: 85, linePercent: 85, line: "stop-line" },
    });
    expect(view.verdict).toBe("Stopped: the plan's stop line is reached.");
    expect(view.sub).toBe(
      "That is planned: 85% of the week is used and the plan stops new work at 85%. Nothing new starts until the week renews Tuesday at 2:00 AM."
    );
  });
});

describe("a missed reset", () => {
  test("the Reset row says missed and when the moment was", () => {
    const { reset } = fixtures.tonight.read;
    if (reset.state === "none") throw new Error("the fixture has a reset");
    const view = viewWith("tonight", { reset: { ...reset, state: "missed" } });
    // Updating test expectation: a forecast time is now said as the range the read gave, not "about" its middle.
    expect(row(view, "Reset")).toBe(
      "1 left, valid until Mar 9. Missed: the moment was Thu between 12:10 AM and 12:30 AM."
    );
  });
});
