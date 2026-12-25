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

describe("an assignment without a shared-week pace target", () => {
  const { now, read } = fixtures.tonight;
  const clock = { now, timeZone: UTC };
  const absent = { known: false, reason: "not-in-plan" };
  const plan = { ...read.plan, name: "North only", targets: [], pacePerHourNow: absent };
  const assignment = {
    ...read,
    plan,
    course: { state: "none", reason: "plan-states-no-course" },
    today: { state: "unknown", reason: "no-day" },
    verdict: { value: "no-pace-target", usedPercent: 61 },
  };
  const view = (changes: Record<string, unknown>) =>
    planView(checkPaceRead({ ...assignment, ...changes }), clock);
  const levelsWith = (name: string, fields: Record<string, unknown>) =>
    read.levels.map((level) => (level.level === name ? { ...level, ...fields } : level));
  const oldAge = 31 * 60_000;

  test("reports the assignment when the reading and instructions agree", () => {
    expect(view({})).toMatchObject({ verdict: "North only", tone: "calm" });
  });

  test("a window explicitly reported as unknown does not imply a pause", () => {
    const levels = levelsWith("five-hour", { state: "unknown", reason: "no-reading" });
    expect(view({ levels })).toMatchObject({ verdict: "North only", tone: "calm" });
  });

  test.each([
    ["mismatched usage", { verdict: { ...assignment.verdict, usedPercent: 58 } }],
    ["negative usage", { verdict: { ...assignment.verdict, usedPercent: -1 } }],
    ["a target", { plan: { ...plan, targets: [{ level: "shared-week", percent: 80, at: now }] } }],
    ["a daily share", { plan: { ...plan, dailySharePoints: { known: true, value: 2 } } }],
    ["a pace", { plan: { ...plan, pacePerHourNow: { known: true, value: 1 } } }],
    ["a course", { course: read.course }],
    ["missing course information", { course: undefined }],
    ["a stop", { plan: { ...plan, stopLinePercent: { known: true, value: 61 } } }],
    ["a binding daily limit", { today: { ...read.today, limitPercent: 61 } }],
    ["a pause", { levels: levelsWith("five-hour", { usedPercent: 100 }) }],
    ["missing window", { levels: read.levels.filter((level) => level.level !== "five-hour") }],
    ["missing time", { assembledAt: null }],
    [
      "stale reading",
      { levels: levelsWith("shared-week", { ageMs: oldAge, readAt: now - oldAge }) },
    ],
    ["wrong age", { levels: levelsWith("shared-week", { readAt: now - oldAge }) }],
    ["renewal", { levels: levelsWith("shared-week", { renewsAt: now }) }],
    ["future plan", { plan: { ...plan, chosenAt: now + 1 } }],
    ["ended plan", { plan: { ...plan, validUntil: { known: true, value: now } } }],
  ] as const)("rejects a conflicting verdict with %s", (_reason, changes) => {
    expect(view(changes)).toMatchObject({ verdict: "Can't tell.", tone: "cant-tell" });
  });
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
