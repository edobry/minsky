/**
 * Which plan notices are true at a moment (mt#6091). Pure: every reading, tick, reset and instant
 * is invented and injected, and grants come from the real fold and evaluation.
 */
import { describe, expect, test } from "bun:test";
import { DAY, HOUR, MINUTE, WEEK_MINUTES } from "./fixtures";
import {
  databaseReadDue,
  decideNotices,
  newestLevels,
  fallsNeededSince,
  STOPPED_TICKS,
  type ClaudeTick,
  type NoticeInput,
} from "./plan-notices";
import {
  evaluatePromotions,
  foldPromotions,
  promotionChangeSchema,
  type GrantView,
} from "./promotions";
import type { RecentReading } from "./recent-history";
import { NEAR_LIMIT_PERCENT } from "./claude-refresh";
import { RESET_AT_PERCENT } from "./reset-strategy";
import type { SampleOutcome } from "./sampler";

const ZONE = "America/New_York";
const at = (local: string): number => Date.parse(`${local}:00-05:00`);
const OLD_RENEWAL = at("2026-12-22T02:00");
const RENEWAL = at("2026-12-29T02:00");
/** The middle of the week that ends at `RENEWAL`. */
const MIDWEEK = at("2026-12-25T12:00");
const NOTHING_RECORDED = "No reset is recorded.";
const NO_HELP = "No reset would help now.";
const RESET_KEY = "reset-due/2026-12-29T07:00Z/0";
const SHARED_KEY = "shared-due/2026-12-29T07:00Z/0";

/** Both weekly readings of one answer. */
function answer(
  observedAt: number,
  fable: number | null,
  shared: number | null,
  resetAt: number | null = RENEWAL,
  fableResetAt: number | null = resetAt
): RecentReading[] {
  const row = (scope: string, usedPercent: number | null, renews: number | null) => ({
    limitId: `weekly-${scope}`,
    scope,
    durationMinutes: WEEK_MINUTES,
    observedAt,
    receivedAt: observedAt + 1_000,
    usedPercent,
    resetAt: renews,
  });
  return [row("all", shared, resetAt), row("model:fable", fable, fableResetAt)];
}

/** Ticks a minute apart: one success, then `failed` failures. */
const ticksFrom = (
  success: number,
  failed: number,
  outcome: SampleOutcome = "stale"
): ClaudeTick[] => [
  { at: success, outcome: "accepted" },
  ...Array.from({ length: failed }, (_, i) => ({ at: success + (i + 1) * MINUTE, outcome })),
];

interface GrantOptions {
  readonly id?: string;
  readonly scope?: string;
  readonly count?: number | null;
  readonly endsAt?: string;
  readonly confirmed?: boolean;
}
function grants(...options: GrantOptions[]): readonly GrantView[] {
  const events = options.flatMap((o) => {
    const id = o.id ?? "fable-reset";
    const record = {
      action: "record",
      record: {
        id,
        provider: "anthropic",
        plan: null,
        source: "operator-observed",
        observedAt: MIDWEEK - 30 * DAY,
        timezone: "America/Los_Angeles",
        start: { exact: MIDWEEK - 30 * DAY, notBefore: null, notAfter: null },
        endsAt: o.endsAt ?? "2027-03-08T02:59:00-05:00",
        terms: {
          kind: "reset-grant",
          count: o.count === undefined ? 2 : o.count,
          resetScope: [o.scope ?? "model:fable"],
          models: null,
          surfaces: null,
        },
      },
    };
    const confirm = { action: "confirm", id, confirmedAt: MIDWEEK - DAY, availability: "shown" };
    return o.confirmed === false ? [record] : [record, confirm];
  });
  const history = events.map((raw, i) => ({
    seq: i + 1,
    appliedAt: MIDWEEK - DAY,
    change: promotionChangeSchema.parse(raw),
  }));
  return evaluatePromotions(foldPromotions(history), { now: MIDWEEK, nextRenewalAt: null }).grants;
}
const WHOLE_WEEK: GrantOptions = {
  id: "whole-week",
  scope: "all",
  count: 1,
  endsAt: "2026-12-26T02:59:00-05:00",
};

const decide = (over: Partial<NoticeInput> = {}) =>
  decideNotices({
    now: MIDWEEK,
    timeZone: ZONE,
    ticks: [],
    readings: [],
    falls: [],
    fableShare: 0.5,
    grants: [],
    ...over,
  });
/** A single answer five minutes old: its pace is unknown. */
const midweek = (fable: number, shared: number, over: Partial<NoticeInput> = {}) =>
  decide({ readings: answer(MIDWEEK - 5 * MINUTE, fable, shared), ...over });

describe("a renewed week", () => {
  const before = answer(at("2026-12-21T22:52"), 91.3, 77.2, OLD_RENEWAL);

  test("is told once, silently, and says when it was seen late", () => {
    const seen = at("2026-12-22T15:18");
    const { notices, judged, incomplete } = decide({
      now: seen + 2 * MINUTE,
      readings: [...before, ...answer(seen, 2.2, 41.7)],
    });
    expect(notices).toEqual([
      {
        key: "renewed/2026-12-29T07:00Z",
        kind: "renewed",
        text:
          "Claude week renewed Tue 2:00 AM. At 3:18 PM: Fable 2%, shared Claude week 42%. " +
          "Next renewal Tue Dec 29, 2:00 AM. Seen 13 h late: no reading until 3:18 PM.",
        ring: false,
        triggeredAt: seen,
        covers: null,
        trueUntil: null,
      },
    ]);
    expect(judged).toEqual(["stopped", "renewed", "capacity-back", "reset-due", "shared-due"]);
    expect(incomplete).toBe(false);
  });

  test("seen in time is not called late, and keeps its key while the week goes on", () => {
    const readings = [
      ...answer(OLD_RENEWAL - 10 * MINUTE, 91.3, 77.2, OLD_RENEWAL),
      ...answer(OLD_RENEWAL + 10 * MINUTE, 0.4, 0.2),
    ];
    const first = decide({ now: OLD_RENEWAL + 12 * MINUTE, readings }).notices;
    expect(first.map((n) => n.text)).toEqual([
      "Claude week renewed Tue 2:00 AM. At 2:10 AM: Fable 0%, shared Claude week 0%. " +
        "Next renewal Tue Dec 29, 2:00 AM.",
    ]);
    const later = decide({ readings: [...readings, ...answer(MIDWEEK, 40, 30)] }).notices;
    expect(later.map((n) => n.key)).toEqual(first.map((n) => n.key));
    expect(later[0]?.triggeredAt).toBe(OLD_RENEWAL + 10 * MINUTE);
  });

  test("figures over an hour old are given with their time instead of as now", () => {
    const seen = at("2026-12-22T15:18");
    const [notice] = decide({
      now: seen + 5 * HOUR,
      readings: [...before, ...answer(seen, 2.2, 41.7)],
    }).notices;
    expect(notice?.text).toContain("At 3:18 PM: Fable 2%, shared Claude week 42%.");
  });

  test("names the start of the current week, also after a week without readings", () => {
    const seen = OLD_RENEWAL + 2 * HOUR;
    const textAfter = (lastSeenRenewal: number) =>
      decide({
        now: seen,
        readings: [
          ...answer(lastSeenRenewal - HOUR, 90, 80, lastSeenRenewal),
          ...answer(seen, 1, 1),
        ],
      }).notices[0]?.text;
    expect(textAfter(OLD_RENEWAL - 7 * DAY)).toStartWith("Claude week renewed Tue 2:00 AM.");
    // A week in which the clocks change is an hour longer or shorter.
    expect(textAfter(OLD_RENEWAL - HOUR)).toStartWith("Claude week renewed Tue 1:00 AM.");
  });

  test("a new renewal time while the old week still ran is not a renewal", () => {
    const before = answer(at("2026-12-24T09:50"), 96, 70);
    const now = at("2026-12-24T10:00");
    // A used reset can clear Fable and move the renewal time as well.
    const cleared = answer(now, 0, 22, now + 7 * DAY);
    const moved = answer(now, 96, 70, RENEWAL + HOUR);
    for (const later of [cleared, moved]) {
      const { notices, judged } = decide({ now, readings: [...before, ...later] });
      expect(notices.filter((n) => n.kind === "renewed")).toEqual([]);
      expect(judged).toContain("renewed");
    }
    // The cleared week is a used reset, and that is told as such.
    const kinds = (later: RecentReading[]) =>
      decide({ now, readings: [...before, ...later] }).notices.map((n) => n.kind);
    expect(kinds(cleared)).toEqual(["capacity-back"]);
    expect(kinds(moved)).toEqual([]);
  });

  test("the first week ever read, and a week that has already ended, say nothing", () => {
    expect(midweek(50, 50).notices).toEqual([]);
    const ended = decide({ now: OLD_RENEWAL + HOUR, readings: before });
    expect(ended).toEqual({ notices: [], judged: ["stopped"], incomplete: false });
  });
});

describe("a reset that is due", () => {
  test("rings with what comes back and until when it can be used", () => {
    const { notices } = midweek(95.4, 73.6, { grants: grants({}) });
    expect(notices).toEqual([
      {
        key: RESET_KEY,
        kind: "reset-due",
        text:
          "At 11:55 AM Fable was at 95%, the shared Claude week at 74%. Time to use a Fable reset (2 left, use by " +
          "Mar 8, 2:59 AM): Fable goes to 0 and about 48 shared points come back. " +
          "Claude > Settings > Usage. Week renews Tue Dec 29, 2:00 AM.",
        ring: true,
        triggeredAt: MIDWEEK - 5 * MINUTE,
        covers: null,
        trueUntil: RENEWAL,
      },
    ]);
  });

  test("names a whole-week reset as such", () => {
    const [notice] = midweek(96, 70, { grants: grants(WHOLE_WEEK) }).notices;
    expect(notice?.text).toBe(
      "At 11:55 AM Fable was at 96%, the shared Claude week at 70%. Time to use the whole-week reset (use by " +
        "Dec 26, 2:59 AM): Fable and the shared Claude week go to 0. " +
        "Claude > Settings > Usage. Week renews Tue Dec 29, 2:00 AM."
    );
  });

  test("leaves out an unknown count and an unknown refund", () => {
    const [notice] = midweek(96, 70, {
      grants: grants({ count: null }),
      fableShare: null,
    }).notices;
    expect(notice?.text).toContain(
      "Time to use a Fable reset (use by Mar 8, 2:59 AM): Fable goes to 0. Claude > Settings"
    );
  });

  test("needs 95% and a confirmed reset", () => {
    expect(midweek(94.6, 73.6, { grants: grants({}) }).notices).toEqual([]);
    expect(midweek(95.4, 73.6).notices).toEqual([]);
    expect(midweek(95.4, 73.6, { grants: grants({ confirmed: false }) }).notices).toEqual([]);
  });

  test("is not told when the week renews before the rest is used", () => {
    const now = RENEWAL - 3 * HOUR;
    const readings = [...answer(now - 2 * HOUR, 94.6, 73), ...answer(now - 5 * MINUTE, 95.4, 73.6)];
    expect(decide({ now, readings, grants: grants({}) }).notices).toEqual([]);
  });

  describe("after a reset was used and not recorded", () => {
    /** Fable at 96%, a reset, then up to 95% again, all in one week. */
    const used = [
      ...answer(MIDWEEK - 20 * HOUR, 96, 70),
      ...answer(MIDWEEK - 19 * HOUR, 0.4, 22.1),
      ...answer(MIDWEEK - 5 * MINUTE, 95.4, 69.6),
    ];

    const falls = used.slice(0, 4);
    /** Without the notice that capacity came back, which this fall also makes. */
    const due = (over: Partial<NoticeInput>) =>
      decide(over).notices.filter((n) => n.kind !== "capacity-back");

    test("the used one is not named again", () => {
      const one = grants({ count: 1 });
      expect(due({ readings: used, falls, grants: one })).toEqual([]);
      const full = [...used.slice(0, 4), ...answer(MIDWEEK - 5 * MINUTE, 95.4, 96)];
      const notices = due({ readings: full, falls, grants: one });
      expect(notices.map((n) => n.kind)).toEqual(["shared-due"]);
      expect(notices[0]?.text).toEndWith(NO_HELP);
    });

    test("the number left does not count it", () => {
      const [notice] = due({ readings: used, falls, grants: grants({ count: 2 }) });
      expect(notice?.key).toBe("reset-due/2026-12-29T07:00Z/1");
      expect(notice?.text).toContain("Time to use a Fable reset (1 left, use by");
    });
  });

  test("is true until the week renews, or until the reset can no longer be used", () => {
    const ends = (fable: number, shared: number, over: Partial<NoticeInput> = {}) =>
      midweek(fable, shared, over).notices.map((n) => n.trueUntil);
    const soon = Date.parse(String(WHOLE_WEEK.endsAt));
    expect(ends(96, 70, { grants: grants({}) })).toEqual([RENEWAL]);
    expect(ends(96, 70, { grants: grants(WHOLE_WEEK) })).toEqual([soon]);
    expect(ends(60, 96, { grants: grants(WHOLE_WEEK) })).toEqual([soon]);
    expect(ends(60, 96)).toEqual([RENEWAL]);
  });

  test("stands for the shared week too when both are nearly full", () => {
    const { notices } = midweek(96, 96, { grants: grants({}) });
    expect(notices.map((n) => [n.key, n.covers])).toEqual([
      [RESET_KEY, SHARED_KEY],
      [SHARED_KEY, null],
    ]);
  });
});

describe("a shared week that is nearly full", () => {
  const textAt = (fable: number, over: Partial<NoticeInput>) => {
    const { notices } = midweek(fable, 95.2, over);
    expect(notices.map((n) => [n.key, n.ring])).toEqual([[SHARED_KEY, true]]);
    return notices[0]?.text;
  };

  test("says what a recorded reset would give back", () => {
    expect(textAt(60, { grants: grants({}) })).toBe(
      "At 11:55 AM the shared Claude week was at 95%, Fable at 60%. A Fable reset would give back about 30 shared " +
        "points (2 left, use by Mar 8, 2:59 AM). Claude > Settings > Usage. " +
        "Week renews Tue Dec 29, 2:00 AM."
    );
  });

  test("without a recorded reset says what stops and until when", () => {
    expect(textAt(3, {})).toBe(
      "At 11:55 AM the shared Claude week was at 95%, Fable at 3%. At 100% all Claude work stops until it renews " +
        `Tue Dec 29, 2:00 AM. ${NOTHING_RECORDED}`
    );
  });

  test("says so when the recorded reset gives back nothing", () => {
    expect(textAt(1, { grants: grants({}) })).toEndWith(NO_HELP);
  });

  test("finds the reset that helps behind one that does not", () => {
    const later = { ...WHOLE_WEEK, endsAt: "2027-03-10T02:59:00-05:00" };
    expect(textAt(1, { grants: grants({}, later) })).toContain(
      "A whole-week reset would give back about 95 shared points (use by Mar 10, 2:59 AM)."
    );
  });

  test("does not call an unconfirmed reset missing", () => {
    expect(textAt(60, { grants: grants({ confirmed: false }) })).toEndWith(
      "The recorded reset is not confirmed."
    );
  });

  test("is not told when it renews first at the recent pace, with or without a reset", () => {
    const now = RENEWAL - 2 * HOUR;
    const readings = [...answer(now - 2 * HOUR, 10, 94), ...answer(now, 12, 96)];
    expect(decide({ now, readings }).notices).toEqual([]);
    expect(decide({ now, readings, grants: grants({}) }).notices).toEqual([]);
    // A reset that is lost before the renewal counts, but only if it gives something back.
    const lapsing = grants({ endsAt: "2026-12-29T01:00:00-05:00" });
    expect(decide({ now, readings, grants: lapsing }).notices.map((n) => n.kind)).toEqual([
      "shared-due",
    ]);
    const unused = [...answer(now - 2 * HOUR, 0, 94), ...answer(now, 0, 96)];
    expect(decide({ now, readings: unused, grants: lapsing }).notices).toEqual([]);
    // Four times as far from the renewal the same pace fills it.
    const early = RENEWAL - 8 * HOUR;
    const sooner = [...answer(early - 2 * HOUR, 10, 94), ...answer(early, 12, 96)];
    expect(decide({ now: early, readings: sooner }).notices.map((n) => n.kind)).toEqual([
      "shared-due",
    ]);
  });

  test("nothing at half full, and nothing from an old reading", () => {
    expect(midweek(50, 50, { grants: grants({}) }).notices).toEqual([]);
    const old = decide({ readings: answer(MIDWEEK - 4 * HOUR, 60, 96) });
    expect(old.notices).toEqual([]);
    expect(old.judged).toEqual(["stopped", "renewed", "capacity-back"]);
  });
});

describe("readings that stopped", () => {
  const SUCCESS = at("2026-12-21T22:55");
  const last = answer(at("2026-12-21T22:52"), 91.3, 77.2, OLD_RENEWAL);
  const after = (failed: number, over: Partial<NoticeInput> = {}) =>
    decide({
      now: SUCCESS + failed * MINUTE,
      ticks: ticksFrom(SUCCESS, failed),
      readings: last,
      ...over,
    }).notices;

  test("are told at the 180th failed check, silently, once", () => {
    expect(after(STOPPED_TICKS - 1)).toEqual([]);
    const [notice, ...others] = after(STOPPED_TICKS);
    expect(others).toEqual([]);
    expect(notice).toEqual({
      key: "stopped/2026-12-22T03:55Z",
      kind: "stopped",
      text:
        "Conductor has had no Claude reading for 3 h. Last: 10:52 PM, Fable 91%, shared Claude " +
        "week 77%. The week renews Tue Dec 22, 2:00 AM and I will not see it until readings " +
        "return. Tell the Conductor chat.",
      ring: false,
      triggeredAt: SUCCESS + STOPPED_TICKS * MINUTE,
      covers: null,
      trueUntil: null,
    });
    const much = after(980);
    expect(much).toHaveLength(1);
    expect(much[0]).toMatchObject({ key: notice?.key, triggeredAt: notice?.triggeredAt });
    expect(much[0]?.text).toContain("The week renewed Tue 2:00 AM and I have not seen it.");
  });

  test("count checks and not hours, so a sleeping Mac is not a stoppage", () => {
    const awake = (failed: number) => {
      const ticks = ticksFrom(SUCCESS, failed).map((t, i) =>
        i > 60 ? { ...t, at: t.at + 9 * HOUR } : t
      );
      return after(failed, { ticks, now: SUCCESS + failed * MINUTE + 9 * HOUR });
    };
    expect(awake(STOPPED_TICKS - 1)).toEqual([]);
    expect(awake(STOPPED_TICKS).map((n) => n.kind)).toEqual(["stopped"]);
  });

  test("the normal pauses of a day are not a stoppage", () => {
    const ticks = Array.from({ length: 50 }, (_, i) => ticksFrom(SUCCESS + i * 26 * MINUTE, 25));
    expect(after(50 * 26, { ticks: ticks.flat() })).toEqual([]);
  });

  test("are told without the database, in other words", () => {
    const decision = decide({
      now: SUCCESS + STOPPED_TICKS * MINUTE,
      ticks: ticksFrom(SUCCESS, STOPPED_TICKS, "persistence-failed"),
      readings: null,
      grants: null,
    });
    expect(decision.notices.map((n) => n.text)).toEqual([
      "Conductor could not read or store a Claude reading for 3 h. Tell the Conductor chat.",
    ]);
    expect(decision.judged).toEqual(["stopped"]);
    expect(decision.incomplete).toBe(true);
  });

  test("a sampler that never worked has no event to name", () => {
    const ticks = ticksFrom(SUCCESS, 400).slice(1);
    expect(after(400, { ticks })).toEqual([]);
  });
});

describe("what cannot be read is silence and a failed check", () => {
  test("an unreadable reset history is not an empty one", () => {
    expect(midweek(60, 96, { grants: null })).toEqual({
      notices: [],
      judged: ["stopped", "renewed", "capacity-back"],
      incomplete: true,
    });
  });

  test("unreadable falls could hide a used reset", () => {
    expect(midweek(96, 70, { grants: grants({}), falls: null })).toEqual({
      notices: [],
      judged: ["stopped", "renewed", "capacity-back"],
      incomplete: true,
    });
  });

  test("an unreadable tick file leaves the other notices", () => {
    const decision = midweek(3, 96, { ticks: null });
    expect(decision.notices.map((n) => n.kind)).toEqual(["shared-due"]);
    expect(decision.judged).not.toContain("stopped");
    expect(decision.incomplete).toBe(true);
  });

  test("a newest answer without a comparable Fable week judges nothing about the week", () => {
    const good = answer(MIDWEEK - HOUR, 96, 96);
    for (const newest of [
      answer(MIDWEEK, null, 96),
      answer(MIDWEEK, 96, 96, RENEWAL, RENEWAL + DAY),
      answer(MIDWEEK, 96, 96).slice(0, 1),
    ]) {
      const decision = decide({ readings: [...good, ...newest] });
      expect(decision).toEqual({ notices: [], judged: ["stopped"], incomplete: true });
    }
  });

  test("an unused allowance without a renewal time is normal", () => {
    const fresh = decide({ readings: answer(MIDWEEK, 0, 96, RENEWAL, null) });
    expect(fresh.notices.map((n) => n.kind)).toEqual(["shared-due"]);
    expect(decide({ readings: answer(MIDWEEK, 0, 0, null) }).incomplete).toBe(false);
  });
});

test("the falls are needed only while a week is nearly full and a reset counts", () => {
  const since = (used: number, age: number, ...options: GrantOptions[]) =>
    fallsNeededSince(answer(MIDWEEK - age, used, 40), grants(...options), MIDWEEK);
  expect(since(95, HOUR, {})).toBe(MIDWEEK - DAY);
  expect(since(94.9, HOUR, {})).toBeNull();
  expect(since(95, 4 * HOUR, {})).toBeNull();
  expect(since(95, HOUR)).toBeNull();
});

test("times are written in the given zone", () => {
  const texts = (timeZone: string) => midweek(3, 96, { timeZone }).notices.map((n) => n.text);
  expect(texts(ZONE)[0]).toContain("Tue Dec 29, 2:00 AM");
  expect(texts("America/Los_Angeles")[0]).toContain("Mon Dec 28, 11:00 PM");
});

describe("capacity that is back", () => {
  const FULL = at("2026-12-22T20:49");
  const LOW = at("2026-12-22T21:00");
  const BACK_KEY = "back/2026-12-23T02:00Z";
  const full = answer(FULL, 16.2, 99.6);
  const backs = (readings: RecentReading[], now = LOW + MINUTE) =>
    decide({ now, readings }).notices.filter((n) => n.kind === "capacity-back");

  test("is read from two answers, with no reset recorded and no falls read", () => {
    const { notices, judged } = decide({
      now: LOW + MINUTE,
      readings: [...full, ...answer(LOW, 1.2, 0.6)],
    });
    expect(notices).toEqual([
      {
        key: BACK_KEY,
        kind: "capacity-back",
        text:
          "Claude capacity is back at 9:00 PM. Fable 16% to 1%, shared Claude week 100% to 1%: " +
          "99 shared points back. Good until the week renews Tue Dec 29, 2:00 AM. " +
          "Waiting chats are woken; you need not tell anyone.",
        ring: false,
        triggeredAt: LOW,
        covers: null,
        trueUntil: RENEWAL,
      },
    ]);
    expect(judged).toContain("capacity-back");
  });

  test("the same fall after the renewal time has passed is the renewed week only", () => {
    const old = answer(at("2026-12-21T22:50"), 16.2, 99.6, OLD_RENEWAL);
    const { notices } = decide({
      now: at("2026-12-22T02:11"),
      readings: [...old, ...answer(at("2026-12-22T02:10"), 1.2, 0.6)],
    });
    expect(notices.map((n) => n.kind)).toEqual(["renewed"]);
  });

  test.each([
    ["a fall of two points", [16.2, 99.6], [16.2, 97.6], 0],
    ["a Fable reset that leaves the shared week nearly full", [8, 99.9], [0, 95.9], 0],
    ["a fall of Fable alone", [99, 60], [0.4, 10.5], 1],
    ["a fall of the shared week while Fable was hardly used", [3, 99], [1, 40], 1],
    ["a fall of the shared week while Fable stays in use", [30, 99], [28, 40], 0],
  ] as const)("%s", (_name, [fable, shared], [fableAfter, sharedAfter], count) => {
    const readings = [...answer(FULL, fable, shared), ...answer(LOW, fableAfter, sharedAfter)];
    expect(backs(readings)).toHaveLength(count);
  });

  test("two falls in one week are two events", () => {
    const second = at("2026-12-22T23:40");
    const readings = [
      ...full,
      ...answer(LOW, 1.2, 0.6),
      ...answer(second - 10 * MINUTE, 9, 97),
      ...answer(second, 0.3, 0.4),
    ];
    expect(backs(readings, second + MINUTE).map((n) => n.key)).toEqual([
      BACK_KEY,
      "back/2026-12-23T04:40Z",
    ]);
  });

  test("keeps its key while the week goes on, and ends with the week", () => {
    const readings = [...full, ...answer(LOW, 1.2, 0.6), ...answer(MIDWEEK - MINUTE, 20, 30)];
    expect(backs(readings, MIDWEEK).map((n) => n.key)).toEqual([BACK_KEY]);
    expect(backs(readings, RENEWAL + MINUTE)).toEqual([]);
  });

  test("a crossing of 95% after a fall has a key of its own, so it is told again", () => {
    const again = at("2026-12-24T10:00");
    const { notices } = decide({
      now: again + MINUTE,
      readings: [...full, ...answer(LOW, 1.2, 0.6), ...answer(again, 20, 95.3)],
    });
    expect(notices.filter((n) => n.ring).map((n) => n.key)).toEqual([
      "shared-due/2026-12-29T07:00Z/1",
    ]);
    // With no fall the key is the one sent before this was built.
    expect(midweek(3, 95.3).notices.map((n) => n.key)).toEqual([SHARED_KEY]);
  });

  test("a fall of the week before is not counted into this week's keys", () => {
    const old = [
      ...answer(at("2026-12-20T10:00"), 16, 99.6, OLD_RENEWAL),
      ...answer(at("2026-12-20T10:10"), 1, 0.6, OLD_RENEWAL),
    ];
    const { notices } = midweek(3, 95.3, {
      readings: [...old, ...answer(MIDWEEK - 5 * MINUTE, 3, 95.3)],
    });
    expect(notices.filter((n) => n.ring).map((n) => n.key)).toEqual([SHARED_KEY]);
    expect(notices.filter((n) => n.kind === "capacity-back")).toEqual([]);
  });
});

describe("every text with levels says when they were read", () => {
  // Read at 11:50 PM, decided two hours later, on the next day: a message read late must not
  // pass old levels off as current.
  const read = at("2026-12-24T23:50");
  const late = (fable: number, shared: number, over: Partial<NoticeInput> = {}) =>
    decide({ now: read + 2 * HOUR, readings: answer(read, fable, shared), ...over }).notices[0]
      ?.text;

  test("the shared week, with the weekday when that was not today", () => {
    expect(late(13, 97)).toBe(
      "At Thu 11:50 PM the shared Claude week was at 97%, Fable at 13%. At 100% all Claude work " +
        `stops until it renews Tue Dec 29, 2:00 AM. ${NOTHING_RECORDED}`
    );
  });

  test("a reset that is due", () => {
    expect(late(96, 70, { grants: grants({}) })).toStartWith(
      "At Thu 11:50 PM Fable was at 96%, the shared Claude week at 70%. Time to use a Fable reset"
    );
  });

  test("a renewed week, also when the reading is minutes old", () => {
    const old = answer(at("2026-12-21T22:40"), 91.3, 77.2, OLD_RENEWAL);
    const seen = at("2026-12-22T02:10");
    const text = (now: number) =>
      decide({ now, readings: [...old, ...answer(seen, 0, 0)] }).notices[0]?.text;
    expect(text(seen + MINUTE)).toContain(" At 2:10 AM: Fable 0%, shared Claude week 0%.");
    expect(text(seen + 23 * HOUR)).toContain(" At Tue 2:10 AM: Fable 0%, shared Claude week 0%.");
  });
});

describe("when the check that runs every minute reads the database", () => {
  const READ = MIDWEEK;
  const tick = (atMs: number, outcome: SampleOutcome = "accepted"): ClaudeTick => ({
    at: atMs,
    outcome,
  });

  test("never read before, or a read from the future: it reads", () => {
    expect(databaseReadDue([], null, READ)).toBe(true);
    expect(databaseReadDue([], READ + MINUTE, READ)).toBe(true);
  });

  test("no reading stored since a read two minutes ago: no connection", () => {
    const quiet = [
      tick(READ - 10 * MINUTE),
      tick(READ + MINUTE, "unchanged"),
      tick(READ + 2 * MINUTE, "stale"),
    ];
    expect(databaseReadDue(quiet, READ, READ + 2 * MINUTE)).toBe(false);
    expect(databaseReadDue(null, READ, READ + 2 * MINUTE)).toBe(false);
  });

  test("a reading stored since: it reads, also when the tick began just before the last read", () => {
    expect(databaseReadDue([tick(READ + MINUTE)], READ, READ + 2 * MINUTE)).toBe(true);
    expect(databaseReadDue([tick(READ - 30_000)], READ, READ + MINUTE)).toBe(true);
    expect(databaseReadDue([tick(READ - 30_000)], READ + MINUTE, READ + 2 * MINUTE)).toBe(false);
  });

  test("a read five minutes old: it reads whatever the ticks say", () => {
    expect(databaseReadDue([], READ, READ + 5 * MINUTE - 1)).toBe(false);
    expect(databaseReadDue([], READ, READ + 5 * MINUTE)).toBe(true);
    expect(databaseReadDue(null, READ, READ + 5 * MINUTE)).toBe(true);
  });

  test("the newest levels are those of the newest complete answer", () => {
    const readings = [...answer(READ - HOUR, 16.2, 99.6), ...answer(READ, 1.2, 0.6)];
    expect(newestLevels(readings, READ + MINUTE)).toEqual({
      at: READ,
      renewsAt: RENEWAL,
      shared: 0.6,
      fable: 1.2,
    });
    expect(newestLevels(readings, READ - MINUTE)?.shared).toBe(99.6);
    expect(newestLevels([], READ)).toBeNull();
  });
});

describe("a second ring needs a second crossing", () => {
  const first = at("2026-12-23T10:00");
  const ringing = (readings: RecentReading[], over: Partial<NoticeInput> = {}) =>
    decide({ now: MIDWEEK, readings, ...over })
      .notices.filter((n) => n.ring)
      .map((n) => n.key);

  test("a Fable fall that leaves the shared week nearly full keeps the key of the shared week", () => {
    // Fable 50 to 2 is a fall, but the shared week never went under 95%: nothing new to tell.
    const readings = [
      ...answer(first, 50, 97),
      ...answer(first + 10 * MINUTE, 2, 96),
      ...answer(MIDWEEK - 5 * MINUTE, 3, 96.5),
    ];
    expect(ringing(readings)).toEqual([SHARED_KEY]);
  });

  test("a fall of the shared week from under 95% is no crossing either", () => {
    const readings = [
      ...answer(first, 3, 80),
      ...answer(first + 10 * MINUTE, 1, 10),
      ...answer(MIDWEEK - 5 * MINUTE, 3, 95.3),
    ];
    expect(ringing(readings)).toEqual([SHARED_KEY]);
  });

  test("each notice counts the falls of its own level", () => {
    // The shared week was cleared from 99%, Fable from 20%: only the shared week crossed again.
    const readings = [
      ...answer(first, 20, 99),
      ...answer(first + 10 * MINUTE, 0.5, 0.6),
      ...answer(MIDWEEK - 5 * MINUTE, 96, 95.3),
    ];
    expect(ringing(readings, { grants: grants({}) })).toEqual([
      RESET_KEY,
      "shared-due/2026-12-29T07:00Z/1",
    ]);
  });

  test("the checker's level near the limit is the level of these notices", () => {
    expect(NEAR_LIMIT_PERCENT).toBe(RESET_AT_PERCENT);
  });
});
