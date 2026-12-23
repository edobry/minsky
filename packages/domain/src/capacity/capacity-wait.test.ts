/**
 * When a waiting chat stops waiting. Pure: every level, notice, tick and instant is invented, and
 * the clock is the `now` of each look.
 */
import { describe, expect, test } from "bun:test";
import { DAY, HOUR, MINUTE } from "./fixtures";
import { LAST_READING_MAX_AGE_MS, NEARLY_FULL_ROOM_POINTS } from "./planning-balance";
import { STOPPED_TICKS } from "./plan-notices";
import {
  WAIT_EXIT,
  WAIT_FRESH_MS,
  WAIT_NOT_SHORT_BELOW,
  WAIT_IDLE_LOOKS,
  WAIT_LOOK_MS,
  WAIT_STOPPED_TICKS,
  waitLook,
  type WaitLook,
  type WaitNotice,
  type WaitOutcome,
  type WaitState,
} from "./capacity-wait";
import type { WeekLevels } from "./reset-use";
import type { SampleOutcome } from "./sampler";

const START = Date.parse("2026-12-22T20:55:00-05:00");
const RENEWAL = Date.parse("2026-12-29T02:00:00-05:00");
const READ_AT = START - 6 * MINUTE;
const FULL: WeekLevels = { at: READ_AT, renewsAt: RENEWAL, shared: 99.6, fable: 16 };
const NOT_RUNNING = "jobs-not-running";
const BACK_TEXT = "Claude capacity is back at 9:00 PM.";

const back = (triggeredAt: number, kind = "capacity-back"): WaitNotice => ({
  kind,
  text: kind === "renewed" ? "Claude week renewed Tue 2:00 AM." : BACK_TEXT,
  triggeredAt,
});
const healthy: readonly SampleOutcome[] = ["accepted", "stale", "unchanged"];

interface Over {
  readonly levels?: WeekLevels | null;
  readonly notices?: readonly WaitNotice[];
  readonly tick?: number;
  readonly claude?: readonly SampleOutcome[];
}
const lookAt = (now: number, over: Over = {}): WaitLook => ({
  now,
  outbox: { levels: over.levels === undefined ? FULL : over.levels, notices: over.notices ?? [] },
  ticks: { last: over.tick ?? 1, claude: over.claude ?? healthy },
});

/** Runs the looks in order and returns the first outcome with the number of the look it came at. */
function run(looks: readonly WaitLook[], maxMinutes: number | null = null) {
  let state: WaitState | null = null;
  for (const [i, look] of looks.entries()) {
    const step = waitLook(state, look, maxMinutes);
    if (step.outcome !== null) return { look: i + 1, ...step.outcome };
    state = step.state;
  }
  return null;
}
/** `count` looks 20 seconds apart from `from`, each made by `make`. */
const every = (count: number, make: (now: number, i: number) => WaitLook, from = START) =>
  Array.from({ length: count }, (_, i) => make(from + i * WAIT_LOOK_MS, i));
/** A first look, then looks on which a new tick comes every third time. */
const ticking = (count: number, over: Over = {}, from = START) =>
  every(count, (now, i) => lookAt(now, { ...over, tick: 1 + Math.floor(i / 3) }), from);

describe("a wait that is not needed", () => {
  test("ends at the first look when a recent reading shows room", () => {
    const levels = { ...FULL, shared: 30, fable: 20 };
    expect(run([lookAt(START, { levels })])).toEqual({
      look: 1,
      end: "not-short",
      lines: [
        "not-short",
        "Fable 20%, shared Claude week 30% at 2026-12-23T01:49Z; the week renews 2026-12-29T07:00Z.",
        "Next: ask capacity recommend before you start work.",
      ],
    });
    expect(WAIT_EXIT["not-short"]).toBe(0);
  });

  test.each([
    ["the shared week is nearly full", { ...FULL, shared: 95, fable: 3 }],
    ["Fable is nearly full", { ...FULL, shared: 40, fable: 95.2 }],
    ["the shared week is at the level recommend can call nearly full", { ...FULL, shared: 85 }],
    ["Fable is at that level", { ...FULL, shared: 20, fable: 85 }],
    ["the reading is 31 minutes old", { ...FULL, shared: 30, fable: 20, at: START - 31 * MINUTE }],
    ["no level is known", null],
  ] as const)("goes on waiting when %s", (_name, levels) => {
    expect(run(ticking(30, { levels }))).toBeNull();
  });

  test("a level that only reads lower later is not an event", () => {
    const looks = [
      lookAt(START),
      lookAt(START + WAIT_LOOK_MS, {
        levels: { ...FULL, at: START, shared: 30, fable: 2 },
        tick: 2,
      }),
    ];
    expect(run(looks)).toBeNull();
  });
});

describe("capacity that came back", () => {
  test("ends the wait at the look after the notice was filed, exit 0", () => {
    const seen = START + 5 * MINUTE;
    const looks = [lookAt(START), lookAt(START + WAIT_LOOK_MS, { notices: [back(seen)], tick: 2 })];
    expect(run(looks)).toEqual({
      look: 2,
      end: "capacity-back",
      lines: [
        "capacity-back",
        BACK_TEXT,
        "Next: ask capacity recommend before you start work. " +
          "Each waiting chat is woken by its own command; tell nobody.",
      ],
    });
    expect(WAIT_EXIT["capacity-back"]).toBe(0);
  });

  test("whatever became of the message to the owner", () => {
    // The wait reads rows of every outcome; an unsent one is the same event.
    const notice = { ...back(START + MINUTE), outcome: "over-cap" };
    expect(run([lookAt(START), lookAt(START + WAIT_LOOK_MS, { notices: [notice] })])?.end).toBe(
      "capacity-back"
    );
  });

  test("an event of before the reading the wait started from is not waited for", () => {
    const old = [back(READ_AT), back(READ_AT - DAY), back(READ_AT - HOUR, "renewed")];
    expect(run(ticking(30, { notices: old }))).toBeNull();
  });

  test("a renewed week ends it with its own word", () => {
    const looks = [
      lookAt(START),
      lookAt(START + WAIT_LOOK_MS, { notices: [back(START, "renewed")] }),
    ];
    const outcome = run(looks);
    expect(outcome?.lines.slice(0, 2)).toEqual([
      "week-renewed",
      "Claude week renewed Tue 2:00 AM.",
    ]);
    expect(WAIT_EXIT["week-renewed"]).toBe(0);
  });

  test("a wait started after the reset, before the notice, is woken by the notice", () => {
    // The levels and the notice are filed by the same check, so the old levels are still there.
    const looks = [
      lookAt(START + 6 * MINUTE),
      lookAt(START + 7 * MINUTE, { notices: [back(START + 5 * MINUTE)] }),
    ];
    expect(run(looks)?.end).toBe("capacity-back");
  });

  test("other kinds of notice end nothing", () => {
    const notices = [back(START + MINUTE, "shared-due"), back(START + MINUTE, "stopped")];
    expect(run(ticking(30, { notices }))).toBeNull();
  });

  test("14 waits over the same files all end within one look of the row", () => {
    const filed = START + 4 * MINUTE;
    const ends = Array.from({ length: 14 }, (_, chat) => {
      // Each chat started at its own second and looks every 20 seconds from then.
      const from = START + chat * 1_000;
      const outcome = run(
        every(
          30,
          (now) => lookAt(now, { notices: now >= filed ? [back(filed - MINUTE)] : [] }),
          from
        )
      );
      return outcome === null ? null : from + (outcome.look - 1) * WAIT_LOOK_MS - filed;
    });
    for (const late of ends) {
      expect(late).not.toBeNull();
      expect(late as number).toBeGreaterThanOrEqual(0);
      expect(late as number).toBeLessThan(WAIT_LOOK_MS);
    }
  });
});

describe("readings that stopped", () => {
  const failed = (count: number): SampleOutcome[] => ["accepted", ...Array(count).fill("stale")];

  test("179 failed checks in a row wait, 180 end it with exit 3", () => {
    expect(run(ticking(6, { claude: failed(WAIT_STOPPED_TICKS - 1) }))).toBeNull();
    const outcome = run(ticking(6, { claude: failed(WAIT_STOPPED_TICKS) }));
    expect(outcome).toMatchObject({ look: 1, end: "readings-stopped" });
    expect(outcome?.lines[1]).toBe(
      "Conductor stored no Claude reading on its last 180 checks. Capacity is unknown, not back."
    );
    expect(WAIT_EXIT["readings-stopped"]).toBe(3);
  });

  test("an event filed at the same look still wins: it happened", () => {
    const look = lookAt(START + WAIT_LOOK_MS, {
      claude: failed(WAIT_STOPPED_TICKS),
      notices: [back(START)],
    });
    expect(run([lookAt(START), look])?.end).toBe("capacity-back");
  });
});

describe("jobs that do not run", () => {
  /** The first look, then `idle` looks on which no new tick came. */
  const stale = (idle: number) => every(idle + 1, (now) => lookAt(now));

  test("44 looks without a new tick wait, the 45th ends it with exit 4", () => {
    expect(run(stale(WAIT_IDLE_LOOKS - 1))).toBeNull();
    expect(run(stale(WAIT_IDLE_LOOKS))).toMatchObject({
      look: WAIT_IDLE_LOOKS + 1,
      end: NOT_RUNNING,
    });
    expect(WAIT_EXIT[NOT_RUNNING]).toBe(4);
  });

  test("a new tick starts the count again", () => {
    const looks = every(3 * WAIT_IDLE_LOOKS, (now, i) =>
      lookAt(now, { tick: i < WAIT_IDLE_LOOKS - 5 ? 1 : i < 2 * WAIT_IDLE_LOOKS - 10 ? 2 : 3 })
    );
    expect(run(looks.slice(0, 2 * WAIT_IDLE_LOOKS))).toBeNull();
  });

  test("a file that cannot be read counts like no tick", () => {
    const unreadable = every(WAIT_IDLE_LOOKS + 1, (now, i) =>
      i === 0 ? lookAt(now) : { now, outbox: null, ticks: { last: i, claude: healthy } }
    );
    expect(run(unreadable)?.end).toBe(NOT_RUNNING);
    const noTicks = every(WAIT_IDLE_LOOKS, (now) => ({ ...lookAt(now), ticks: null }));
    expect(run(noTicks)).toMatchObject({ look: WAIT_IDLE_LOOKS, end: NOT_RUNNING });
  });

  test("no notices file at all ends it at once", () => {
    const look: WaitLook = { now: START, outbox: "missing", ticks: { last: 1, claude: healthy } };
    expect(run([look])).toMatchObject({ look: 1, end: NOT_RUNNING });
  });

  test("a Mac that slept nine hours is neither stopped nor idle once ticks return", () => {
    const awake = ticking(20);
    const after = ticking(60, {}, START + 9 * HOUR).map((look, i) => ({
      ...look,
      ticks: { last: 100 + Math.floor(i / 3), claude: healthy },
    }));
    expect(run([...awake, ...after])).toBeNull();
  });
});

describe("a wait that took too long", () => {
  test("ends 45 looks after --max-minutes has passed, exit 5", () => {
    const max = 30;
    const before = ticking((max * MINUTE) / WAIT_LOOK_MS);
    const since = (count: number) => ticking(count, {}, START + max * MINUTE);
    // The look at which the time is over, then 44 more.
    expect(run([...before, ...since(WAIT_IDLE_LOOKS)], max)).toBeNull();
    const outcome = run([...before, ...since(WAIT_IDLE_LOOKS + 1)], max);
    expect(outcome).toMatchObject({ end: "time-over" });
    expect(outcome?.lines[1]).toBe(
      "Waited 45 minutes and saw neither a used reset nor a renewed week. " +
        "Capacity is unknown, not back."
    );
    expect(WAIT_EXIT["time-over"]).toBe(5);
  });

  test("without a limit it waits for days", () => {
    expect(
      run(ticking(200, {}, START + 3 * DAY).map((l, i) => (i === 0 ? lookAt(START) : l)))
    ).toBeNull();
  });

  test("a renewal three hours overdue ends it, but a Mac that just woke gets its reading first", () => {
    const woke = RENEWAL + 4 * HOUR;
    const unseen = [lookAt(START), ...ticking(WAIT_IDLE_LOOKS + 1, {}, woke)];
    expect(run(unseen.slice(0, WAIT_IDLE_LOOKS + 1))).toBeNull();
    expect(run(unseen)).toMatchObject({ end: "time-over" });
    const seen = unseen.map((look, i) =>
      i < 10 ? look : lookAt(look.now, { notices: [back(woke, "renewed")], tick: 50 + i })
    );
    expect(run(seen)).toMatchObject({ look: 11, end: "week-renewed" });
  });
});

describe("what a wait may say", () => {
  const outcomes: WaitOutcome[] = [];
  test("only a stored event is called capacity that is back", () => {
    for (const look of [
      { now: START, outbox: "missing" as const, ticks: null },
      lookAt(START, { claude: Array(WAIT_STOPPED_TICKS).fill("stale") }),
    ]) {
      const { outcome } = waitLook(null, look);
      if (outcome !== null) outcomes.push(outcome);
    }
    expect(outcomes).toHaveLength(2);
    for (const { end, lines } of outcomes) {
      expect(WAIT_EXIT[end]).not.toBe(0);
      expect(lines.join(" ")).toContain("Capacity is unknown, not back.");
    }
  });
});

describe("the level below which a wait is not needed", () => {
  test("is 85, from the constants capacity recommend plans with", () => {
    // Nearly full from 94% planned use on; at most 6 points are added to a reading; 3 for a pace
    // above the assumed one.
    expect(WAIT_NOT_SHORT_BELOW).toBe(100 - NEARLY_FULL_ROOM_POINTS - 6 - 3);
    expect(WAIT_NOT_SHORT_BELOW).toBe(85);
    expect(WAIT_FRESH_MS).toBe(LAST_READING_MAX_AGE_MS);
    expect(WAIT_STOPPED_TICKS).toBe(STOPPED_TICKS);
  });

  test("just under it, with a recent reading, the wait ends at once", () => {
    const levels = { ...FULL, shared: 84.9, fable: 84.9 };
    expect(run([lookAt(START, { levels })])?.end).toBe("not-short");
    expect(run([lookAt(START, { levels: { ...levels, at: START - 29 * MINUTE } })])?.end).toBe(
      "not-short"
    );
  });
});

describe("a wait that starts before any reading is known", () => {
  const event = (triggeredAt: number) =>
    lookAt(START + 2 * WAIT_LOOK_MS, { notices: [back(triggeredAt)], tick: 3 });
  const blind = lookAt(START, { levels: null });

  test("takes its starting point from the first levels row that appears", () => {
    // The row shows the reading of 20:49. The fall read at 20:52, before the command started at
    // 20:55, is newer than that reading and is the event the chat waits for.
    const appears = lookAt(START + WAIT_LOOK_MS, { tick: 2 });
    expect(run([blind, appears, event(READ_AT + 3 * MINUTE)])?.end).toBe("capacity-back");
    // An event of before that reading is not.
    expect(run([blind, appears, event(READ_AT - MINUTE)])).toBeNull();
  });

  test("an event newer than the start of the command always counts", () => {
    // Also when the first row that appears is a reading taken after the start.
    const later = { ...FULL, at: START + 5 * MINUTE, shared: 20, fable: 2 };
    const appears = lookAt(START + WAIT_LOOK_MS, { levels: later, tick: 2 });
    expect(run([blind, appears, event(START + MINUTE)])?.end).toBe("capacity-back");
    expect(
      run([blind, lookAt(START + WAIT_LOOK_MS, { levels: null, notices: [back(START + 1)] })])?.end
    ).toBe("capacity-back");
  });

  test("with no row and no event it keeps waiting, and an older event ends nothing", () => {
    expect(
      run([blind, lookAt(START + WAIT_LOOK_MS, { levels: null, notices: [back(START - 1)] })])
    ).toBeNull();
  });

  test("a wait that started from a reading keeps it when newer rows follow", () => {
    const newer = { ...FULL, at: START + 5 * MINUTE };
    const looks = [
      lookAt(START),
      lookAt(START + WAIT_LOOK_MS, { levels: newer, tick: 2 }),
      event(START - MINUTE),
    ];
    expect(run(looks)?.end).toBe("capacity-back");
  });
});
