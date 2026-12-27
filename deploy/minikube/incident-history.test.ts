import { describe, expect, test } from "bun:test";
import { INTERVAL, MINUTE, SECOND, deliver as tryDelivery } from "./backup-alarm";
import { FRESH, note } from "./disk-alarm";
import { DEADLINE_MS } from "./incident";
import {
  HISTORY_BYTES,
  INPUT_BYTES,
  WINDOW,
  createRecorder,
  readReplay,
  replay,
} from "./incident-history";

const TICK = INTERVAL * SECOND;
const START = Date.parse("2026-12-25T19:47:00Z");
const SECRET = "sensitive-canary";
const LIMIT = 8 * 2 ** 30;
const NODE = "a".repeat(64);
const BOOT = "b".repeat(32);
const CONTROLLER = "c".repeat(64);
const REPLACEMENT = "d".repeat(64);

function sample(tick: number, changes: Record<string, unknown> = {}) {
  return {
    atMs: START + tick * TICK,
    node: NODE,
    boot: BOOT,
    controller: CONTROLLER,
    maxBytes: LIMIT,
    current: LIMIT - 1,
    inactiveFile: 6 * 2 ** 30,
    pressureUs: 150,
    max: 7,
    oom: 0,
    oomKill: 0,
    hostPressure: "normal",
    runtime: "running",
    ...changes,
  };
}

async function* chunks(...parts: string[]) {
  for (const part of parts) yield new TextEncoder().encode(part);
}

describe("offline node history", () => {
  test("records the limit, cache and host reading separately from contacts and kills", () => {
    const history = replay([
      sample(0, { current: 1024, inactiveFile: 0 }),
      sample(1, { max: 11, pressureUs: 200, hostPressure: "warning" }),
      sample(2, { max: 12, pressureUs: 240, oom: 2, oomKill: 1 }),
    ]);
    expect(history.rows[1]).toMatchObject({
      maxBytes: LIMIT,
      hostPressure: "warning",
      sample: { current: LIMIT - 1, inactiveFile: 6 * 2 ** 30, exitCode: null },
      delta: { max: 4, pressureUs: 50, oom: 0, oomKill: 0 },
      elapsedMs: TICK,
    });
    expect(history.rows[2].delta).toEqual({ max: 1, pressureUs: 40, oom: 2, oomKill: 1 });
    expect(history.previousLifetime).toBeNull();
    expect(history.lastExit).toBeNull();
  });

  for (const field of ["boot", "node", "controller"] as const) {
    test(`retains the previous sample across a changed ${field} even with increasing counters`, () => {
      const history = replay([
        sample(0),
        { atMs: START + TICK, error: SECRET },
        sample(2, { [field]: REPLACEMENT, max: 20 }),
        sample(3, { [field]: REPLACEMENT, max: 22 }),
      ]);
      expect(history.rows[2]).toMatchObject({ reason: "lifetime", delta: null });
      expect(history.rows[3].delta?.max).toBe(2);
      expect(history.previousLifetime?.sample.atMs).toBe(START);
      expect(history.previousLifetime?.sample[field]).not.toBe(history.lastGood?.sample[field]);
      expect(history.lastGood?.sample.atMs).toBe(START + 3 * TICK);
      expect(replay([sample(0), sample(1, { [field]: REPLACEMENT })]).rows[1].delta).toBeNull();
    });
  }

  test("missing controller identity preserves measurements across a boot without subtraction", () => {
    const before = sample(0, { controller: undefined });
    const same = sample(1, { controller: undefined, max: 100 });
    const after = sample(WINDOW + 2, { controller: undefined, boot: REPLACEMENT, max: 0 });
    const failed = Array.from({ length: WINDOW }, (_, i) => ({ atMs: START + (i + 2) * TICK }));
    const measurements = replay([before, same]);
    expect(measurements.rows[1]).toMatchObject({ reason: "unscoped", delta: null });
    expect(measurements.lastGood).toBeNull();
    expect(measurements.lastMeasured?.sample.max).toBe(100);
    const recovered = replay([before, same, ...failed, after]);
    expect(recovered.lastMeasured?.sample.max).toBe(0);
    expect(recovered.previousLifetime?.sample.max).toBe(100);
    expect(recovered.rows.at(-1)?.delta).toBeNull();
  });

  test("retains the last complete and unscoped samples when both rotate out before reboot", () => {
    const misses = Array.from({ length: WINDOW }, (_, i) => ({ atMs: START + (i + 2) * TICK }));
    const before = sample(0);
    const history = replay([
      before,
      sample(1, { controller: undefined, max: 8 }),
      ...misses,
      sample(WINDOW + 2, { boot: REPLACEMENT, max: 0 }),
    ]);

    expect(history.previousLifetime?.sample).toMatchObject({ atMs: START + TICK, max: 8 });
    expect(history.previousGood).toEqual(replay([before]).lastGood);
    expect(history.lastGood?.sample.max).toBe(0);
    expect(history.rows.at(-1)?.delta).toBeNull();
  });

  test("rotation keeps good evidence and a partial exit through a prolonged outage", () => {
    const failed = Array.from({ length: WINDOW }, (_, i) => ({ atMs: START + (i + 2) * TICK }));
    const exit = { node: NODE, atMs: START + TICK, runtime: "exited", exitCode: 137 };
    const history = replay([sample(0), exit, ...failed]);
    expect((WINDOW - 1) * TICK).toBe(2 * 89 * MINUTE);
    expect(history.rows).toHaveLength(WINDOW);
    expect(history.lastGood?.sample.atMs).toBe(START);
    expect(history.lastExit).toMatchObject({ atMs: exit.atMs, exitCode: 137, runtime: "exited" });
    expect(history.coverage).toEqual({
      retained: WINDOW,
      discarded: 2,
      complete: 0,
      firstAtMs: failed[0].atMs,
      lastAtMs: START + (WINDOW + 1) * TICK,
      gaps: 0,
    });
    const recovered = replay([
      sample(0),
      exit,
      ...failed,
      sample(WINDOW + 2, { boot: REPLACEMENT }),
    ]);
    expect(recovered.previousLifetime?.sample.atMs).toBe(START);
    expect(recovered.lastGood?.sample.atMs).toBe(START + (WINDOW + 2) * TICK);
    expect(recovered.rows.at(-1)?.delta).toBeNull();
  });

  test("an absent exit stays unknown and a running status cannot turn a default zero into an exit", () => {
    const history = replay([
      sample(0, { exitCode: 0 }),
      { atMs: START + TICK, node: NODE, runtime: "exited" },
      sample(2, { runtime: "exited", exitCode: 0 }),
      sample(3, { runtime: "other", exitCode: 42, hostPressure: "arbitrary" }),
    ]);
    expect(history.rows.map((row) => row.sample.exitCode)).toEqual([null, null, 0, null]);
    expect(history.lastExit).toMatchObject({ atMs: START + 2 * TICK, exitCode: 0 });
    expect(history.rows[3]).toMatchObject({ runtime: null, hostPressure: null });
  });

  test("reports actual elapsed time, lost cadence, counter resets and incomplete reads", () => {
    const history = replay([
      sample(0),
      sample(4),
      sample(5, { max: 1 }),
      sample(6, { oomKill: undefined, hostPressure: "critical" }),
      sample(7),
      sample(8),
    ]);
    expect(history.rows.map((row) => row.reason)).toEqual([
      "initial",
      "gap",
      "reset",
      "incomplete",
      "interrupted",
      "compared",
    ]);
    expect(history.rows.slice(0, 5).every((row) => row.delta === null)).toBe(true);
    expect(history.rows[1].elapsedMs).toBe(4 * TICK);
    expect(history.rows[3].sample.oomKill).toBeNull();
    expect(history.rows[3].hostPressure).toBe("critical");
    expect(history.coverage).toMatchObject({ complete: 5, gaps: 1, retained: 6 });
  });

  test("invalid timestamps, unordered attempts and impossible values cannot replace good evidence", () => {
    const history = replay([
      sample(1),
      null,
      sample(0),
      sample(1),
      sample(2, { inactiveFile: LIMIT }),
      sample(3, { maxBytes: 0 }),
      sample(4, { current: 0.5 }),
      sample(5, { oomKill: -1 }),
      sample(6, { pressureUs: Number.MAX_SAFE_INTEGER + 1 }),
      sample(7, { controller: SECRET }),
    ]);
    expect(history.lastGood?.sample.atMs).toBe(START + TICK);
    expect(history.coverage.complete).toBe(1);
    expect(history.rows.every((row) => row.delta === null)).toBe(true);
    expect(replay([sample(0), null, sample(1)]).rows[2].delta).toBeNull();
  });

  test("the projected document is bounded and excludes identifiers, arbitrary properties and errors", () => {
    const large = Number.MAX_SAFE_INTEGER;
    const projected = replay(
      Array.from({ length: 2 * WINDOW }, (_, i) =>
        sample(i, {
          maxBytes: large,
          current: large,
          inactiveFile: large,
          pressureUs: large,
          max: large,
          oomKill: large,
          oom: large,
          hostPressure: SECRET,
          exitCode: SECRET,
          runtime: SECRET,
          [SECRET]: SECRET,
          log: SECRET,
        })
      )
    );
    const json = JSON.stringify(projected);
    expect(new TextEncoder().encode(json).length).toBeLessThanOrEqual(HISTORY_BYTES);
    for (const hidden of [NODE, BOOT, CONTROLLER, SECRET]) expect(json).not.toContain(hidden);
    expect(projected.lastGood?.sample.node).toMatch(/^[a-f0-9]{64}$/);
  });

  test("bounds the synthetic input, rejects malformed data and never echoes a parser error", async () => {
    expect(await readReplay(chunks("[", JSON.stringify(sample(0)), "]"))).toEqual(
      replay([sample(0)])
    );
    for (const bad of [SECRET, "{}", "[]", JSON.stringify(Array(2 * WINDOW + 1).fill(null))]) {
      await expect(readReplay(chunks(bad))).rejects.toThrow(/^Invalid input$/);
    }
    await expect(readReplay(chunks("[", " ".repeat(INPUT_BYTES), "]"))).rejects.toThrow(
      /^Invalid input$/
    );
  });
});

describe("optional recording after the alarm", () => {
  const deliver = async () => "sent" as const;
  const emptyStore = { load: () => null, replace: () => {} };

  test("delivery finishes first, a hung read times out and a late answer cannot publish", async () => {
    const clock = new AbortController();
    const delayed = Promise.withResolvers<unknown>();
    const writes: string[] = [];
    const events: string[] = [];
    const recorder = createRecorder(
      { load: () => writes.at(-1) ?? null, replace: (body) => writes.push(body) },
      (ms) => {
        expect(ms).toBe(DEADLINE_MS);
        return clock.signal;
      }
    );
    const alarm = async () => {
      events.push("delivered");
      return "sent" as const;
    };
    const first = await recorder.afterAlarm(alarm, START, async () => sample(0));
    expect(await first.completion).toBe("saved");
    const slow = await recorder.afterAlarm(alarm, START + TICK, async (signal) => {
      expect(signal).toBe(clock.signal);
      events.push("read");
      return delayed.promise;
    });
    expect(events).toEqual(["delivered", "delivered", "read"]);
    const overlap = await recorder.afterAlarm(alarm, START + 2 * TICK, async () => sample(2));
    expect(await overlap.completion).toBe("busy");
    expect(events.at(-1)).toBe("delivered");
    clock.abort(SECRET);
    expect(await slow.completion).toBe("saved");
    delayed.resolve(sample(1));
    await delayed.promise;
    expect(writes).toHaveLength(2);
    expect(JSON.parse(writes[1])).toMatchObject({ lastGood: { sample: { atMs: START } } });
    expect(JSON.parse(writes[1]).rows[1].reason).toBe("timeout");
    expect(writes[1]).not.toContain(SECRET);
  });

  test("failed reads and interrupted replacement leave an intact prior reading", async () => {
    let interrupted = false;
    let committed = "";
    const recorder = createRecorder({
      load: () => committed || null,
      replace: (body) => {
        if (interrupted) throw new Error(SECRET);
        committed = body;
      },
    });
    const run = async (i: number, read: () => Promise<unknown>) =>
      (await recorder.afterAlarm(deliver, START + i * TICK, read)).completion;
    expect(await run(0, async () => sample(0))).toBe("saved");
    const prior = committed;
    interrupted = true;
    expect(await run(1, async () => sample(1))).toBe("write-failed");
    expect(committed).toBe(prior);
    interrupted = false;
    expect(
      await run(2, async () => {
        throw new Error(SECRET);
      })
    ).toBe("saved");
    expect(committed).not.toContain(SECRET);
    expect(JSON.parse(committed).lastGood.sample.atMs).toBe(START);
    expect(JSON.parse(committed).rows[1].reason).toBe("unavailable");
    expect(await run(3, async () => sample(3))).toBe("saved");
    expect(JSON.parse(committed).rows[2].delta).toBeNull();
  });

  test("a normal unsuccessful send returns its retry state and skips optional work", async () => {
    const outbox = [{ title: "warning", message: "disk" }];
    let reads = 0;
    const recorder = createRecorder(emptyStore);
    const alarm = async () => {
      const state = await tryDelivery(
        { outbox, tries: 0, triedAt: 0 },
        START,
        async () => false,
        async () => true
      );
      expect(state).toEqual({ outbox, tries: 1, triedAt: START });
      return "failed" as const;
    };

    const result = await recorder.afterAlarm(alarm, START, async () => ++reads);
    expect(reads).toBe(0);
    expect(await result.completion).toBe("alarm-failed");
  });

  test("a skipped alarm breaks continuity across a fresh recorder even within one tick", async () => {
    const writes: string[] = [];
    const reads: number[] = [];
    let state = FRESH;
    const once = async (tick: number, max: number, failed = false) => {
      const atMs = START + tick * TICK;
      const prior = state.readings.map(({ at }) => at);
      state = note(state, { at: atMs, free: failed ? 0 : LIMIT * 16 });
      const fresh = createRecorder({
        load: () => writes.at(-1) ?? null,
        replace: (body) => writes.push(body),
      });
      const result = await fresh.afterAlarm(
        async () => (failed ? "failed" : "sent"),
        atMs,
        async () => {
          reads.push(atMs);
          return sample(tick, { max });
        },
        prior
      );
      return result.completion;
    };

    expect(await once(0, 7)).toBe("saved");
    expect(await once(0.5, 8, true)).toBe("alarm-failed");
    expect(writes).toHaveLength(1);
    expect(reads).toEqual([START]);
    expect(await once(1, 9)).toBe("saved");
    expect(JSON.parse(writes[1]).rows.at(-1)).toMatchObject({
      reason: "interrupted",
      delta: null,
    });
    expect(await once(2, 11)).toBe("saved");
    expect(JSON.parse(writes[2]).rows.at(-1).delta.max).toBe(2);
  });

  test("a missing or ambiguous prior alarm time cannot establish continuity", async () => {
    const before = JSON.stringify(replay([sample(0)]));
    for (const prior of [undefined, [], [START, START]]) {
      const writes: string[] = [];
      const fresh = createRecorder({ load: () => before, replace: (body) => writes.push(body) });
      const result = await fresh.afterAlarm(deliver, START + TICK, async () => sample(1), prior);
      expect(await result.completion).toBe("saved");
      expect(JSON.parse(writes[0]).rows.at(-1)).toMatchObject({
        reason: "interrupted",
        delta: null,
      });
    }
  });

  test("fresh invocations restore committed history before a missed read or a reboot", async () => {
    let committed: string | null = null;
    const replace = (body: string) => {
      committed = body;
    };
    const once = async (tick: number, read: () => Promise<unknown>) => {
      const fresh = createRecorder({ load: () => committed, replace });
      const result = await fresh.afterAlarm(
        async () => "not-due" as const,
        START + tick * TICK,
        read,
        tick ? [START + (tick - 1) * TICK] : []
      );
      expect(await result.completion).toBe("saved");
      return JSON.parse(String(committed));
    };

    const before = await once(0, async () => sample(0));
    const steady = await once(1, async () => sample(1, { max: 9 }));
    expect(steady.rows).toHaveLength(2);
    expect(steady.rows[1].delta.max).toBe(2);
    expect(steady.lastGood.sample.node).toBe(before.lastGood.sample.node);
    const missed = await once(2, async () => {
      throw new Error(SECRET);
    });
    expect(missed.lastGood).toEqual(steady.lastGood);
    expect(missed.rows.at(-1).reason).toBe("unavailable");
    const recovered = await once(3, async () => sample(3, { boot: REPLACEMENT, max: 0 }));
    expect(recovered.previousGood).toEqual(steady.lastGood);
    expect(recovered.rows).toHaveLength(4);
    expect(recovered.rows.at(-1).delta).toBeNull();
  });

  test("a rotated checkpoint rebuilds both old measurements and rejects a damaged boundary", async () => {
    const readings = [sample(0), sample(1, { controller: undefined, max: 8 })];
    const misses = Array.from({ length: WINDOW }, (_, i) => ({ atMs: START + (i + 2) * TICK }));
    const checkpoint = replay([...readings, ...misses]);
    const after = sample(WINDOW + 2, { boot: REPLACEMENT, max: 0 });
    const writes: string[] = [];
    const once = async (body: string) => {
      const recorder = createRecorder({ load: () => body, replace: (next) => writes.push(next) });
      return (await recorder.afterAlarm(deliver, after.atMs, async () => after)).completion;
    };

    expect(await once(JSON.stringify(checkpoint))).toBe("saved");
    expect(JSON.parse(writes[0])).toEqual(replay([...readings, ...misses, after]));
    const changed = { ...checkpoint.beforeWindow, extra: SECRET };
    expect(await once(JSON.stringify({ ...checkpoint, beforeWindow: changed }))).toBe(
      "checkpoint-failed"
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]).not.toContain(SECRET);
  });

  test("a corrupt checkpoint cannot be replaced or copied into output", async () => {
    const checkpoint = replay([sample(0)]);
    const writes: string[] = [];
    for (const broken of [
      "",
      SECRET,
      " ".repeat(HISTORY_BYTES + 1),
      JSON.stringify({ ...checkpoint, extra: SECRET }),
      JSON.stringify({ ...checkpoint, lastGood: null }),
      JSON.stringify({ ...checkpoint, rows: [{ ...checkpoint.rows[0], reason: SECRET }] }),
    ]) {
      const recorder = createRecorder({ load: () => broken, replace: (body) => writes.push(body) });
      const result = await recorder.afterAlarm(deliver, START + TICK, async () => sample(1));
      expect(await result.completion).toBe("checkpoint-failed");
    }
    expect(writes).toEqual([]);
  });

  test("failed delivery propagates its error and never starts the optional work", async () => {
    let reads = 0;
    const recorder = createRecorder(emptyStore);
    const failed = async () => {
      throw new Error("delivery");
    };
    await expect(recorder.afterAlarm(failed, START, async () => ++reads)).rejects.toThrow(
      "delivery"
    );
    expect(reads).toBe(0);
  });
});
