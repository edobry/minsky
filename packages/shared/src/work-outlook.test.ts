import { describe, expect, test } from "bun:test";
import { LAST_READING_MAX_AGE_MS } from "./constants";
import {
  parseRouteTiming,
  workOutlook,
  type RouteTiming,
  type WorkInput,
} from "@minsky/shared/work-outlook";

const hour = 3_600_000;
const now = 42 * 24 * hour;
const shortReset = now + 4 * hour;
const weeklyReset = now + 5 * 24 * hour;
const firstLimit = now + 2 * hour;
const fiveHours = 300;
const week = 10_080;
const code = "codex";
const claude = "claude";
const gemini = "gemini";
const available = "available";
const empty = "empty";
const low = "low";
const unknown = "unknown";
const runsOut = "runs-out";
const onPace = "on-pace";
const usedUp = "used-up";

type Window = RouteTiming["windows"][number];

function weekly(change: Partial<Window> = {}): Window {
  return {
    kind: runsOut,
    observedAt: now - 30_000,
    durationMinutes: week,
    resetAt: weeklyReset,
    runsOutAt: now + 36 * hour,
    ...change,
  };
}

function short(change: Partial<Window> = {}): Window {
  return weekly({
    durationMinutes: fiveHours,
    resetAt: shortReset,
    runsOutAt: firstLimit,
    ...change,
  });
}

function timing(...windows: Window[]): RouteTiming {
  return { route: code, assessedAt: now, windows };
}

const codex = (...windows: Window[]): WorkInput => ({
  route: code,
  state: available,
  timing: timing(...windows),
});

const one = (input: WorkInput, at = now) =>
  workOutlook([input], at).lanes.find((l) => l.route === input.route);

describe("the combined work outlook", () => {
  test("answers for supported work and shows alternatives without adding their clocks", () => {
    const active = codex(weekly(), short());
    const backup: WorkInput = { route: gemini, state: available };
    const result = workOutlook(
      [backup, { route: claude, state: low }, active, { route: "other", state: unknown }],
      now
    );
    expect(result.primary).toBe(code);
    expect(result.alternatives).toEqual([gemini]);
    expect(result.lanes.find((l) => l.route === code)).toEqual({
      route: code,
      state: available,
      kind: runsOut,
      until: firstLimit,
      resetAt: shortReset,
      durationMinutes: fiveHours,
    });
    expect(result.lanes.find((l) => l.route === backup.route)).toMatchObject({
      kind: unknown,
      until: null,
    });
    expect(result.lanes).toHaveLength(4);
  });

  test("ranks longer supported time first without rearranging the display or guessing an unknown time", () => {
    const first = codex(weekly({ runsOutAt: now + hour }));
    const longer: WorkInput = {
      route: claude,
      state: available,
      timing: { ...timing(weekly({ runsOutAt: now + 24 * hour })), route: claude },
    };
    const untimed: WorkInput = { route: gemini, state: available };
    for (const inputs of [
      [first, longer, untimed],
      [untimed, longer, first],
    ]) {
      const result = workOutlook(inputs, now);
      expect(result.primary).toBe(claude);
      expect(result.alternatives).toEqual([code, gemini]);
      expect(result.lanes.map((l) => l.route)).toEqual([code, claude, gemini, "other"]);
    }
    const equal = codex(weekly({ runsOutAt: now + 24 * hour }));
    expect(workOutlook([longer, equal], now).primary).toBe(code);
    expect(workOutlook([longer, codex(weekly())], now).primary).toBe(code);
  });

  test("applies shared and model limits of equal duration in either order", () => {
    const shared = short({ scope: "shared", kind: usedUp, runsOutAt: null });
    const model = short({ scope: "model" });
    for (const rows of [
      [model, shared],
      [shared, model],
    ]) {
      expect(parseRouteTiming(timing(...rows))?.windows).toEqual(rows);
      expect(one(codex(...rows))).toMatchObject({
        state: empty,
        kind: usedUp,
        resetAt: shortReset,
      });
      expect(workOutlook([codex(...rows)], now).primary).toBeNull();
    }
    const earlier = short({ scope: "shared", runsOutAt: now + hour });
    expect(one(codex(earlier, model))?.until).toBe(now + hour);
    expect(one(codex(earlier, { ...model, kind: usedUp, runsOutAt: null }))?.state).toBe(empty);
    expect(one(codex(short(), model))?.until).toBe(firstLimit);
  });

  test("a contradictory, duplicated or unsupported scope cannot imply spare capacity", () => {
    const stopped = short({ scope: "shared", kind: usedUp, runsOutAt: null });
    for (const duplicate of [short(), short({ scope: "shared" })]) {
      expect(parseRouteTiming(timing(duplicate, stopped))).toBeNull();
      expect(workOutlook([codex(duplicate, stopped)], now).primary).toBeNull();
    }
    const model = short({ scope: "model" });
    expect(parseRouteTiming(timing(model, model))).toBeNull();
    expect(
      parseRouteTiming({ ...timing(), windows: [{ ...model, scope: "unverified" }] })
    ).toBeNull();
    expect(workOutlook([{ route: code, state: available, timing: null }], now).primary).toBe(code);
  });

  test("simultaneous constraints pick exhaustion first, then the shorter window, in either order", () => {
    const early = short();
    const long = weekly({ runsOutAt: firstLimit });
    const same = weekly({ kind: onPace, runsOutAt: null, resetAt: firstLimit });
    for (const peer of [long, same]) {
      for (const pair of [
        [peer, early],
        [early, peer],
      ]) {
        expect(one(codex(...pair))).toMatchObject({
          kind: runsOut,
          until: firstLimit,
          durationMinutes: fiveHours,
        });
      }
    }
  });

  test("a misleading route or invalid time cannot turn an unknown meter into a prediction", () => {
    expect(workOutlook([], now).primary).toBeNull();
    expect(workOutlook([codex(weekly())], Number.NaN).primary).toBeNull();
    expect(
      workOutlook([{ route: gemini, state: available }], 8_640_000_000_000_001).primary
    ).toBeNull();
    expect(one({ ...codex(weekly()), route: "other", state: unknown })).toMatchObject({
      kind: unknown,
      until: null,
      state: unknown,
    });
  });

  test("an earlier renewal limits how far a longer forecast can promise continuation", () => {
    const renews = short({ kind: onPace, runsOutAt: null });
    for (const windows of [
      [weekly(), renews],
      [renews, weekly()],
    ]) {
      expect(one(codex(...windows))).toMatchObject({
        kind: onPace,
        until: shortReset,
        durationMinutes: fiveHours,
      });
    }
  });

  test("a shorter unknown prevents a whole-week prediction but preserves current room", () => {
    const input = codex(weekly(), short({ kind: unknown, resetAt: null, runsOutAt: null }));
    expect(one(input)).toMatchObject({ kind: unknown, until: null, state: available });
    expect(workOutlook([input], now).primary).toBe(code);
    expect(one({ route: code, state: available })).toMatchObject({ kind: unknown, until: null });
  });

  test("an exhausted window blocks even when another window is unknown", () => {
    const ended = short({ kind: usedUp, runsOutAt: null });
    const stopped = codex(weekly({ kind: unknown, runsOutAt: null }), ended);
    const other: WorkInput = { route: claude, state: available };
    expect(one(stopped)).toMatchObject({
      kind: usedUp,
      state: empty,
      until: null,
      resetAt: shortReset,
    });
    expect(workOutlook([stopped, other], now)).toMatchObject({ primary: claude, alternatives: [] });
    expect(one(stopped, shortReset)).toMatchObject({ kind: unknown, state: unknown, until: null });
  });

  test("a prediction that has already passed is neither exhaustion nor spare room", () => {
    const input = codex(short(), weekly());
    expect(one(input, firstLimit)).toMatchObject({ kind: unknown, until: null, state: unknown });
  });

  test("a projection cannot turn a hold, low balance or unconfirmed source into an allocation", () => {
    for (const state of ["held", low, unknown, empty] as const) {
      const input = { ...codex(weekly()), state };
      expect(workOutlook([input], now).primary).toBeNull();
    }
  });

  test("held, empty and unknown routes show no duration while low balances can", () => {
    for (const state of ["held", empty, unknown] as const) {
      const input = { ...codex(short()), state };
      expect(one(input)).toMatchObject({ state, kind: unknown, until: null });
      expect(one(input, firstLimit)).toMatchObject({ state, kind: unknown, until: null });
    }
    expect(one({ ...codex(short()), state: low })).toMatchObject({
      state: low,
      kind: runsOut,
      until: firstLimit,
    });
  });

  test("an aged measurement cannot displace current room on a different route", () => {
    const prior = weekly({ observedAt: now - LAST_READING_MAX_AGE_MS });
    const active: WorkInput = { route: gemini, state: available };
    const inputs = [codex(prior), active];
    expect(workOutlook(inputs, now).primary).toBe(code);
    expect(workOutlook(inputs, now + 1)).toMatchObject({ primary: active.route, alternatives: [] });
  });

  test("no forecast spans more than the reported period", () => {
    const impossible = short({ kind: onPace, resetAt: weeklyReset, runsOutAt: null });
    expect(one(codex(impossible, weekly()))).toMatchObject({
      state: available,
      kind: unknown,
      until: null,
    });
  });

  test("exhausted windows stay binding until the last renewal in either order", () => {
    const ended = short({ kind: usedUp, runsOutAt: null });
    const later = weekly({ kind: usedUp, runsOutAt: null });
    const same = { ...later, resetAt: shortReset };
    for (const windows of [
      [ended, later],
      [later, ended],
    ]) {
      expect(one(codex(...windows), shortReset)).toMatchObject({
        state: empty,
        kind: usedUp,
        resetAt: weeklyReset,
      });
      expect(one(codex(...windows), weeklyReset)).toMatchObject({ state: unknown, until: null });
    }
    for (const windows of [
      [same, ended],
      [ended, same],
    ]) {
      expect(one(codex(...windows))).toMatchObject({
        kind: usedUp,
        resetAt: shortReset,
        durationMinutes: fiveHours,
      });
    }
  });

  test("holds an exhausted route without publishing an impossible renewal time", () => {
    const impossible = short({ kind: usedUp, resetAt: weeklyReset, runsOutAt: null });
    const end = weekly({ kind: usedUp, resetAt: shortReset, runsOutAt: null });
    for (const input of [codex(impossible), codex(end, impossible), codex(impossible, end)]) {
      expect(one(input)).toMatchObject({ state: empty, kind: usedUp, until: null, resetAt: null });
      expect(workOutlook([input], now).primary).toBeNull();
    }
  });

  test("an estimate cannot combine different observations into one frame", () => {
    const later = short({ observedAt: now });
    expect(parseRouteTiming(timing(weekly(), later))).toBeNull();
    expect(one(codex(later, weekly()))).toMatchObject({
      state: available,
      kind: unknown,
      until: null,
    });
  });

  test("a route cannot borrow another provider's timing or rely on a contradictory duplicate", () => {
    const input = codex(weekly());
    expect(one({ ...input, route: claude })).toMatchObject({ kind: unknown, until: null });
    const conflict = workOutlook([input, { route: code, state: empty }], now);
    expect(conflict.primary).toBeNull();
    expect(conflict.lanes.filter((l) => l.route === code)).toHaveLength(1);
  });

  test("the source timestamp, not the page load, determines when a prediction ages out", () => {
    const prior = weekly({ observedAt: now - LAST_READING_MAX_AGE_MS });
    const input = codex(prior);
    expect(one(input)?.until).toBe(prior.runsOutAt);
    expect(one(input, now + 1)).toMatchObject({ kind: unknown, until: null });
    expect(one(input, now - 1)).toMatchObject({ kind: unknown, until: null });
  });
});

describe("private timing reply", () => {
  test("projects only the window times, route and verdict", () => {
    const value = timing(weekly());
    expect(
      parseRouteTiming({ ...value, raw: "private", windows: [{ ...weekly(), account: "omitted" }] })
    ).toEqual(value);
  });

  test("one invalid or missing window invalidates the whole prediction", () => {
    const many = Array.from({ length: 17 }, (_, i) => weekly({ durationMinutes: i + 1 }));
    for (const bad of [
      null,
      undefined,
      {},
      { ...short(), durationMinutes: "300" },
      { ...short(), observedAt: Number.POSITIVE_INFINITY },
      { ...short(), resetAt: 8_640_000_000_000_001 },
      { ...short(), kind: "room" },
      { ...short(), runsOutAt: false },
      { ...short(), kind: unknown, runsOutAt: null, resetAt: undefined },
    ]) {
      expect(parseRouteTiming({ ...timing(), windows: [weekly(), bad] })).toBeNull();
    }
    expect(parseRouteTiming(timing(...many))).toBeNull();
    expect(parseRouteTiming({ ...timing(weekly()), assessedAt: now + 0.1 })).toBeNull();
    expect(parseRouteTiming({ ...timing(weekly()), windows: {} })).toBeNull();
  });

  test("rejects invalid dates, renewal conflicts, repeated windows and unsupported routes", () => {
    for (const candidate of [
      null,
      {},
      timing(),
      timing(weekly(), weekly()),
      timing(weekly({ observedAt: now + 1 })),
      timing(weekly({ durationMinutes: 0 })),
      timing(weekly({ resetAt: now })),
      timing(weekly({ runsOutAt: weeklyReset })),
      timing(weekly({ runsOutAt: null })),
      timing(weekly({ kind: onPace })),
      timing(weekly({ runsOutAt: Number.NaN })),
      timing(weekly({ resetAt: null })),
      { ...timing(weekly()), route: "other" },
    ])
      expect(parseRouteTiming(candidate)).toBeNull();
  });
});

test("adds one Grok lane only when requested, last among untimed choices", () => {
  const result = workOutlook(
    [
      { route: "grok", state: "available" },
      { route: "gemini", state: "available" },
    ],
    now
  );
  expect(result.primary).toBe("gemini");
  expect(result.alternatives).toEqual(["grok"]);
  expect(result.lanes.find((lane) => lane.route === "grok")).toMatchObject({
    state: "available",
    kind: "unknown",
    until: null,
  });
  expect(workOutlook([{ route: "grok", state: "unknown" }], now).primary).toBeNull();
  expect(
    workOutlook(
      [
        { route: "grok", state: "available" },
        { route: "grok", state: "empty" },
      ],
      now
    ).primary
  ).toBeNull();
});
