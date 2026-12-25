/**
 * Tests for reading unused limit resets from the text of the usage page. Every page text here
 * is made up: no balance, account or date of a real account.
 */
import { describe, expect, test } from "bun:test";
import {
  MAX_PAGE_CHARS,
  RESET_OFFER_STALE_AFTER_MS,
  USAGE_PAGE_SOURCE,
  parsePageDate,
  parseUsagePage,
  readResetOffers,
  reportResetOffers,
  resetOfferReadingSchema,
  storedResetOffers,
  usesBetween,
  type KnownResetOffers,
  type ResetOfferSource,
} from "./reset-offer-reading";

const NOW = Date.parse("2026-12-24T05:00:00Z");
const HOUR = 3_600_000;
const WEEK = { kind: "week" } as const;
const FABLE = { kind: "model", model: "fable" } as const;
const FABLE_DAY = "2027-03-08";
const HEADING = "Limit resets";
const EMPTY_LINE = "No resets right now";
const WEEKLY_ROW = "Weekly limit reset";
const FABLE_ROW = "Fable weekly limit reset";
const EXPIRES_DEC_30 = "Expires Dec 30, 2026";
const EXPIRES_MAR_8 = "Expires Mar 8, 2027";
const UNRECOGNIZED = "unrecognized-layout";
const LAST_LINE = "Available for any task.";

/** A made-up usage page with the given lines under the heading. */
const page = (section: readonly string[], tail: readonly string[] = ["Usage credits"]): string =>
  [
    "Settings",
    "Usage",
    "Your usage",
    "This week",
    "Resets Tuesday 2:00 AM",
    "37%",
    HEADING,
    ...section,
    ...tail,
    LAST_LINE,
  ].join("\n");
/** The same page, cut off right after the part. */
const cutPage = (section: readonly string[]): string =>
  page(section, []).replace(`\n${LAST_LINE}`, "");

const TWO_OFFERS = page([
  WEEKLY_ROW,
  EXPIRES_DEC_30,
  "Use reset",
  FABLE_ROW,
  EXPIRES_MAR_8,
  "Use reset",
]);
const NONE = page([EMPTY_LINE, "When you get one, it shows up here with its expiry date."]);

const known = (readAt: number, offers: KnownResetOffers["offers"]): KnownResetOffers => ({
  kind: "known",
  readAt,
  source: USAGE_PAGE_SOURCE,
  offers,
});

describe("parseUsagePage", () => {
  test("two offers: each with its scope and its expiry", () => {
    expect(parseUsagePage(TWO_OFFERS, NOW)).toEqual(
      known(NOW, [
        { scope: WEEK, expiresOn: "2026-12-30" },
        { scope: FABLE, expiresOn: FABLE_DAY },
      ])
    );
  });

  test("the page's line for no resets is a known zero, not unknown", () => {
    expect(parseUsagePage(NONE, NOW)).toEqual(known(NOW, []));
  });

  test("a known zero does not need the lines after the part", () => {
    expect(parseUsagePage(cutPage([EMPTY_LINE]), NOW)).toEqual(known(NOW, []));
  });

  test("one row that counts two offers, and a model version that is not a count", () => {
    const counted = parseUsagePage(page(["2 × Fable weekly limit reset · Expires Mar 8"]), NOW);
    expect(counted).toEqual(
      known(NOW, [
        { scope: FABLE, expiresOn: FABLE_DAY },
        { scope: FABLE, expiresOn: FABLE_DAY },
      ])
    );
    const versioned = parseUsagePage(page(["Fable 5.2 weekly reset", "Use by March 8th"]), NOW);
    expect(versioned).toEqual(known(NOW, [{ scope: FABLE, expiresOn: FABLE_DAY }]));
  });

  test.each([
    ["in front of the title", ["2 weekly limit resets", EXPIRES_MAR_8], WEEK],
    ["in front of a model's title", ["2 Fable weekly limit resets", EXPIRES_MAR_8], FABLE],
    ["after the title", ["Weekly limit reset × 2", EXPIRES_MAR_8], WEEK],
  ])("a count %s is that many offers, not one", (_name, section, scope) => {
    expect(parseUsagePage(page(section), NOW)).toEqual(
      known(NOW, [
        { scope, expiresOn: FABLE_DAY },
        { scope, expiresOn: FABLE_DAY },
      ])
    );
  });

  test("a time of day after the expiry date is read past", () => {
    const timed = parseUsagePage(page([WEEKLY_ROW, "Expires Dec 30, 2026 at 11:59 PM"]), NOW);
    expect(timed).toEqual(known(NOW, [{ scope: WEEK, expiresOn: "2026-12-30" }]));
  });

  test.each([
    ["a scope it has no name for", ["Session limit reset", EXPIRES_DEC_30]],
    ["two models in one row", ["Fable and Opus reset", EXPIRES_DEC_30]],
    ["an offer without a scope", ["Limit reset", EXPIRES_DEC_30]],
    ["an expiry it cannot read", [WEEKLY_ROW, "Expires in 3 days"]],
    ["an offer that already expired", [WEEKLY_ROW, "Expired Dec 20"]],
    ["text after the last offer", [WEEKLY_ROW, EXPIRES_DEC_30, "Terms apply"]],
    ["the empty line beside an offer", [EMPTY_LINE, WEEKLY_ROW]],
    ["nothing under the heading", []],
    // A count the title states in a form with no rule here is not a count of one.
    ["a count in brackets", ["Weekly limit resets (2)", EXPIRES_MAR_8]],
    ["a count in words", ["Two weekly limit resets", EXPIRES_MAR_8]],
    ["more than one, with no count", ["Weekly limit resets", EXPIRES_MAR_8]],
    // A model with no name here has "weekly" in its title too, and is not the whole week.
    ["a model it has no name for", ["Mythos weekly limit reset", EXPIRES_MAR_8]],
    // Every line between two offers has to be understood, or a row is lost or miscounted.
    ["an offer with no expiry", [WEEKLY_ROW, "No expiry", FABLE_ROW, EXPIRES_MAR_8]],
    ["an expired offer above another", [WEEKLY_ROW, "Expired Dec 20", FABLE_ROW, EXPIRES_MAR_8]],
    ["an offer marked as used", [WEEKLY_ROW, "Used Dec 22", EXPIRES_DEC_30]],
    ["two titles for one expiry", [WEEKLY_ROW, FABLE_ROW, EXPIRES_MAR_8]],
    ["a title above the expiry and one beside it", [WEEKLY_ROW, `${FABLE_ROW} · ${EXPIRES_MAR_8}`]],
    ["text after the expiry date", [WEEKLY_ROW, `${EXPIRES_DEC_30} · Used`]],
    ["a date no word calls the expiry", [WEEKLY_ROW, "Dec 30, 2026"]],
    ["a button label that says more", [WEEKLY_ROW, "Apply to Fable only", EXPIRES_DEC_30]],
    ["the empty line with more on it", [`${EMPTY_LINE}, 2 on the way`]],
  ])("%s is unknown, never a guess", (_name, section) => {
    expect(parseUsagePage(page(section), NOW)).toEqual({
      kind: "unknown",
      readAt: NOW,
      source: USAGE_PAGE_SOURCE,
      reason: UNRECOGNIZED,
    });
  });

  test("a list with nothing known after it may be cut off, so it has no count", () => {
    expect(parseUsagePage(cutPage([WEEKLY_ROW, EXPIRES_DEC_30]), NOW)).toMatchObject({
      kind: "unknown",
      reason: UNRECOGNIZED,
    });
  });

  test("the reasons a page cannot be read", () => {
    const reasonOf = (text: string) => parseUsagePage(text, NOW);
    expect(reasonOf("Welcome back\nLog in to Claude\nContinue with Google")).toMatchObject({
      reason: "signed-out",
    });
    expect(reasonOf("Settings\nUsage\nYour usage")).toMatchObject({ reason: "section-missing" });
    expect(reasonOf(`${NONE}\n${HEADING}\n${EMPTY_LINE}`)).toMatchObject({ reason: UNRECOGNIZED });
    expect(reasonOf("x".repeat(MAX_PAGE_CHARS + 1))).toMatchObject({ reason: "too-large" });
  });

  test("every reading passes the stored schema", () => {
    for (const text of [TWO_OFFERS, NONE, "Log in"]) {
      const reading = parseUsagePage(text, NOW);
      expect(resetOfferReadingSchema.parse(reading)).toEqual(reading);
    }
    expect(resetOfferReadingSchema.safeParse({ ...known(NOW, []), note: "typed" }).success).toBe(
      false
    );
  });
});

describe("parsePageDate", () => {
  test.each([
    ["Dec 30, 2026", "2026-12-30"],
    ["Tue, Dec 30 at 11:59 PM", "2026-12-30"],
    ["8 March 2027", FABLE_DAY],
    [FABLE_DAY, FABLE_DAY],
    // No year: the next such day after the reading.
    ["Mar 8", FABLE_DAY],
    ["Dec 23", "2026-12-23"],
    ["Dec 20", "2027-12-20"],
  ])("%s", (text, day) => {
    expect(parsePageDate(text, NOW)).toBe(day);
  });

  test.each(["Feb 30, 2027", "in 3 days", "tomorrow", "May 2027", ""])("%s is no date", (text) => {
    expect(parsePageDate(text, NOW)).toBeNull();
  });
});

describe("readResetOffers", () => {
  test("a source that cannot be reached gives unknown with the reason", async () => {
    const source: ResetOfferSource = {
      name: USAGE_PAGE_SOURCE,
      text: async () => {
        throw new Error("net::ERR_INTERNET_DISCONNECTED");
      },
    };
    expect(await readResetOffers(source, NOW)).toEqual({
      kind: "unknown",
      readAt: NOW,
      source: USAGE_PAGE_SOURCE,
      reason: "unreachable",
    });
  });

  test("it fails instead of clicking when the offers sit behind a control", async () => {
    const touched: string[] = [];
    const activate = (control: string) => () => {
      touched.push(control);
      throw new Error(`the reader activated ${control}`);
    };
    // A page with controls. Only `name` and `text` may be used; anything else fails the test.
    const pageWithControls = {
      name: USAGE_PAGE_SOURCE,
      text: async () => page(["Show 2 resets"]),
      click: activate("click"),
      submit: activate("submit"),
      press: activate("press"),
      follow: activate("follow"),
    };
    const guarded = new Proxy(pageWithControls, {
      get(target, property, receiver) {
        if (property !== "name" && property !== "text") {
          touched.push(String(property));
          throw new Error(`the reader used ${String(property)}`);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    const reading = await readResetOffers(guarded, NOW);

    expect(touched).toEqual([]);
    expect(reading).toMatchObject({ kind: "unknown", reason: "interaction-required" });
  });

  test("the labels of buttons beside an offer are read past", async () => {
    const source = { name: USAGE_PAGE_SOURCE, text: async () => TWO_OFFERS };
    const reading = await readResetOffers(source, NOW);
    expect(reading.kind === "known" && reading.offers.length).toBe(2);
  });
});

describe("usesBetween", () => {
  const oneFable = [{ scope: FABLE, expiresOn: FABLE_DAY }];

  test("a count of 1 and then 0 is one use, with the window between the readings", () => {
    expect(usesBetween(known(NOW - 2 * HOUR, oneFable), known(NOW, []))).toEqual([
      { scope: FABLE, count: 1, cause: "used", after: NOW - 2 * HOUR, before: NOW },
    ]);
  });

  test("an offer whose last day may have ended in the window is not called used", () => {
    const first = known(NOW - 30 * HOUR, [{ scope: WEEK, expiresOn: "2026-12-23" }, ...oneFable]);
    expect(usesBetween(first, known(NOW, oneFable))).toEqual([
      { scope: WEEK, count: 1, cause: "expired-or-used", after: NOW - 30 * HOUR, before: NOW },
    ]);
  });

  test("no drop, no record", () => {
    expect(usesBetween(known(NOW - HOUR, oneFable), known(NOW, oneFable))).toEqual([]);
    expect(usesBetween(known(NOW - HOUR, []), known(NOW, oneFable))).toEqual([]);
    // The same moment twice is not a window.
    expect(usesBetween(known(NOW, oneFable), known(NOW, []))).toEqual([]);
  });
});

describe("reportResetOffers", () => {
  const one = known(NOW - HOUR, [{ scope: FABLE, expiresOn: FABLE_DAY }]);

  test("a reading inside the limit is current and carries its age", () => {
    const report = reportResetOffers({ latest: one, lastKnown: one, uses: [] }, NOW);
    expect(report).toMatchObject({
      status: "current",
      staleAfterMs: RESET_OFFER_STALE_AFTER_MS,
      reading: { readAt: NOW - HOUR, ageMs: HOUR, stale: false, count: 1 },
      lastAttempt: null,
    });
    expect(report.explanation).toBe(`1 unused: fable until ${FABLE_DAY}, read 1 h ago.`);
  });

  test("a known zero is reported as zero", () => {
    const zero = known(NOW - 60_000, []);
    const report = reportResetOffers({ latest: zero, lastKnown: zero, uses: [] }, NOW);
    expect(report).toMatchObject({ status: "current", reading: { count: 0, offers: [] } });
    expect(report.explanation).toBe("No unused resets, read 1 min ago.");
  });

  test("a reading older than the limit is stale, not current", () => {
    const at = NOW + RESET_OFFER_STALE_AFTER_MS;
    const report = reportResetOffers({ latest: one, lastKnown: one, uses: [] }, at);
    expect(report.status).toBe("stale");
    expect(report.reading).toMatchObject({ stale: true, ageMs: RESET_OFFER_STALE_AFTER_MS + HOUR });
    expect(report.explanation.startsWith("Stale, not current:")).toBe(true);
  });

  test("a reading dated ahead of the clock is not current", () => {
    const ahead = known(NOW + HOUR, []);
    expect(reportResetOffers({ latest: ahead, lastKnown: ahead, uses: [] }, NOW).status).toBe(
      "stale"
    );
  });

  test("a failed read is unknown with its reason, and the earlier reading keeps its age", () => {
    const failed = {
      kind: "unknown",
      readAt: NOW - 60_000,
      source: USAGE_PAGE_SOURCE,
      reason: "signed-out",
    } as const;
    const report = reportResetOffers({ latest: failed, lastKnown: one, uses: [] }, NOW);
    expect(report).toMatchObject({
      status: "unknown",
      lastAttempt: { reason: "signed-out", ageMs: 60_000 },
      reading: { readAt: NOW - HOUR, ageMs: HOUR, count: 1 },
    });
    expect(report.explanation).toContain("the last read failed (signed-out)");
    expect(report.explanation).toContain("read 1 h ago");
  });

  test("an offer past its last day is listed as expired and not counted", () => {
    const old = known(NOW - HOUR, [
      { scope: WEEK, expiresOn: "2026-12-20" },
      { scope: FABLE, expiresOn: FABLE_DAY },
    ]);
    const report = reportResetOffers({ latest: old, lastKnown: old, uses: [] }, NOW);
    expect(report.reading?.count).toBe(1);
    expect(report.reading?.offers.map((o) => o.expired)).toEqual([true, false]);
  });

  test("never read, and a store that cannot be opened, are not zero", async () => {
    const never = reportResetOffers({ latest: null, lastKnown: null, uses: [] }, NOW);
    expect(never).toMatchObject({ status: "never-read", reading: null });
    const failing = async () => {
      throw new Error("/a/private/path");
    };
    const unavailable = await storedResetOffers(failing, "0123456789abcdef", NOW);
    expect(unavailable).toMatchObject({ status: "unavailable", reading: null });
    expect(unavailable.explanation).not.toContain("private");
  });
});
