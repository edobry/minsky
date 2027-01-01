import { describe, expect, test } from "bun:test";
import * as adapter from "./conductor-antigravity-reading";
import { createAntigravityReader } from "./conductor-antigravity-reading";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 27, 15);
const WEEK_END = NOW + 112 * HOUR;
const SHORT_END = NOW + 3 * HOUR;
const OTHER_WEEK = WEEK_END + 5 * HOUR;
const KEY = "not-for-the-page";
const RUNS_OUT = "runs-out";
const ON_PACE = "on-pace";
const epoch = (n: number) => new Date(n).toISOString();

function fixture(
  week = 0.25,
  short = 0.25,
  weekEnd: number | null = WEEK_END,
  shortEnd: number | null = SHORT_END,
  otherWeek = 0.125,
  otherShort = 0.625
) {
  function bucket(id: string, window: string, remaining: number, end: number | null) {
    return {
      id: `${id}-${window}`,
      window,
      remaining_fraction: remaining,
      ...(end !== null && { reset_time: epoch(end) }),
    };
  }
  const groups = [
    {
      buckets: [bucket("gemini", "weekly", week, weekEnd), bucket("gemini", "5h", short, shortEnd)],
    },
    {
      buckets: [
        bucket("3p", "weekly", otherWeek, OTHER_WEEK),
        bucket("3p", "5h", otherShort, SHORT_END),
      ],
    },
  ];
  return JSON.stringify({
    status: "SUCCESS",
    account: KEY,
    command: { name: "usage", data: { groups } },
  });
}

const previous = () => fixture(0.375, 0.5, WEEK_END, SHORT_END, 0.375, 0.75);
const MINUTE = 60_000;

function source() {
  let at = NOW - HOUR;
  let raw: string | null = previous();
  let generation: string | null = KEY;
  const read = createAntigravityReader(
    async () => raw,
    () => at,
    () => generation
  );
  return async (now: number, json: string | null, marker: string | null = KEY) => {
    at = now;
    raw = json;
    generation = marker;
    return read();
  };
}

async function sample(read: ReturnType<typeof source>, minutes = 60) {
  // Each minute stands for two visible reads. Nothing here contacts agy.
  for (let i = minutes; i > 0; i--) {
    await read(NOW - i * MINUTE, previous());
  }
  return read(NOW, fixture());
}

function modeled(durationMinutes: number, pointsPerHour: number, runsOutAt: number | null) {
  return expect.objectContaining({
    durationMinutes,
    from: NOW - HOUR,
    kind: runsOutAt === null ? ON_PACE : RUNS_OUT,
    pointsPerHour,
    runsOutAt,
  });
}

describe("private Antigravity pace on ordinary owner readings", () => {
  test("projects separate windows and rates without returning the sign-in marker or samples", async () => {
    const view = await sample(source());
    expect(view?.groups[0]?.timing).toEqual({
      models: "Gemini",
      observedAt: NOW,
      windows: [modeled(10080, 12.5, NOW + 2 * HOUR), modeled(300, 25, NOW + HOUR)],
    });
    expect(view?.groups[1]?.timing).toEqual({
      models: "Claude and GPT",
      observedAt: NOW,
      windows: [modeled(10080, 25, NOW + HOUR / 2), modeled(300, 12.5, null)],
    });
    expect(JSON.stringify(view)).not.toContain(KEY);
    expect(Object.keys(view ?? {}).sort()).toEqual(["groups", "observedAt"]);
  });

  test("requires half an hour, removes older samples and reports no change honestly", async () => {
    expect((await sample(source(), 29))?.groups[0]?.timing?.windows[0]?.reason).toBe("sampling");
    const read = source();
    const half = await sample(read, 30);
    const first = half?.groups[0]?.timing?.windows[0];
    expect(first?.from).toBe(NOW - HOUR / 2);
    expect(first?.pointsPerHour).toBe(25);
    for (let i = 1; i < 60; i++) await read(NOW + i * MINUTE, fixture());
    const flat = await read(NOW + HOUR, fixture());
    expect(flat?.groups[0]?.timing?.windows[0]).toMatchObject({
      kind: "unknown",
      reason: "no-use",
      from: null,
      runsOutAt: null,
      pointsPerHour: null,
    });
  });

  test("never projects through a correction, a renewal, a long pause or a reversed clock", async () => {
    const read = source();
    await sample(read);
    const next = await read(NOW + MINUTE, fixture(0.26, 0.2));
    expect(next?.groups[0]?.timing?.windows[0]?.reason).toBe("changed");
    expect(next?.groups[0]?.timing?.windows[1]?.kind).toBe(RUNS_OUT);
    const changed = await read(NOW + 2 * MINUTE, fixture(0.2, 0.2, WEEK_END, SHORT_END + MINUTE));
    expect(changed?.groups[0]?.timing?.windows[1]?.reason).toBe("changed");
    expect(changed?.groups[1]?.timing?.windows[0]?.kind).toBe(RUNS_OUT);
    const paused = await read(NOW + 4 * MINUTE, fixture());
    expect(paused?.groups[1]?.timing?.windows[0]?.reason).toBe("gap");
    const reversed = await read(NOW, fixture());
    expect(reversed?.groups[1]?.timing?.windows[0]?.reason).toBe("changed");
    const expired = await read(SHORT_END, fixture());
    expect(expired?.groups[0]?.expired).toEqual(["fiveHour"]);
    expect(expired?.groups[0]?.timing?.windows[1]?.runsOutAt).toBeNull();
  });

  test("one fresh reading after a failed command, a different sign-in or a missing marker cannot reuse history", async () => {
    for (const action of ["failed", "missing", "changed"] as const) {
      const read = source();
      await sample(read);
      const during = await read(
        NOW + MINUTE,
        action === "failed" ? null : fixture(),
        action === "missing" ? null : "replacement"
      );
      if (action === "failed") expect(during).toBeNull();
      else {
        expect(during?.groups[0]?.weekly?.remainingFraction).toBe(0.25);
        expect(during?.groups[0]?.timing?.windows[0]?.pointsPerHour).toBeNull();
        expect(JSON.stringify(during)).not.toContain("replacement");
      }
      const recovered = await read(NOW + 2 * MINUTE, fixture(0.1));
      expect(recovered?.groups[0]?.timing?.windows[0]?.kind).toBe("unknown");
    }
  });

  test("keeps missing renewals, missing balances and exhaustion distinct", async () => {
    const read = source();
    await sample(read);
    const unresolved = await read(NOW + MINUTE, fixture(0, 1, WEEK_END, null));
    expect(unresolved?.groups[0]?.timing?.windows).toMatchObject([
      { kind: "used-up", runsOutAt: null, remainingFraction: 0 },
      { kind: "unknown", reason: "no-renewal", remainingFraction: 1, resetAt: null },
    ]);
    const missing = await read(NOW + 2 * MINUTE, fixture(0.1, -1));
    expect(missing?.groups[0]?.timing?.windows[1]).toMatchObject({
      kind: "unknown",
      reason: "missing",
      remainingFraction: null,
    });
  });

  test("shares a single in-flight usage call and withholds timing on inconsistent marker reads", async () => {
    const pending = Promise.withResolvers<string>();
    let calls = 0;
    let marker = KEY;
    const read = createAntigravityReader(
      async () => {
        calls++;
        return pending.promise;
      },
      () => NOW,
      () => marker
    );
    const first = read();
    const second = read();
    marker = "another";
    pending.resolve(fixture());
    const view = await first;
    expect(await second).toEqual(view);
    expect(calls).toBe(1);
    expect(view?.groups[0]?.timing?.windows[0]?.reason).toBe("unverified");
    expect(view?.groups[0]?.weekly?.remainingFraction).toBe(0.25);
    const unavailable = createAntigravityReader(
      async () => fixture(),
      () => NOW,
      () => {
        throw new Error(KEY);
      }
    );
    const valid = await unavailable();
    expect(valid?.groups[0]?.weekly?.remainingFraction).toBe(0.25);
    expect(JSON.stringify(valid)).not.toContain(KEY);
    expect(
      (
        await createAntigravityReader(
          async () => fixture(),
          () => NOW
        )()
      )?.groups[0]
    ).not.toHaveProperty("timing");
  });
});

test("requires independent continuity alongside an unchanged owner-controlled marker", () => {
  const file = {
    isFile: () => true,
    mode: 0o600n,
    nlink: 1n,
    size: 0n,
    dev: 4n,
    ino: 10n,
    uid: 501n,
    ctimeNs: 1000n,
    mtimeNs: 1000n,
  };
  // The CLI creates a flag only when absent. A persistent empty file cannot
  // attest to the current account. Inject a separate fictional generation.
  expect(adapter.antigravityGeneration(() => file, 501)).toBeNull();
  const generation = (change: Partial<typeof file>, proof: string | null = KEY) =>
    adapter.antigravityGeneration(() => ({ ...file, ...change }), 501, proof);
  expect(generation({}, null)).toBeNull();
  expect(generation({}, "")).toBeNull();
  expect(generation({}, "next-generation")).not.toBe(generation({}));
  const first = generation({});
  expect(first).toBeTruthy();
  expect(generation({})).toBe(first);
  for (const change of [{ ctimeNs: 1010n }, { mtimeNs: 1010n }, { ino: 23n }])
    expect(generation(change)).not.toBe(first);
  for (const change of [
    { uid: 502n },
    { size: 1n },
    { nlink: 2n },
    { mode: 0o666n },
    { isFile: () => false },
  ])
    expect(generation(change)).toBeNull();
  expect(adapter.antigravityGeneration(() => undefined, 501, KEY)).toBeNull();
});

test("does not cross an ambiguous group transition, a repeated instant or an impossible period", async () => {
  const read = source();
  await sample(read);
  const other = await read(NOW + MINUTE, fixture(0.2, 0.1, WEEK_END + HOUR));
  expect(other?.groups[1]?.timing?.windows[0]?.reason).toBe("changed");
  const repeat = await read(NOW + MINUTE, fixture(0.1, 0.1, WEEK_END + HOUR));
  expect(repeat?.groups[0]?.timing?.windows[0]?.pointsPerHour).toBeNull();
  const late = await read(NOW + 2 * MINUTE, fixture(0.1, 0.1, WEEK_END + HOUR, NOW + 6 * HOUR));
  expect(late?.groups[0]?.timing?.windows[1]?.reason).toBe("changed");
  expect(late?.groups[0]?.fiveHour?.remainingFraction).toBe(0.1);
});

test("stops at renewal on an exact tie and does not extend a five-hour limit to the week", async () => {
  const read = source();
  const row = (short: number) => fixture(0.5, short, WEEK_END, NOW + HOUR);
  for (let i = 60; i > 0; --i) await read(NOW - i * MINUTE, row(0.5));
  const result = await read(NOW, row(0.25));
  expect(result?.groups[0]?.timing?.windows[1]).toMatchObject({
    durationMinutes: 300,
    kind: "on-pace",
    resetAt: NOW + HOUR,
    runsOutAt: null,
    pointsPerHour: 25,
  });
  expect(result?.groups[0]?.timing?.windows[0]?.reason).toBe("no-use");
});

test("does not reuse a missing group's history or bridge a correction between two simultaneous visitors", async () => {
  const read = source();
  await sample(read);
  const absent = await read(NOW + 5_000, fixture(0.2, 0.125, WEEK_END, SHORT_END, -1));
  expect(absent?.groups[1]?.timing?.windows[0]?.reason).toBe("missing");
  expect(absent?.groups[0]?.timing?.windows[0]?.pointsPerHour).toBeNull();
  const next = await read(NOW + 10_000, fixture(0.2, 0.125));
  expect(next?.groups[0]?.timing?.windows[0]?.reason).toBe("sampling");
  await read(NOW + 15_000, fixture(0.15, 0.1));
  const changed = await read(NOW + 20_000, fixture(0.175, 0.1));
  expect(changed?.groups[0]?.timing?.windows[0]?.reason).toBe("changed");
});

test("invalidates an entire sign-in on a marker error and cannot leak a previous rate", async () => {
  const read = source();
  await sample(read);
  await read(NOW + MINUTE, fixture(0.2, 0.125), null);
  const different = await read(NOW + 2 * MINUTE, fixture(0.15, 0.1));
  for (const group of different?.groups ?? []) {
    expect(group.timing?.windows.map((window) => window.from)).toEqual([null, null]);
    expect(group.timing?.windows.map((window) => window.pointsPerHour)).toEqual([null, null]);
  }
  const fresh = await source()(NOW, fixture());
  expect(fresh?.groups[0]?.timing?.windows[0]?.reason).toBe("sampling");
});

test("a conflicting instant cannot seed an estimate after half an hour of flat usage", async () => {
  // mt#6814: neither the first nor a later reading at an ambiguous instant
  // can support a rate. Restart from the next distinct observation.
  for (const conflict of [
    [0.2, 0.8],
    [0.2, 0.8, 0.6],
  ]) {
    const read = source();
    for (const left of conflict) await read(NOW, fixture(left));
    for (let i = 1; i < 30; i++) await read(NOW + i * MINUTE, fixture(0.2));
    const flat = await read(NOW + 30 * MINUTE, fixture(0.2));
    expect(flat?.groups[0]?.weekly?.remainingFraction).toBe(0.2);
    expect(flat?.groups[0]?.timing?.windows[0]?.pointsPerHour).toBeNull();
    expect(flat?.groups[0]?.timing?.windows[0]?.runsOutAt).toBeNull();
    const spent = await read(NOW + 31 * MINUTE, fixture(0.1));
    expect(spent?.groups[0]?.timing?.windows[0]).toMatchObject({
      from: NOW + MINUTE,
      kind: RUNS_OUT,
      pointsPerHour: 20,
      runsOutAt: NOW + 61 * MINUTE,
    });
  }
});

test("a reversed clock cannot make an already seen timestamp usable again", async () => {
  const read = source();
  await read(NOW, fixture(0.2));
  await read(NOW - MINUTE, fixture(0.4));
  const repeated = await read(NOW, fixture(0.8));
  expect(repeated?.groups[0]?.weekly?.remainingFraction).toBe(0.8);
  for (let i = 1; i < 30; i++) await read(NOW + i * MINUTE, fixture(0.2));
  const flat = await read(NOW + 30 * MINUTE, fixture(0.2));
  expect(flat?.groups[0]?.timing?.windows[0]?.pointsPerHour).toBeNull();
  expect(flat?.groups[0]?.timing?.windows[0]?.runsOutAt).toBeNull();
  const spent = await read(NOW + 31 * MINUTE, fixture(0.1));
  expect(spent?.groups[0]?.timing?.windows[0]).toMatchObject({
    from: NOW + MINUTE,
    kind: RUNS_OUT,
    pointsPerHour: 20,
  });
});

test("each usage read is bracketed by completed metadata checks and survives a failed one", async () => {
  let time = NOW;
  let marker = KEY;
  const calls: string[] = [];
  const read = createAntigravityReader(
    async () => {
      calls.push("balance");
      return fixture();
    },
    () => time,
    async () => {
      await Promise.resolve();
      calls.push("dates");
      if (!marker) throw new Error(KEY);
      return marker;
    }
  );
  const first = await read();
  expect(calls).toEqual(["dates", "balance", "dates"]);
  expect(first?.groups[0]?.timing?.windows[0]?.reason).toBe("sampling");
  time += MINUTE;
  marker = "";
  const second = await read();
  expect(second?.groups[0]?.weekly?.remainingFraction).toBe(0.25);
  expect(second?.groups[0]?.timing?.windows[0]?.reason).toBe("unverified");
  expect(JSON.stringify(second)).not.toContain(KEY);
});
