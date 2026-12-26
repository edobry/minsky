import { describe, expect, test } from "bun:test";
import type { PlanReading } from "./conductor-plan";
import { planView, type PlanView } from "./conductor-plan-words";
import { rangeFixtures } from "./conductor-plan.ranges.fixtures";
import { fixtures, unknownFieldsFixture, type FixtureName } from "./conductor-plan.states.fixtures";

const UTC = "UTC";
const viewOf = (name: FixtureName): PlanView => {
  const { now, read } = fixtures[name];
  return planView({ state: "read", read }, { now, timeZone: UTC });
};
const row = (view: PlanView, label: string) => {
  const found = view.rows.find((item) => item.label === label);
  if (!found) throw new Error(`no ${label} row`);
  return found.line;
};
const level = (view: PlanView, name: string) =>
  view.levels.find((item) => item.name === name)?.text ?? "";
const NO_CHECK = "The page does not check who is running.";

describe("on plan with a planned run-out tonight", () => {
  const view = viewOf("tonight");
  test("the verdict names the level that runs out first and when", () => {
    expect(view.stamp).toEqual({ text: "Usage read 11:40 PM", old: false });
    // Updating test expectation: a forecast time is now said as the range the read gave, not "about" its middle.
    // Fable’s own forecast assumes no reset while one is still left.
    expect(view.verdict).toBe(
      "On plan. Fable runs out Thursday between 12:10 AM and 12:30 AM if no reset is used."
    );
    expect(view.tone).toBe("calm");
  });
  test("the next sentence calls it planned and says what happens after", () => {
    // Updating test expectation: a forecast time is now said as the range the read gave, not "about" its middle.
    expect(view.sub).toBe(
      "The plan sets that for Thu 12:30 AM, inside these times. With the reset, the week is used up Thursday between 11:30 AM and 1:00 PM; after that nothing can work until it renews Tuesday at 2:00 AM."
    );
  });
  test("nothing needs the principal", () => {
    expect(view.you).toMatchObject({ text: "Nothing needs you.", need: false, link: null });
  });
  test("the plan row has the name as stored, who set it, and one link", () => {
    const plan = row(view, "Plan");
    expect(plan.text).toBe(
      "Fable first: Fable's week is used up first, then the reset, then the rest of the shared week."
    );
    // Updating test expectation: the Plan row now says what the plan aims at.
    expect(plan.detail).toBe(
      "Aims at: Fable's week 100% used by Thu 12:30 AM; the shared week 100% used by Thu 12:00 PM. Set by you today at 11:23 PM."
    );
    // Updating test expectation: the read contract now gives the plan's own link (`source.link`),
    // so the page no longer builds "/ask/ask%23101" out of the ask's id.
    expect(plan.link).toEqual({
      href: "/ask/00000000-0000-4000-8000-000000000101",
      label: "Where it was set",
    });
  });
  test("the plan row has no link when the read gives none", () => {
    expect(row(viewOf("behind"), "Plan").link).toBeNull();
  });
  test("a link that is no address of a page is left out", () => {
    const { now, read } = fixtures.tonight;
    if (!("source" in read.plan) || !read.plan.source.known) throw new Error("no source");
    const source = { ...read.plan.source.value, link: { known: true, value: "javascript:void 0" } };
    const plan = { ...read.plan, source: { known: true, value: source } } as typeof read.plan;
    const changed = planView({ state: "read", read: { ...read, plan } }, { now, timeZone: UTC });
    expect(row(changed, "Plan").link).toBeNull();
  });
  test("the pace is a number with its unit and its window", () => {
    const pace = row(view, "Pace");
    // Updating test expectation: the text ended after "9% an hour today." while the fixture's
    // plan carried no `pacePerHourNow`. The read sends one for every plan with a line, so the
    // fixture now does, and the row sets the plan's pace beside the measured one, with the shared
    // week's pace it is a pace of: the sentences a plan with a daily share already had.
    expect(pace.text).toBe(
      "Fable: 15% of its week an hour over the last hour, 9% an hour today. The shared week: 5% of the week an hour over the last hour, 2% an hour today. The plan's pace is 1.8% of the week an hour."
    );
    expect(pace.detail).toBe(
      "Fable is 92% used: empty Thu between 12:10 AM and 12:30 AM. The shared week is 61% used, at 5% of the week an hour."
    );
  });
  test("the reset row says not yet, the condition, both levels and what using it now loses", () => {
    const reset = row(view, "Reset");
    // Updating test expectation: a forecast time is now said as the range the read gave, not "about" its middle.
    expect(reset.text).toBe(
      "1 left, valid until Mar 9. Not yet: wait until Fable is 100% used, Thu between 12:10 AM and 12:30 AM."
    );
    // The shared points express the same loss in the shared week’s units.
    expect(reset.detail).toBe(
      "It sets Fable back to 0 and the shared week from 61% to 15% used. Used now, the reset would lose 8% of Fable's week (equivalent to 4% of the shared week)."
    );
  });
  test("the working row is the plan's list and says the page does not check", () => {
    const working = row(view, "Working");
    expect(working.text).toBe("North, East, South. Resting: West.");
    expect(working.detail).toBe(
      `Who the plan lets work, set by Conductor today at 11:26 PM. ${NO_CHECK}`
    );
  });
  test("each level has used, renewal and which runs out first", () => {
    expect(view.levels.map((item) => item.name)).toEqual([
      "Shared week",
      "Fable's week",
      "5-hour window",
    ]);
    expect(level(view, "Shared week")).toStartWith("61% used · renews Tue 2:00 AM");
    // Updating test expectation: a forecast time is now said as the range the read gave, not "about" its middle.
    expect(level(view, "Fable's week")).toStartWith(
      "92% used · renews Tue 2:00 AM · runs out first: empty Thu between 12:10 AM and 12:30 AM"
    );
    expect(level(view, "5-hour window")).toBe("41% used · renews Thu 1:40 AM");
  });
  test("plans so far say who set each and when", () => {
    expect(view.plans).toEqual([
      { name: "Fable first", text: "you, today at 11:23 PM" },
      { name: "Even days", text: "you, today at 11:40 AM, replaced" },
      { name: "Four at full speed", text: "you, Tuesday at 9:20 PM, replaced" },
    ]);
    expect(view.planIsSet).toBe(true);
  });
  test("two plans that read alike each say when they were recorded", () => {
    const { now, read } = rangeFixtures["plans-alike"];
    expect(planView({ state: "read", read }, { now, timeZone: UTC }).plans).toEqual([
      { name: "Full by noon", text: "you, Wednesday at 11:23 PM, recorded today at 5:50 AM" },
      {
        name: "Full by noon",
        text: "you, Wednesday at 11:23 PM, recorded Wednesday at 11:24 PM, replaced",
      },
      { name: "Even days", text: "you, Wednesday at 11:23 PM, replaced" },
    ]);
  });
});

describe("the reset is due now", () => {
  const view = viewOf("resetnow");
  test("the one thing to do comes with one link", () => {
    expect(view.verdict).toBe("On plan. Fable is empty.");
    expect(view.sub).toStartWith("That is planned. The reset is due now.");
    expect(view.you).toMatchObject({
      text: "Use the reset now.",
      need: true,
      // Updating test expectation (mt#6361): the link is the address the read gives
      // (`needsPrincipal.askLink`). It was "/ask/ask%23103", made by the page from the ask's id.
      link: {
        href: "https://cockpit.example.test/ask/00000000-0000-4000-8000-000000000103",
        label: "Where to do it",
      },
    });
  });
  test("the reset row says now and what it changes in both levels", () => {
    const reset = row(view, "Reset");
    expect(reset.text).toBe("1 left, valid until Mar 9. Now.");
    expect(reset.detail).toBe("It sets Fable back to 0 and the shared week from 64% to 14% used.");
  });
});

describe("the morning after a used reset", () => {
  const view = viewOf("after");
  test("the week's own run-out is the verdict, and it is planned", () => {
    // Updating test expectation: a forecast time is now said as the range the read gave, not "about" its middle.
    expect(view.verdict).toBe("On plan. The week is used up today between 11:55 AM and 1:00 PM.");
    // Was "That is planned."; a time inside a closed range is now said (mt#6410).
    expect(view.sub).toBe(
      "The plan sets that for 12:00 PM, inside these times. After that nothing can work until the week renews Tuesday at 2:00 AM."
    );
  });
  test("the reset row says none left, when it was used and what it changed", () => {
    const reset = row(view, "Reset");
    expect(reset.text).toBe("None left. Used today at 12:24 AM.");
    expect(reset.detail).toBe(
      "It set Fable back from 100% to 0 and the shared week from 64% to 18% used."
    );
  });
  test("a window that fills before it renews says when and for how long work pauses", () => {
    // Updating test expectation: a forecast time is now said as the range the read gave, not "about" its middle.
    expect(level(view, "5-hour window")).toBe(
      "58% used · renews 11:40 AM · used up between 10:45 AM and 10:55 AM: work pauses about 50 min until it renews"
    );
    expect(row(view, "Pace").detail).toBe(
      "The shared week is 68% used: used up between 11:55 AM and 1:00 PM."
    );
  });
});

describe("behind plan", () => {
  const view = viewOf("behind");
  test("the verdict states where the pace leads, with the plan's number", () => {
    expect(view.verdict).toBe(
      "Behind plan. At this pace about 66% of the week is used when it renews; the plan is 85%."
    );
    expect(view.sub).toBe(
      "13 to 25 of the planned 85% would go unused when the week renews Tuesday at 2:00 AM. 34% of the week is used; the plan expects 41% by now."
    );
    expect(view.tone).toBe("calm");
  });
  test("the plan row shows the kept share because this plan has one", () => {
    // Updating test expectation: the Plan row now says what the plan aims at.
    expect(row(view, "Plan").detail).toBe(
      "Aims at: the shared week 85% used by Sun 12:00 AM. 15% of the week a day; new work stops at 85% used; 15% kept for your own use. Set by you Wednesday at 11:40 AM."
    );
  });
  test("the pace row has the plan's pace, today's share, the limit and the level now", () => {
    const pace = row(view, "Pace");
    expect(pace.text).toBe(
      // Updating test expectation: the plan's pace now says of what and per what, as every
      // other percent on the page does. It read "The plan's pace is 0.6."
      "0.3% of the week an hour over the last hour, 0.3% an hour today. The plan's pace is 0.6% of the week an hour."
    );
    // Updating test expectation: the day's share and what was used now each carry their unit.
    expect(pace.detail).toBe(
      "4% of the week used, of today's share of 15% of the week: limit for today 45%, now 34%. At this pace part of today's share stays unused."
    );
  });
  test("the reset row names the condition and the level it refers to", () => {
    expect(row(view, "Reset").text).toBe(
      // Updating test expectation: was "wait until the shared week reaches the plan's stop
      // line". The read's contract of 2026-12-24 says this rule's level is the plan's stop
      // line or, without one under it, the read's own, so the row names the level.
      "1 left, valid until Mar 9. Not yet: wait until the shared week is 85% used; at this pace that does not come before the week renews."
    );
  });
  test("the You line stays calm and says how to use more", () => {
    expect(view.you).toMatchObject({
      text: "Nothing needs you.",
      detail: "Claude is below its planned usage. No change is required.",
      need: false,
    });
  });
});

describe("paused by the 5-hour window", () => {
  const view = viewOf("paused");
  test("the verdict has the time the pause ends", () => {
    expect(view.verdict).toBe("Paused until 4:10 PM.");
    // Updating test expectation: the day's share and what was used now each carry their unit.
    expect(view.sub).toBe(
      "Claude’s 5-hour allowance is used up. The weekly budget is unchanged. 9% of the week used, of today's share of 15% of the week."
    );
  });
  test("every forecast time is a range", () => {
    // Updating test expectation: the day's share and what was used now each carry their unit.
    expect(row(view, "Pace").detail).toBe(
      "9% of the week used, of today's share of 15% of the week: limit for today 45%, now 39%. At this pace today's limit is reached between 10:30 PM and 11:30 PM."
    );
    expect(level(view, "5-hour window")).toBe(
      "100% used · renews 4:10 PM · runs out first: used up now"
    );
  });
});

describe("an old reading", () => {
  const view = viewOf("stale");
  test("the stamp and the verdict say since when, with the reason", () => {
    expect(view.stamp).toEqual({ text: "Usage last read 10:05 AM", old: true });
    expect(view.verdict).toBe("Can't tell since 10:05 AM.");
    expect(view.tone).toBe("cant-tell");
    expect(view.sub).toBe(
      "No reading for 3 h 20 min: the last reading is too old. Everything below is from 10:05 AM."
    );
  });
  test("each value says the time it is from, and the renewal time stays", () => {
    const pace = row(view, "Pace");
    expect(pace.text).toBe("Unknown since 10:05 AM: the last reading is too old.");
    // Updating test expectation: the day's share and what was used now each carry their unit.
    expect(pace.detail).toBe(
      "At 10:05 AM: 3% of the week used, of today's share of 15% of the week; limit for today 45%, 33% of the week used."
    );
    expect(pace.dim).toBe(true);
    expect(row(view, "Reset").text).toBe("1 left, valid until Mar 9, as of 10:05 AM.");
    expect(level(view, "Shared week")).toBe(
      "33% used at 10:05 AM · now unknown · renews Tue 2:00 AM"
    );
    expect(level(view, "5-hour window")).toBe("unknown: the last reading is too old");
  });
});

describe("no plan", () => {
  const view = viewOf("noplan");
  test("the verdict says so, and the one thing to do is to choose one", () => {
    expect(view.verdict).toBe("No plan set.");
    expect(view.sub).toBe(
      "The last plan, Even days, has ended. Claude has no confirmed budget. At the last reading, 6% of its shared week was used. At that pace it would run out between Sat 5:00 AM and Mon 9:00 PM."
    );
    expect(view.you).toMatchObject({
      text: "Choose a weekly budget for Claude.",
      need: true,
      detail: "No direct link to this question was provided.",
      link: { href: "/asks", label: "Open questions" },
    });
    expect(view.planIsSet).toBe(false);
  });
  test("the rows say what is missing and claim no observation", () => {
    expect(row(view, "Plan").text).toBe("None. The last one, Even days, has ended.");
    expect(row(view, "Reset").text).toBe("No reset: none recorded.");
    expect(row(view, "Working")).toMatchObject({
      text: "No plan says who works.",
      detail: NO_CHECK,
    });
  });
});

describe("unknown values", () => {
  test("an unknown field is shown as unknown with its reason, never as 0", () => {
    const { now, read } = unknownFieldsFixture;
    const view = planView({ state: "read", read }, { now, timeZone: UTC });
    const pace = row(view, "Pace").detail ?? "";
    // Updating test expectation: the day's share and what was used now each carry their unit.
    expect(pace).toContain("Used of today's share of 15% of the week: unknown: no readings today.");
    expect(pace).not.toMatch(/\b0 of/);
    const reset = row(view, "Reset").text;
    expect(reset).toStartWith("Left: unknown: not recorded. Valid until Mar 9.");
    expect(reset).not.toMatch(/\b0 left/);
  });

  const cases: [PlanReading, string][] = [
    [
      { state: "cant-tell", reason: "missing-route", detail: null },
      "The plan can't be read: this cockpit doesn't offer the plan read yet. The page asks again by itself.",
    ],
    [
      { state: "cant-tell", reason: "unknown-shape", detail: "at levels" },
      "The plan can't be read: the answer has a shape this page doesn't know (at levels). The page asks again by itself.",
    ],
  ];
  test.each(cases)(
    "a reading that could not be taken is can't tell with its reason",
    (reading, sub) => {
      const view = planView(reading, { now: 0, timeZone: UTC });
      expect(view.verdict).toBe("Can't tell.");
      expect(view.sub).toBe(sub);
      expect(view.tone).toBe("cant-tell");
      expect(view.stamp).toEqual({ text: "Usage not read", old: true });
      expect(view.you.text).toBe("Can't tell whether anything needs you.");
      for (const { line } of view.rows) expect(line.text).toBe("Unknown: the plan can't be read.");
      expect(view.levels.map((item) => item.text)).toEqual(Array(3).fill("unknown"));
    }
  );
});

describe("wording", () => {
  const PRAISE_OR_BLAME = /\b(good|great|well done|bad|poor|too slow|too fast|wast|should have)\b/i;
  test.each(Object.keys(fixtures) as FixtureName[])("%s counts used and judges nothing", (name) => {
    const view = viewOf(name);
    const all = [
      view.verdict,
      view.sub,
      view.you.text,
      ...view.rows.flatMap(({ line }) => [line.text, line.detail ?? ""]),
      ...view.levels.map((item) => item.text),
    ].join(" ");
    expect(all).not.toMatch(PRAISE_OR_BLAME);
    expect(all).not.toMatch(/% (left|remaining|available)\b/);
    expect(all).not.toMatch(/\bpoints?\b/);
  });
});
