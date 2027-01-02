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

  const reserve = {
    ...plan,
    stopLinePercent: { known: true, value: 95 },
    reservePoints: { known: true, value: 5 },
  };
  const noRoster = { state: "none", reason: "not-in-plan" };
  test("a reserve without a roster or pace leaves the shared week usable below its stop", () => {
    const fresh = {
      plan: reserve,
      roster: noRoster,
      levels: levelsWith("shared-week", { usedPercent: 0 }),
      verdict: { value: "no-pace-target", usedPercent: 0 },
    };
    expect(checkPaceRead({ ...assignment, ...fresh })).toMatchObject({
      state: "read",
      read: { verdict: fresh.verdict, plan: { reservePoints: reserve.reservePoints } },
    });
    expect(
      view({ ...fresh, plan: { ...reserve, stopLinePercent: { known: true, value: 90 } } })
    ).toMatchObject({ verdict: "North only", tone: "calm" });
  });

  test.each([
    ["no roster record", { roster: undefined }],
    ["roster for a missing plan", { roster: { state: "none", reason: "no-plan" } }],
    ["incomplete roster", { roster: { state: "none" } }],
    ["missing reserve", { plan: { ...reserve, reservePoints: absent } }],
    ["negative reserve", { plan: { ...reserve, reservePoints: { known: true, value: -1 } } }],
    ["missing stop", { plan: { ...reserve, stopLinePercent: absent } }],
    ["stop beyond reserve", { plan: { ...reserve, stopLinePercent: { known: true, value: 96 } } }],
    ["stop reached", { plan: { ...reserve, stopLinePercent: { known: true, value: 61 } } }],
    ["daily share", { plan: { ...reserve, dailySharePoints: { known: true, value: 5 } } }],
    ["expired reserve", { plan: { ...reserve, validUntil: { known: true, value: now } } }],
    ["stale meter", { levels: levelsWith("shared-week", { readAt: now - oldAge, ageMs: oldAge }) }],
    ["exhausted short window", { levels: levelsWith("five-hour", { usedPercent: 100 }) }],
  ] as const)("rejects a reserve-only verdict with %s", (_reason, changes) => {
    expect(view({ plan: reserve, roster: noRoster, ...changes })).toMatchObject({
      verdict: "Can't tell.",
      tone: "cant-tell",
    });
  });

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
      "Claude has used 45% of the week. Today’s budget is 45%. The next day starts Friday at 12:00 AM."
    );
    expect(view.tone).toBe("calm");
  });
  test("at the plan's stop line: planned, with the line and the week's renewal", () => {
    const view = viewWith("behind", {
      verdict: { value: "stopped-for-today", usedPercent: 85, linePercent: 85, line: "stop-line" },
    });
    expect(view.verdict).toBe("Stopped: the plan's stop line is reached.");
    expect(view.sub).toBe(
      "Claude has used 85% of the week. The budget calls for a pause at 85%. The week renews Tuesday at 2:00 AM."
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
