import { describe, expect, test } from "bun:test";
import type { WatchReadings, WatchState } from "../packages/domain/src/watch/hourly-watch";
import { DEFAULT_WATCH_CONFIG } from "../packages/domain/src/watch/stalled-chats";
import { runWatch, type GoalsLook, type WatchDeps, type WatchOptions } from "./hourly-watch";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-12-22T04:00:00Z");

const options: WatchOptions = {
  config: DEFAULT_WATCH_CONFIG,
  coordinatorId: "coordinator",
  only: [],
  dir: "/mock",
  restartCommand: "bun scripts/hourly-watch.ts --execute",
};

const quiet: WatchReadings = {
  chats: { ok: true, value: { chats: [], tasks: [], asks: [] } },
  main: { ok: true, value: [] },
  reviewer: { ok: true, value: [] },
};
const mainRed: WatchReadings = {
  ...quiet,
  main: { ok: true, value: [{ number: 7, title: "P0", url: "https://example.test/7" }] },
};
const blind: WatchReadings = { ...quiet, chats: { ok: false, reason: "no database" } };

/** A night on a clock that only moves when the program sleeps. */
function night(
  readingAt: (minute: number) => WatchReadings,
  backAtMinute = Infinity,
  overrides: Partial<WatchDeps> = {}
) {
  let nowMs = START;
  let stored: WatchState | null = null;
  const lookedAt: number[] = [];
  const minute = (): number => Math.floor((nowMs - START) / MINUTE);
  const deps: WatchDeps = {
    now: () => nowMs,
    sleep: async (ms) => {
      nowMs += ms;
    },
    read: async () => {
      lookedAt.push(minute());
      return readingAt(minute());
    },
    isPrincipalBack: async () => minute() >= backAtMinute,
    usage: async () => ({ ok: true, value: { relay: [], woken: [] } }),
    load: async () => stored,
    save: async (_, state) => {
      stored = state;
    },
    log: async () => {},
    goals: async () => ({ state: "looked", told: [], onTheList: [], messages: "on" }),
    ...overrides,
  };
  return { deps, lookedAt, state: () => stored, advance: (ms: number) => (nowMs += ms) };
}

describe("the hourly watch", () => {
  test("looks once an hour without a report until the principal is back", async () => {
    const { deps, lookedAt, state } = night(() => quiet, 200);
    expect(await runWatch(options, true, deps)).toContain("Eugene is back");
    expect(lookedAt).toEqual([60, 120, 180]);
    expect(state()?.endedMs).toBe(START + 200 * MINUTE);
  });

  test("looks at the main goals at every look, and writes down what that look did", async () => {
    const logged: GoalsLook[] = [];
    let calls = 0;
    const { deps, lookedAt } = night(() => quiet, 200, {
      goals: async () => {
        calls++;
        return { state: "looked", told: ["mt#10"], onTheList: [], messages: "on" };
      },
      log: async (_options, _result, _nowMs, goals) => {
        logged.push(goals);
      },
    });
    await runWatch(options, true, deps);
    expect(calls).toBe(lookedAt.length);
    expect(logged).toHaveLength(3);
    expect(logged[0]).toEqual({ state: "looked", told: ["mt#10"], onTheList: [], messages: "on" });
  });

  test("a look at the main goals that fails is 'could not look', and the watch goes on", async () => {
    const logged: GoalsLook[] = [];
    const { deps, lookedAt } = night(() => quiet, 200, {
      goals: async () => {
        throw new Error("no database");
      },
      log: async (_options, _result, _nowMs, goals) => {
        logged.push(goals);
      },
    });
    expect(await runWatch(options, true, deps)).toContain("Eugene is back");
    expect(lookedAt).toEqual([60, 120, 180]);
    expect(logged.every((entry) => entry.state === "could-not-look")).toBe(true);
    expect(logged[0]).toMatchObject({ reason: expect.stringContaining("no database") });
  });

  describe("a run with --only", () => {
    const CHAT = "33333333-3333-4333-8333-333333333333";
    const spied = (only: string[]) => {
      const logged: GoalsLook[] = [];
      const scopes: unknown[] = [];
      const { deps, lookedAt } = night(() => quiet, 200, {
        goals: async (scope: unknown) => {
          scopes.push(scope ?? "called without a scope");
          return { state: "looked", told: ["mt#10"], onTheList: [], messages: "on" };
        },
        log: async (_options, _result, _nowMs, goals) => {
          logged.push(goals);
        },
      });
      return { run: () => runWatch({ ...options, only }, true, deps), logged, scopes, lookedAt };
    };

    test("does not look at the main goals, so it tells no chat, and writes that down", async () => {
      const { run, logged, scopes } = spied([CHAT]);
      await run();
      expect(scopes).toEqual([]);
      expect(logged).toHaveLength(3);
      expect(logged.every((entry) => entry.state === "not-looked")).toBe(true);
      expect(logged[0]).toMatchObject({ reason: expect.stringContaining("--only main-goals") });
    });

    test("looks at the main goals when that look is named in --only", async () => {
      const { run, logged, scopes, lookedAt } = spied(["main-goals"]);
      await run();
      expect(scopes).toHaveLength(lookedAt.length);
      expect(scopes[0]).toEqual({ conversations: null });
      expect(logged[0]).toMatchObject({ state: "looked", told: ["mt#10"] });
    });

    test("named together with chats, it looks at the goals of those chats alone", async () => {
      const { run, scopes } = spied(["main-goals", CHAT]);
      await run();
      expect(scopes[0]).toEqual({ conversations: [CHAT] });
    });

    test("a run without --only looks at the goals of every chat", async () => {
      const { run, scopes } = spied([]);
      await run();
      expect(scopes[0]).toEqual({ conversations: null });
    });
  });

  test("ends with a report, and goes on with the same rhythm when started again", async () => {
    const { deps, lookedAt } = night((minute) => (minute >= 120 ? mainRed : quiet), 300);
    expect(await runWatch(options, true, deps)).toContain("issue #7");
    expect(lookedAt).toEqual([60, 120]);
    // Nobody is idle, so the issue gives no second message.
    expect(await runWatch(options, false, deps)).toContain("Eugene is back");
    expect(lookedAt).toEqual([60, 120, 180, 240]);
  });

  test("sees a message that came between a report and the next start", async () => {
    const { deps, lookedAt } = night(() => mainRed, 61);
    await runWatch(options, true, deps);
    await deps.sleep(2 * MINUTE);
    expect(await runWatch(options, false, deps)).toContain("Eugene is back");
    expect(lookedAt).toEqual([60]);
  });

  test("repeats a failed check after five minutes and reports it only if it fails again", async () => {
    const recovered = night((minute) => (minute === 60 ? blind : quiet), 100);
    expect(await runWatch(options, true, recovered.deps)).toContain("Eugene is back");
    expect(recovered.lookedAt).toEqual([60, 65]);
    const failing = night(() => blind);
    expect(await runWatch(options, true, failing.deps)).toContain("no database");
    expect(failing.lookedAt).toEqual([60, 65]);
  });

  test("tells about the hours in which the computer slept", async () => {
    const { deps, advance } = night((minute) => (minute > 200 ? mainRed : quiet));
    let slept = false;
    const sleep: WatchDeps["sleep"] = async (ms) => {
      if (deps.now() >= START + HOUR + MINUTE && !slept) {
        slept = true;
        advance(4 * HOUR);
      }
      advance(ms);
    };
    expect(await runWatch(options, true, { ...deps, sleep })).toContain("Nobody looked from");
  });

  test("tells about a sleep before the first look", async () => {
    const { deps, advance } = night(() => mainRed);
    let slept = false;
    const sleep: WatchDeps["sleep"] = async (ms) => {
      if (!slept) advance(8 * HOUR);
      slept = true;
      advance(ms);
    };
    expect(await runWatch(options, true, { ...deps, sleep })).toContain("Nobody looked from");
  });

  test("tells about a gap that ended with the principal's return", async () => {
    const { deps, state, advance } = night(() => mainRed, 500);
    await runWatch(options, true, deps);
    // The app was closed after that report, and the watch only starts again when he is back.
    advance(8 * HOUR);
    expect(await runWatch(options, false, deps)).toContain("Nobody looked: ");
    expect(state()?.gaps).toHaveLength(1);
  });

  test("reports no gap when he comes back within the hour after a look", async () => {
    const { deps } = night(() => quiet, 149);
    expect(await runWatch(options, true, deps)).not.toContain("Nobody looked");
  });

  test("looks at the reviewer's log from the last time it could be read", async () => {
    const since: number[] = [];
    const { deps } = night(() => quiet, 250);
    const read: WatchDeps["read"] = async (_, sinceMs) => {
      since.push(Math.round((sinceMs - START) / MINUTE));
      const reviewer = { ok: false as const, reason: "gone" };
      return since.length === 2 || since.length === 3 ? { ...quiet, reviewer } : quiet;
    };
    await runWatch(options, true, { ...deps, read });
    await runWatch(options, false, { ...deps, read });
    // Read at 60. Failed at 120 and 125, so at 185 it still starts from 60.
    expect(since).toEqual([0, 60, 60, 60, 185]);
  });

  test("does not run without a start, nor again after the principal came back", async () => {
    const { deps } = night(() => quiet, 10);
    expect(await runWatch(options, false, deps)).toContain("not on");
    await runWatch(options, true, deps);
    expect(await runWatch(options, false, deps)).toContain("not on");
  });

  test("an older run gives way to a second one", async () => {
    const { deps, lookedAt, state } = night(() => mainRed);
    let taken = false;
    const sleep: WatchDeps["sleep"] = async (ms) => {
      await deps.sleep(ms);
      const current = state();
      if (current && !taken) await deps.save(options, { ...current, runMs: current.runMs + 1 });
      taken = true;
    };
    expect(await runWatch(options, true, { ...deps, sleep })).toContain("a second time");
    expect(lookedAt).toEqual([]);
  });

  test("gives up when the chat's transcript stays unreadable, not after one torn read", async () => {
    let reads = 0;
    const torn = (failures: number) => async () => {
      if (++reads <= failures) throw new Error("torn read");
      return true;
    };
    const once = night(() => quiet, Infinity, { isPrincipalBack: torn(1) });
    expect(await runWatch(options, true, once.deps)).toContain("Eugene is back");
    reads = 0;
    const always = night(() => quiet, Infinity, { isPrincipalBack: torn(Infinity) });
    await expect(runWatch(options, true, always.deps)).rejects.toThrow("torn read");
  });
});
