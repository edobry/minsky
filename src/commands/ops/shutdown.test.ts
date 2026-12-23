import { describe, expect, test } from "bun:test";
import { createOpsShutdown, OpsWork, resolveOpsDrainTimeoutMs } from "./shutdown";

describe("resolveOpsDrainTimeoutMs", () => {
  test("defaults only when absent and accepts decimal timer bounds", () => {
    expect(resolveOpsDrainTimeoutMs({})).toBe(5000);
    expect(resolveOpsDrainTimeoutMs({ OPS_DRAIN_TIMEOUT_MS: "001" })).toBe(1);
    expect(resolveOpsDrainTimeoutMs({ OPS_DRAIN_TIMEOUT_MS: "2147483647" })).toBe(2147483647);
  });

  test.each(["", "0", "00", "-1", "+1", "1.5", "1e3", "0xff", " 2", "2\n", "２", "2147483648"])(
    "rejects %j",
    (value) => {
      expect(() => resolveOpsDrainTimeoutMs({ OPS_DRAIN_TIMEOUT_MS: value })).toThrow(
        "OPS_DRAIN_TIMEOUT_MS"
      );
    }
  );
});

const TERM = "SIGTERM";
const LOOP = "held";
const BUDGET = 200;

function fixture() {
  let elapsed = 0;
  const timers = new Map<() => void, number>();
  const calls: string[] = [];
  const events: Record<string, unknown>[] = [];
  const exits: number[] = [];
  const options = {
    scope: "ops_service" as const,
    timeoutMs: BUDGET,
    stopScheduling: () => {
      calls.push("stop");
    },
    work: new OpsWork(),
    stopServer: (): void | Promise<void> => {
      calls.push("server");
    },
    close: (): void | Promise<void> => {
      calls.push("close");
    },
    exit: (code: number) => exits.push(code),
    emit: (fields: Record<string, unknown>) => events.push(fields),
    clock: {
      now: () => elapsed,
      schedule: (callback: () => void, ms: number) => {
        timers.set(callback, elapsed + ms);
        return () => timers.delete(callback);
      },
    },
  };
  function advance(ms: number, fire = true) {
    elapsed += ms;
    if (fire)
      for (const [callback, due] of [...timers]) {
        if (due <= elapsed && timers.delete(callback)) callback();
      }
  }
  return { options, advance, calls, events, exits, timers };
}

describe("createOpsShutdown", () => {
  test("joins signals and cancels timers when work finishes", async () => {
    const f = fixture();
    const held = Promise.withResolvers<void>();
    const active = f.options.work.track(LOOP, () => held.promise);
    const shutdown = createOpsShutdown(f.options);
    const done = shutdown(TERM);
    expect(shutdown("SIGINT")).toBe(done);
    expect(f.calls[0]).toBe("stop");
    expect(f.calls).toEqual(["stop"]);
    expect(f.exits).toEqual([]);
    held.resolve();
    await active;
    f.advance(100);
    await done;
    expect(f.calls).toEqual(["stop", "server", "close"]);
    expect(f.exits).toEqual([0]);
    expect(f.timers.size).toBe(0);
    expect(f.events.at(-1)).toMatchObject({ outcome: "clean", reason: TERM });
  });

  test.each(["stopServer", "close"] as const)(
    "bounds hung %s and ignores late completion",
    async (phase) => {
      const f = fixture();
      const entered = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      f.options[phase] = () => {
        entered.resolve();
        return held.promise;
      };
      const done = createOpsShutdown(f.options)(TERM);
      await entered.promise;
      f.advance(BUDGET);
      await done;
      held.resolve();
      await Promise.resolve();
      expect(f.calls).not.toContain("close");
      expect(f.exits).toEqual([1]);
      expect(f.timers.size).toBe(0);
      expect(f.events.at(-1)).toMatchObject({ outcome: "timeout", phase });
    }
  );

  test("still stops listening when cancellation throws", async () => {
    const f = fixture();
    f.options.stopScheduling = () => {
      throw new Error("cancel failed");
    };
    const tick = Promise.withResolvers<void>();
    const active = f.options.work.track(LOOP, () => tick.promise);
    const done = createOpsShutdown(f.options)(TERM);
    await Bun.sleep(0);
    expect(f.calls).toEqual([]);
    expect(f.exits).toEqual([]);
    tick.resolve();
    await active;
    await done;
    expect(f.calls).toEqual(["server", "close"]);
    expect(f.exits).toEqual([1]);
    expect(f.events.at(-1)).toMatchObject({ outcome: "error", phase: "stopScheduling" });
    expect(f.timers.size).toBe(0);
  });

  test("a cancellation failure still bounds a stalled tick by the original deadline", async () => {
    const f = fixture();
    f.options.stopScheduling = () => {
      throw new Error("cancel failed");
    };
    void f.options.work.track(LOOP, () => new Promise<void>(() => {}));
    const done = createOpsShutdown(f.options)(TERM);
    f.advance(BUDGET - 1);
    await Bun.sleep(0);
    expect(f.exits).toEqual([]);
    f.advance(1);
    await done;
    expect(f.calls).toEqual(["server"]);
    expect(f.exits).toEqual([1]);
    expect(f.events.at(-1)).toMatchObject({ outcome: "timeout", phase: "drain", loops: [LOOP] });
  });

  test("shares elapsed time across cleanup even before timer delivery", async () => {
    const f = fixture();
    f.options.stopServer = () => f.advance(BUDGET / 2, false);
    f.options.close = () => f.advance(BUDGET / 2, false);
    await createOpsShutdown(f.options)(TERM);
    expect(f.exits).toEqual([1]);
    expect(f.events.at(-1)).toMatchObject({ outcome: "timeout" });
    expect(f.timers.size).toBe(0);
  });

  test("reports unfinished loops and skips close on timeout", async () => {
    const f = fixture();
    void f.options.work.track(LOOP, () => new Promise<void>(() => {}));
    const done = createOpsShutdown(f.options)(TERM);
    expect(f.calls).toEqual(["stop"]);
    f.advance(BUDGET);
    await done;
    expect(f.calls).toEqual(["stop", "server"]);
    expect(f.exits).toEqual([1]);
    expect(f.events.at(-1)).toMatchObject({
      event: "ops_service.drain_timeout",
      scope: "ops_service",
      reason: TERM,
      phase: "drain",
      loops: [LOOP],
    });
    expect(f.timers.size).toBe(0);
  });

  test.each(["stopServer", "close"] as const)(
    "reports %s failure without leaking details",
    async (phase) => {
      const f = fixture();
      f.options[phase] = async () => {
        throw new Error("secret");
      };
      await createOpsShutdown(f.options)(TERM);
      expect(f.exits).toEqual([1]);
      expect(f.events.at(-1)).toMatchObject({ outcome: "error", phase });
      expect(JSON.stringify(f.events)).not.toContain("secret");
      expect(f.timers.size).toBe(0);
    }
  );
});
