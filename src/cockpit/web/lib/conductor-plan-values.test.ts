/**
 * Tests for how the plan view takes the values added to the pace read with mt#6361: the plan's
 * pace per hour, the verdict's code for an old reading, the ready link of the ask, what using the
 * reset now gives up, and which forecast a level's run-out belongs to. Every number, name, time
 * and address is made up.
 */
import { describe, expect, test } from "bun:test";
import { checkPaceRead, type PaceRead } from "./conductor-plan";
import { planView, type PlanView } from "./conductor-plan-words";
import { edgeFixtures } from "./conductor-plan.edge.fixtures";
import { rangeFixtures } from "./conductor-plan.ranges.fixtures";
import { fixtures, unknownFieldsFixture } from "./conductor-plan.states.fixtures";

const UTC = "UTC";
const LOST = "is lost";
const SHARED_UNUSED = "of the shared week not yet used";
const PLAN_PACE = "The plan's pace is";
const USE_RESET = "Use the reset now.";
const LINK_LABEL = "Where to do it";
const TOO_OLD = "readings-too-old";
const WITHOUT_RESET = "without-reset";
const RESET_ROW = "Reset";
const PACE_ROW = "Pace";
const NO_VERDICT = "unknown";
const SHORT_ID = "ask#103";
const SHARE_UNKNOWN = "levels-or-share-unknown";
/** The ask of the fixture of a reset that is due, by its uuid. */
const ASK = "00000000-0000-4000-8000-000000000103";
const K = <T>(value: T) => ({ known: true as const, value });
const U = (reason: string) => ({ known: false as const, reason });
/** The one thing to do in that fixture, with the link given and the ask as the plan names it. */
const pressReset = (askLink: unknown, ask = ASK) => ({
  state: "item",
  item: "press-reset",
  ask: K(ask),
  askLink,
});

const viewOf = (read: PaceRead, now: number): PlanView =>
  planView({ state: "read", read }, { now, timeZone: UTC });
const row = (view: PlanView, label: string) => {
  const found = view.rows.find((item) => item.label === label);
  if (!found) throw new Error(`no ${label} row`);
  return found.line;
};
/** An answer as it comes over the wire, after the page's own check. */
const checked = (body: unknown, now: number) => {
  const reading = checkPaceRead(body);
  if (reading.state !== "read") throw new Error(`no reading: ${reading.reason}`);
  return { read: reading.read, view: planView(reading, { now, timeZone: UTC }) };
};

describe("the plan's pace per hour", () => {
  const { now, read } = fixtures.behind;
  const { plan } = read;
  if (plan.state !== "active") throw new Error("the fixture has no active plan");
  const paceText = (pacePerHourNow: unknown) =>
    row(viewOf({ ...read, plan: { ...plan, pacePerHourNow } as PaceRead["plan"] }, now), PACE_ROW)
      .text;

  test("is the read's own number, not the daily share divided by the page", () => {
    // The fixture's daily share of 15 would make 0.6 an hour; the read says 0.4.
    expect(plan.dailySharePoints).toEqual(K(15));
    expect(paceText(K(0.4))).toEndWith(`${PLAN_PACE} 0.4% of the week an hour.`);
  });

  test("is left out when the read gives none", () => {
    expect(paceText(U("plan-not-begun"))).not.toContain(PLAN_PACE);
    expect(paceText(undefined)).not.toContain(PLAN_PACE);
  });
});

describe("an old reading is told by the verdict's code", () => {
  const { now, read } = fixtures.stale;
  const stampOf = (verdict: unknown) =>
    viewOf({ ...read, verdict: verdict as PaceRead["verdict"] }, now).stamp;

  test("the code alone marks the reading old, whatever the reason says", () => {
    const verdict = { value: NO_VERDICT, code: "reading-old", reason: "a-reason-not-known-yet" };
    expect(stampOf(verdict)).toMatchObject({ old: true });
  });

  test("the reason alone does not", () => {
    const verdict = { value: NO_VERDICT, code: "no-reading", reason: TOO_OLD };
    expect(stampOf(verdict)).toMatchObject({ old: false });
    expect(stampOf({ value: NO_VERDICT, reason: TOO_OLD })).toMatchObject({ old: false });
  });
});

describe("the link of the one thing to do", () => {
  const { now, read } = fixtures.resetnow;
  const ADDRESS = "https://cockpit.example.test/ask/00000000-0000-4000-8000-000000000199";
  /** The ask's page in this cockpit: a path, with no host in it. */
  const OWN = { href: `/ask/${ASK}`, label: LINK_LABEL };
  const youOf = (askLink: unknown, ask?: string) =>
    viewOf({ ...read, needsPrincipal: pressReset(askLink, ask) as PaceRead["needsPrincipal"] }, now)
      .you;

  test("is the address the read gives", () => {
    expect(youOf(K(ADDRESS))).toMatchObject({
      text: USE_RESET,
      need: true,
      link: { href: ADDRESS, label: LINK_LABEL },
    });
  });

  // Updating test expectation: with no link origin configured the line stood without a link
  // (`link: null`). When the read names the ask by its uuid the page now links the ask's page in
  // this cockpit, as it did before the read gave an address: a link it can build is not dropped.
  test("with no address from the read, an ask named by its uuid is linked inside this cockpit", () => {
    expect(youOf(U("no-link-configured"))).toMatchObject({
      text: USE_RESET,
      need: true,
      link: OWN,
    });
    expect(youOf(undefined).link).toEqual(OWN);
  });

  test("a short id is only a label: the page makes no address from it", () => {
    expect(youOf(U("needs-the-ask-uuid"), SHORT_ID).link).toBeNull();
    expect(youOf(undefined, SHORT_ID).link).toBeNull();
  });

  test("a value that is not an address is not made into a link", () => {
    expect(youOf(K("javascript:void 0")).link).toBeNull();
  });
});

describe("what using the reset now gives up", () => {
  const { now, read } = fixtures.tonight;
  const { reset } = read;
  if (reset.state === "none") throw new Error("the fixture has no reset");
  /** The fixture's reset clears Fable's week. */
  const detailOf = (lostIfUsedNow: unknown, clears: unknown = reset.clears) =>
    row(
      viewOf({ ...read, reset: { ...reset, clears, lostIfUsedNow } as PaceRead["reset"] }, now),
      RESET_ROW
    ).detail ?? "";
  const WHOLE_WEEK = K("whole-week");

  test("is the read's own numbers, not the page's arithmetic from the levels", () => {
    // From the fixture's levels the page used to work out 8 and 4.
    const detail = detailOf({ fablePoints: K(30), sharedPoints: K(12) });
    expect(detail).toEndWith(
      `Used now, the 30% of Fable's week not yet used ${LOST} (12% of the shared week).`
    );
  });

  test("with the shared points unknown only Fable's part is said", () => {
    const detail = detailOf({ fablePoints: K(30), sharedPoints: U(SHARE_UNKNOWN) });
    expect(detail).toEndWith(`Used now, the 30% of Fable's week not yet used ${LOST}.`);
  });

  test("with nothing given up, or nothing known, the sentence is left out", () => {
    const none = U("no-reset-left");
    expect(detailOf({ fablePoints: K(0), sharedPoints: K(0) })).not.toContain(LOST);
    expect(detailOf({ fablePoints: none, sharedPoints: none })).not.toContain(LOST);
    expect(detailOf(undefined)).not.toContain(LOST);
  });

  test("a whole-week reset: the shared week's own points, not set equal to Fable's", () => {
    // Fable's 78 points are 39 of the shared week at the share, not the 68 the shared week loses.
    const detail = detailOf({ fablePoints: K(78), sharedPoints: K(68) }, WHOLE_WEEK);
    expect(detail).toEndWith(`Used now, the 68% ${SHARED_UNUSED} ${LOST}.`);
    expect(detail).not.toContain("Fable's week");
  });

  test("a whole-week reset with Fable's week full still says what the shared week gives up", () => {
    const detail = detailOf({ fablePoints: K(0), sharedPoints: K(60) }, WHOLE_WEEK);
    expect(detail).toEndWith(`Used now, the 60% ${SHARED_UNUSED} ${LOST}.`);
  });

  test("a whole-week reset with nothing known or given up, and a reset of unknown kind: nothing is said", () => {
    const fable = K(78);
    expect(
      detailOf({ fablePoints: fable, sharedPoints: U(SHARE_UNKNOWN) }, WHOLE_WEEK)
    ).not.toContain(LOST);
    expect(detailOf({ fablePoints: fable, sharedPoints: K(0) }, WHOLE_WEEK)).not.toContain(LOST);
    expect(detailOf({ fablePoints: fable, sharedPoints: K(39) }, U("kind-unknown"))).not.toContain(
      LOST
    );
  });
});

describe("an added field in a shape this page does not know", () => {
  const { now, read } = fixtures.tonight;
  const whole = checked(read, now);
  const unreadOf = (change: Record<string, unknown>) => checked({ ...read, ...change }, now);

  test("the reading as it is checks in every part", () => {
    expect(whole.read.unread ?? []).toEqual([]);
  });

  test("makes the reset unknown, and the other rows read as before", () => {
    const { read: changed, view } = unreadOf({ reset: { ...read.reset, lostIfUsedNow: "soon" } });
    expect(changed.unread).toEqual(["reset"]);
    expect(row(view, PACE_ROW)).toEqual(row(whole.view, PACE_ROW));
    expect(row(view, "Plan")).toEqual(row(whole.view, "Plan"));
  });

  test("makes the plan unknown, and the reset row reads as before", () => {
    const { read: changed, view } = unreadOf({ plan: { ...read.plan, pacePerHourNow: "fast" } });
    expect(changed.unread).toEqual(["plan"]);
    expect(row(view, RESET_ROW)).toEqual(row(whole.view, RESET_ROW));
  });

  test("makes what needs the principal unknown, and the verdict reads as before", () => {
    const { read: changed, view } = unreadOf({ needsPrincipal: pressReset(7) });
    expect(changed.unread).toEqual(["needsPrincipal"]);
    expect(view.verdict).toBe(whole.view.verdict);
  });

  test("makes the verdict can't tell, and the rows read as before", () => {
    const verdict = { value: NO_VERDICT, code: 5, reason: TOO_OLD };
    const { read: changed, view } = unreadOf({ verdict });
    expect(changed.unread).toEqual(["verdict"]);
    expect(view.verdict).toBe("Can't tell.");
    expect(row(view, RESET_ROW)).toEqual(row(whole.view, RESET_ROW));
  });

  test("makes that level unknown, and a level with a forecast it knows is read", () => {
    const [shared, ...others] = read.levels;
    const levels = [{ ...shared, emptyAtForecast: "a-forecast-not-known-yet" }, ...others];
    expect(unreadOf({ levels }).read.unread).toEqual(["levels"]);
    const known = read.levels.map((level) => ({ ...level, emptyAtForecast: WITHOUT_RESET }));
    const { read: changed } = unreadOf({ levels: known });
    expect(changed.unread ?? []).toEqual([]);
    expect(changed.levels[0]).toMatchObject({ emptyAtForecast: WITHOUT_RESET });
  });
});

describe("the invented readings carry every field the read sends", () => {
  /**
   * The fields added with mt#6361 that a reading lacks. The read never leaves one out, so a
   * reading without one is not an answer the read gives, and a test on it shows nothing of the
   * page as it meets the read.
   */
  const lacking = ({ levels, plan, verdict, reset, needsPrincipal }: PaceRead): string[] => [
    ...levels.flatMap((level) =>
      level.state === "read" && level.emptyAtForecast === undefined
        ? [`${level.level}.emptyAtForecast`]
        : []
    ),
    ...("name" in plan && plan.pacePerHourNow === undefined ? ["plan.pacePerHourNow"] : []),
    ...(verdict.value === NO_VERDICT && verdict.code === undefined ? ["verdict.code"] : []),
    ...(reset.state !== "none" && reset.lostIfUsedNow === undefined ? ["reset.lostIfUsedNow"] : []),
    ...(needsPrincipal.state === "item" && needsPrincipal.askLink === undefined
      ? ["needsPrincipal.askLink"]
      : []),
    // The read gives an address only for an ask named by its uuid.
    ...(needsPrincipal.state === "item" &&
    needsPrincipal.askLink?.known &&
    needsPrincipal.ask.known &&
    needsPrincipal.ask.value.startsWith("ask#")
      ? ["needsPrincipal.askLink of a short id"]
      : []),
  ];
  const readings = [
    ...Object.entries(fixtures),
    ...Object.entries(edgeFixtures),
    ...Object.entries(rangeFixtures),
    ["unknown-fields", unknownFieldsFixture] as const,
  ];

  for (const [name, { read }] of readings) {
    test(name, () => {
      expect(lacking(read)).toEqual([]);
    });
  }
});
