/** Invented readings for the plan view's loss, pace and open-question sentences. */
import type { PaceRead } from "./conductor-plan";
import { fixtureParts as p, type Fixture } from "./conductor-plan.fixtures";
import { fixtures } from "./conductor-plan.states.fixtures";

const { now, read } = fixtures.tonight;
const { reset, plan } = read;
if (reset.state === "none" || plan.state !== "active") throw new Error("incomplete fixture");

const withChange = (change: Partial<PaceRead>): Fixture => ({ now, read: { ...read, ...change } });
const NO_LINK = p.U("needs-the-ask-uuid");
const NO_AMOUNT = p.U("levels-or-share-unknown");
const wholeWeek = {
  ...reset,
  clears: p.K("whole-week" as const),
  givesBackNow: p.K(61),
  sharedPercentAfter: p.K(0),
};
const bothLosses = { fablePoints: p.K(8), sharedPoints: p.K(39) };
const NO_READINGS = "readings-unknown";
const sharedWithoutReset = p.range(p.at(2, 0, 5), p.at(2, 0, 15));
const sharedWithReset = p.range(p.at(2, 0, 20), p.at(2, 0, 45));

export const sentenceFixtures = {
  "whole-week-loss": withChange({
    reset: { ...wholeWeek, lostIfUsedNow: bothLosses },
  }),
  "partial-reset-loss": withChange({
    reset: {
      ...reset,
      sharedPercentAfter: NO_AMOUNT,
      lostIfUsedNow: { ...bothLosses, sharedPoints: NO_AMOUNT },
    },
  }),
  "unknown-reset-loss": withChange({
    reset: { ...wholeWeek, lostIfUsedNow: { fablePoints: NO_AMOUNT, sharedPoints: NO_AMOUNT } },
  }),
  "plan-not-begun": withChange({
    verdict: { value: "unknown", code: "no-expected-level", reason: "plan-not-begun" },
    plan: { ...plan, pacePerHourNow: p.U("plan-not-begun") },
  }),
  "plan-no-start-level": withChange({
    plan: { ...plan, pacePerHourNow: p.U("plan-states-no-start-level") },
  }),
  "question-short-id": {
    ...fixtures.resetnow,
    read: {
      ...fixtures.resetnow.read,
      needsPrincipal: { state: "item", item: "press-reset", ask: p.K("ask#41"), askLink: NO_LINK },
    },
  },
  "no-usage-reading": withChange({
    verdict: { value: "unknown", code: "no-reading", reason: NO_READINGS },
    levels: read.levels.map((level) =>
      level.level === "shared-week"
        ? { level: level.level, state: "unknown", reason: NO_READINGS }
        : level
    ),
  }),
  "shared-with-reset-overlap": withChange({
    endsFirst: p.K("shared-week"),
    levels: read.levels.map((level) =>
      level.level === "shared-week" && level.state === "read"
        ? { ...level, emptyAt: sharedWithoutReset }
        : level
    ),
    forecast: {
      ...read.forecast,
      measured: {
        ...read.forecast.measured,
        withoutReset: p.scenario(sharedWithoutReset),
        withReset: p.scenario(sharedWithReset),
      },
    },
  }),
  "shared-run-out-fallback": withChange({
    endsFirst: p.K("shared-week"),
    forecast: {
      ...read.forecast,
      measured: {
        ...read.forecast.measured,
        withReset: p.scenario(p.notKnown("too-few-readings")),
      },
    },
  }),
} satisfies Record<string, Fixture>;
