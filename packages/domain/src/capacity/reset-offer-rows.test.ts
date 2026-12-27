/**
 * Tests for the titles of offers on the usage page. Every title here is made up: no row with an
 * offer has been seen on the real page.
 */
import { describe, expect, test } from "bun:test";
import { isButtonLabel, parseOfferTitle, rowTitle } from "./reset-offer-rows";

const WEEKLY = "Weekly limit reset";
const FABLE_WEEKLY = `Fable ${WEEKLY.toLowerCase()}`;
const ONE_WEEK = { model: null, count: 1 };

describe("parseOfferTitle", () => {
  test.each([
    [WEEKLY, null, 1],
    ["Weekly reset", null, 1],
    [`All models ${WEEKLY}`, null, 1],
    ["Weekly usage limit reset", null, 1],
    [FABLE_WEEKLY, "fable", 1],
    ["Claude Opus 5 limit reset", "opus", 1],
    ["Fable 5.2 weekly reset", "fable", 1],
    [`1 ${WEEKLY}`, null, 1],
    [`2 ${WEEKLY}s`, null, 2],
    [`2 × ${FABLE_WEEKLY} · `, "fable", 2],
    ["3x Sonnet resets", "sonnet", 3],
    [`${WEEKLY} × 2`, null, 2],
    ["Haiku weekly reset · 4 available", "haiku", 4],
  ])("%s", (title, model, count) => {
    expect(parseOfferTitle(title)).toEqual({ model, count });
  });

  test.each([
    // A model with no name here is not the whole week, wherever its name stands.
    "Mythos weekly limit reset",
    "Weekly Mythos limit reset",
    // More than one, with the count missing or in a form with no rule.
    `${WEEKLY}s`,
    `${WEEKLY}s (2)`,
    `Two ${WEEKLY}s`,
    // The 2 may be the model's version or the count.
    "Fable 2 weekly limit resets",
    `2 ${WEEKLY}s × 3`,
    `0 ${WEEKLY}s`,
    `21 ${WEEKLY}s`,
    "Fable and Opus reset",
    "Session limit reset",
    "5-hour limit reset",
    `${WEEKLY} used`,
    `No ${WEEKLY}`,
    "Limit reset",
    "Weekly limit",
    "",
  ])("'%s' has no rule, so it is not a title", (title) => {
    expect(parseOfferTitle(title)).toBeNull();
  });
});

describe("rowTitle", () => {
  test("the title is above the expiry or beside it, not both and not missing", () => {
    expect(rowTitle(ONE_WEEK, "")).toEqual(ONE_WEEK);
    expect(rowTitle(ONE_WEEK, " · ")).toEqual(ONE_WEEK);
    expect(rowTitle(null, `${WEEKLY} · `)).toEqual(ONE_WEEK);
    expect(rowTitle(ONE_WEEK, `${FABLE_WEEKLY} · `)).toBeNull();
    expect(rowTitle(ONE_WEEK, "Offer ")).toBeNull();
    expect(rowTitle(null, "")).toBeNull();
  });
});

describe("isButtonLabel", () => {
  test.each(["Use reset", "Use", "Redeem", "Use this reset now", "Reset", "Reset now"])(
    "'%s' is read past",
    (line) => {
      expect(isButtonLabel(line)).toBe(true);
    }
  );

  test.each(["Apply to Fable only", "Use 2 resets", "Used Dec 22", "Claim expired", "Reset used"])(
    "'%s' says more than a button, so it is not read past",
    (line) => {
      expect(isButtonLabel(line)).toBe(false);
    }
  );
});
