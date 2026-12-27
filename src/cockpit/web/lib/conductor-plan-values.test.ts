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
import { sentenceFixtures } from "./conductor-plan.sentences.fixtures";
import { fixtures, unknownFieldsFixture } from "./conductor-plan.states.fixtures";

const UTC = "UTC";
const USED_NOW = "Used now";
const PLAN_PACE_UNKNOWN = "The plan's pace can't be given";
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
const pressReset = (askLink: unknown, ask: unknown = K(ASK)) => ({
  state: "item",
  item: "press-reset",
  ask,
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

  test.each([
    ["plan-not-begun", "the plan has not begun"],
    ["plan-states-no-start-level", "the plan states no level to start from"],
  ])("explains why pace is unknown for %s", (reason, words) => {
    expect(paceText(U(reason))).toEndWith(`${PLAN_PACE_UNKNOWN}: ${words}.`);
  });

  test("explains missing plan pace when the measured levels are unreadable", () => {
    const withoutLevels = { ...read, levels: [] };
    const planWithGap = { ...plan, pacePerHourNow: U("plan-not-begun") };

    const view = viewOf({ ...withoutLevels, plan: planWithGap }, now);

    expect(row(view, PACE_ROW).text).toEndWith(`${PLAN_PACE_UNKNOWN}: the plan has not begun.`);
    expect(row(viewOf(withoutLevels, now), PACE_ROW).text).not.toContain(PLAN_PACE);
  });

  test("omits the plan's pace when absent or inapplicable", () => {
    for (const field of [undefined, U("not-in-plan")]) {
      expect(paceText(field)).not.toContain(PLAN_PACE);
      expect(paceText(field)).not.toContain(PLAN_PACE_UNKNOWN);
    }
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
  const youOf = (askLink: unknown, ask?: unknown) =>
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

  const OPEN_QUESTIONS = { href: "/asks", label: "Open questions" };

  test("shows the short id and links to the open questions", () => {
    expect(youOf(U("needs-the-ask-uuid"), K(SHORT_ID))).toMatchObject({
      detail: SHORT_ID,
      link: OPEN_QUESTIONS,
    });
    expect(youOf(undefined, K(SHORT_ID)).link).toEqual(OPEN_QUESTIONS);
  });

  test("uses the local ask link when the given address is invalid", () => {
    expect(youOf(K("javascript:void 0")).link).toEqual(OWN);
    expect(youOf(K("//")).link).toEqual(OWN);
  });

  test("says when the plan does not name a question and links the list", () => {
    expect(youOf(undefined, U("no-ask"))).toMatchObject({
      detail: "No direct link to this question was provided.",
      link: OPEN_QUESTIONS,
    });
  });
});

describe("what using the reset now gives up", () => {
  const { now, read } = fixtures.tonight;
  const { reset } = read;
  if (reset.state === "none") throw new Error("the fixture has no reset");
  const FABLE_ONLY = K("fable" as const);
  const WHOLE_WEEK = K("whole-week" as const);
  const NONE = K(0);
  const FABLE_LOSS = K(30);
  const SHARED_LOSS = K(12);
  const UNKNOWN = U(SHARE_UNKNOWN);
  const INAPPLICABLE = U("no-reset-left");
  const LOSS_UNKNOWN = "What a reset used now would lose is unknown";
  const detailOf = (
    lostIfUsedNow: typeof reset.lostIfUsedNow,
    clears: typeof reset.clears = FABLE_ONLY,
    state: typeof reset.state = reset.state
  ) =>
    row(viewOf({ ...read, reset: { ...reset, state, clears, lostIfUsedNow } }, now), RESET_ROW)
      .detail ?? "";

  test("a Fable reset gives one loss and its equivalent, using the read's numbers", () => {
    const detail = detailOf({ fablePoints: FABLE_LOSS, sharedPoints: SHARED_LOSS });
    expect(detail).toEndWith(
      "Used now, the reset would lose 30% of Fable's week (equivalent to 12% of the shared week)."
    );
  });

  test("a whole-week reset gives both losses, including when it is due now", () => {
    const detail = detailOf(
      { fablePoints: FABLE_LOSS, sharedPoints: SHARED_LOSS },
      WHOLE_WEEK,
      "now"
    );
    expect(detail).toEndWith(
      "Used now, 12% of the shared week and 30% of Fable's week not yet used are lost."
    );
  });

  test.each([FABLE_ONLY, WHOLE_WEEK])("omits zero and inapplicable losses for %j", (clears) => {
    for (const points of [NONE, INAPPLICABLE]) {
      const detail = detailOf({ fablePoints: points, sharedPoints: points }, clears);
      expect(detail).not.toContain(USED_NOW);
      expect(detail).not.toContain(LOSS_UNKNOWN);
    }
    expect(detailOf(undefined, clears)).not.toContain(USED_NOW);
  });

  test.each([FABLE_ONLY, WHOLE_WEEK])("explains a gap in both amounts for %j", (clears) => {
    expect(detailOf({ fablePoints: UNKNOWN, sharedPoints: UNKNOWN }, clears)).toEndWith(
      `${LOSS_UNKNOWN}: the levels or their share of the week are unknown.`
    );
  });

  test.each([FABLE_ONLY, WHOLE_WEEK])(
    "reports the known Fable part and the shared gap for %j",
    (clears) => {
      const detail = detailOf({ fablePoints: FABLE_LOSS, sharedPoints: UNKNOWN }, clears);
      expect(detail).toContain("30% of Fable's week");
      expect(detail).toEndWith(
        "The loss in shared-week points is unknown: the levels or their share of the week are unknown."
      );
    }
  );

  test.each([FABLE_ONLY, WHOLE_WEEK])(
    "reports the known shared part and the Fable gap for %j",
    (clears) => {
      const detail = detailOf({ fablePoints: UNKNOWN, sharedPoints: SHARED_LOSS }, clears);
      expect(detail).toContain("12% of the shared week");
      expect(detail).toEndWith(
        "The loss in Fable points is unknown: the levels or their share of the week are unknown."
      );
    }
  );

  test("names only the shared week when Fable's week is full", () => {
    expect(detailOf({ fablePoints: NONE, sharedPoints: SHARED_LOSS }, WHOLE_WEEK)).toEndWith(
      "Used now, 12% of the shared week not yet used is lost."
    );
  });

  test("names only Fable when the shared-week loss is zero", () => {
    expect(detailOf({ fablePoints: FABLE_LOSS, sharedPoints: NONE }, WHOLE_WEEK)).toEndWith(
      "Used now, 30% of Fable's week not yet used is lost."
    );
  });

  test("names only Fable when the shared equivalent is zero", () => {
    expect(detailOf({ fablePoints: FABLE_LOSS, sharedPoints: NONE })).toEndWith(
      "Used now, the reset would lose 30% of Fable's week."
    );
  });

  test("does not omit known amounts when the read gives no reset kind", () => {
    const detail = detailOf(
      { fablePoints: FABLE_LOSS, sharedPoints: SHARED_LOSS },
      U("kind-unknown")
    );
    expect(detail).toEndWith(
      "Used now, the loss is 30% of Fable's week and 12% in shared-week points."
    );
  });

  test("omits loss when there is no available reset", () => {
    expect(
      detailOf({ fablePoints: FABLE_LOSS, sharedPoints: SHARED_LOSS }, FABLE_ONLY, "missed")
    ).not.toContain(USED_NOW);
    if (reset.state !== "not-yet") throw new Error("fixture");
    const view = viewOf({ ...read, reset: { ...reset, left: K(0) } }, now);
    expect(row(view, RESET_ROW).detail).not.toContain(USED_NOW);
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
    ...Object.entries(sentenceFixtures),
    ["unknown-fields", unknownFieldsFixture] as const,
  ];

  for (const [name, { read }] of readings) {
    test(name, () => {
      expect(lacking(read)).toEqual([]);
    });
  }
});
