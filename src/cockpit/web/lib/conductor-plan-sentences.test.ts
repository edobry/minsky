/**
 * Tests for the sentences the plan view gives the read's newer values and states (mt#6410), each
 * with its silent counterpart. Every number, name, time and address is made up.
 */
import { describe, expect, test } from "bun:test";
import type { PaceRead } from "./conductor-plan";
import { fixtureParts } from "./conductor-plan.fixtures";
import { sentenceFixtures } from "./conductor-plan.sentences.fixtures";
import { fixtures } from "./conductor-plan.states.fixtures";
import { planView, type PlanView } from "./conductor-plan-words";
import { rangeFixtures } from "./conductor-plan.ranges.fixtures";

const UTC = "UTC";
const NO_RESET_CONDITION = "if no reset is used";
const viewOf = (read: PaceRead, now: number): PlanView =>
  planView({ state: "read", read }, { now, timeZone: UTC });

describe("the plan's time inside the forecast range", () => {
  const PLANNED = "That is planned.";
  const INSIDE = "The plan sets that for 12:00 PM, inside these times.";
  const { now, read } = rangeFixtures["full-around-target"];

  test("says the time and that it lies inside", () => {
    expect(viewOf(read, now).sub).toStartWith(INSIDE);
  });

  test("an open range, a second full target and a level at its end stay planned", () => {
    const open = rangeFixtures["full-open-range"];
    expect(viewOf(open.read, open.now).sub).toStartWith(PLANNED);
    const { plan } = read;
    if (!("targets" in plan)) throw new Error("fixture");
    const two = { ...plan, targets: [...plan.targets, ...plan.targets] };
    expect(viewOf({ ...read, plan: two }, now).sub).toStartWith(PLANNED);
    const levels = read.levels.map((level) =>
      level.level === "shared-week" && level.state === "read"
        ? { ...level, emptyAt: { state: "reached" as const } }
        : level
    );
    expect(viewOf({ ...read, levels }, now).sub).toStartWith(PLANNED);
  });
});

describe("who works when the plan is unread", () => {
  const { now, read } = fixtures.noplan;
  const working = (reading: PaceRead) =>
    viewOf(reading, now).rows.find(({ label }) => label === "Working")?.line.text;

  test.each(["not-in-plan", "no-plan", "none-recorded"])(
    "reports the unread plan with roster reason %s",
    (reason) => {
      const roster = { state: "none" as const, reason };
      expect(working({ ...read, roster, plan: { state: "unread" } })).toBe(
        "Unknown: this page does not know this part of the read."
      );
      expect(working({ ...read, roster })).toBe("No plan says who works.");
    }
  );

  test("with an unread plan, does not present a stated roster as planned", () => {
    const { roster } = fixtures.tonight.read;
    expect(working({ ...read, roster, plan: { state: "unread" } })).toBe(
      "Unknown: this page does not know this part of the read."
    );
  });
});

describe("unknown verdicts and levels", () => {
  const { now, read } = fixtures.stale;

  test("uses complete sentences for an old reading", () => {
    expect(viewOf(read, now)).toMatchObject({
      verdict: "Can't tell since 10:05 AM.",
      sub: "No reading for 3 h 20 min: the last reading is too old. Everything below is from 10:05 AM.",
    });
  });

  test("reports missing shared usage when Fable still has a reading", () => {
    const partial = sentenceFixtures["no-usage-reading"];
    const view = viewOf(partial.read, partial.now);
    expect(view).toMatchObject({
      verdict: "Can't tell.",
      sub: "The shared week's usage could not be read: the stored readings can't be read.",
    });
    expect(view.levels[1]?.text).toStartWith("92% used");
  });

  test("uses the same missing shared usage wording without any surviving readings", () => {
    const partial = sentenceFixtures["no-usage-reading"];
    const view = viewOf({ ...partial.read, levels: [] }, partial.now);
    expect(view.sub).toBe(
      "The shared week's usage could not be read: the stored readings can't be read."
    );
  });

  test("uses complete sentences when the plan has no expected level", () => {
    const view = viewOf(
      {
        ...read,
        verdict: { value: "unknown", code: "no-expected-level", reason: "plan-states-no-course" },
      },
      now
    );
    expect(view).toMatchObject({
      verdict: "Can't tell.",
      sub: "Usage can't be judged: the plan states no course. It was last read 10:05 AM.",
    });
  });

  test("an unknown level has a reason and no renewal time", () => {
    expect(viewOf(read, now).levels[2]?.text).toBe("unknown: the last reading is too old");
  });
});

describe("the run-out condition while a reset is left", () => {
  const { now, read } = fixtures.tonight;
  const onShared = { ...read, endsFirst: fixtureParts.K("shared-week" as const) };
  const fallback = {
    ...onShared,
    forecast: {
      ...read.forecast,
      measured: {
        ...read.forecast.measured,
        withReset: {
          ...read.forecast.measured.withReset,
          empty: { state: "unknown" as const, reason: "readings-too-old" },
        },
      },
    },
  };

  test("qualifies the level lines and a verdict taken from Fable's own run-out", () => {
    const view = viewOf(read, now);
    expect(view.verdict).toContain(NO_RESET_CONDITION);
    expect(view.levels[0]?.text).toContain(NO_RESET_CONDITION);
    expect(view.levels[1]?.text).toContain(NO_RESET_CONDITION);
    expect(view.levels[2]?.text).not.toContain(NO_RESET_CONDITION);
  });

  test("qualifies the shared fallback but leaves the with-reset verdict as written", () => {
    expect(viewOf(fallback, now).verdict).toContain(NO_RESET_CONDITION);
    expect(viewOf(onShared, now).verdict).not.toContain(NO_RESET_CONDITION);
  });

  test("keeps the other week's condition when its range overlaps the with-reset range", () => {
    const overlap = sentenceFixtures["shared-with-reset-overlap"];
    const view = viewOf(overlap.read, overlap.now);
    expect(view.verdict).not.toContain(NO_RESET_CONDITION);
    expect(view.sub).toContain(
      `Fable runs out Thursday between 12:10 AM and 12:30 AM ${NO_RESET_CONDITION}.`
    );
    expect(view.sub).not.toContain("both run out in these times");
  });

  test("keeps the forecasts separate when the heading names Fable's own range", () => {
    const overlap = sentenceFixtures["shared-with-reset-overlap"];
    const view = viewOf(
      { ...overlap.read, endsFirst: fixtureParts.K("fable-week" as const) },
      overlap.now
    );
    expect(view.verdict).toContain(NO_RESET_CONDITION);
    expect(view.sub).toContain(
      "With the reset, the week is used up Thursday between 12:20 AM and 12:45 AM."
    );
    expect(view.sub).not.toContain("both run out in these times");
  });

  test("omits the condition without a reset or without the forecast field", () => {
    const withoutReset = viewOf(
      { ...fallback, reset: { state: "none", reason: "no-reset-left" } },
      now
    );
    expect(withoutReset.verdict).not.toContain(NO_RESET_CONDITION);
    expect(withoutReset.levels[0]?.text).not.toContain(NO_RESET_CONDITION);

    const levels = fallback.levels.map((level) => ({ ...level, emptyAtForecast: undefined }));
    const olderRead = viewOf({ ...fallback, levels }, now);
    expect(olderRead.verdict).not.toContain(NO_RESET_CONDITION);
    expect(olderRead.levels[0]?.text).not.toContain(NO_RESET_CONDITION);
  });
});
