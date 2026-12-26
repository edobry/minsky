/**
 * Tests for `minsky ops start`.
 *
 * Covers:
 * - Command registers correctly and is discoverable
 * - Hosted shutdown ordering and deadlines
 * - parsePositiveIntEnv utility function
 *
 * @see mt#2101 — implementation task
 */

import { describe, expect, test, mock } from "bun:test";
import path from "path";
import { gzipSync } from "node:zlib";
import {
  checkCallsites,
  createOpsStartCommand,
  startHostedOps,
  parsePositiveIntEnv,
  adoptionSweeperTick,
  adoptionSweeperPositiveControlCanary,
  ADOPTION_SWEEPER_POSITIVE_CONTROL_SIGNAL_NAME,
  classifyCallsiteCheckUnavailable,
  classifyDryRunProposedFiling,
  OPS_LOOP_DEFINITIONS,
  opsLoopDefinitions,
  type EmitEventFn,
  type ExecAsyncFn,
  type CallsiteCheckResult,
} from "./start-command";
import {
  checkCallsitesInSnapshot,
  extractTypeScriptSources,
  fetchRepoSourceSnapshot,
  type RepoSourceSnapshot,
  type SymbolKind,
} from "./adoption-sweeper-callsite-check";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { createOpsLoopHost } from "./loop-host";
import { ADOPTION, harness } from "./loop-host.fixture";

/**
 * Test-local helper: build an `EmitEventFn` that records every call into
 * `events`, for asserting on emitted structured events without spying on
 * the shared logger (mt#3629).
 */
function collectingEmitEvent(
  events: Array<{ level: "info" | "error"; event: string; payload: Record<string, unknown> }>
): EmitEventFn {
  return (level, event, payload) => {
    events.push({ level, event, payload });
  };
}

// ---------------------------------------------------------------------------
// Unit tests: parsePositiveIntEnv
// ---------------------------------------------------------------------------

// Shared constant for the test env var name — avoids magic string duplication.
const TEST_INT_VAR = "__MINSKY_OPS_TEST_INT_VAR__";

/**
 * Helper: temporarily set an env var, run a callback, then restore.
 */
function withEnv(key: string, value: string, fn: () => void): void {
  const original = process.env[key];
  process.env[key] = value;
  try {
    fn();
  } finally {
    if (original === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = original;
    }
  }
}

describe("parsePositiveIntEnv", () => {
  test("returns fallback when env var is absent", () => {
    const result = parsePositiveIntEnv("__NONEXISTENT_MINSKY_OPS_VAR__", 42);
    expect(result).toBe(42);
  });

  test("returns fallback when env var is empty string", () => {
    withEnv(TEST_INT_VAR, "", () => {
      const result = parsePositiveIntEnv(TEST_INT_VAR, 99);
      expect(result).toBe(99);
    });
  });

  test("parses a valid positive integer", () => {
    withEnv(TEST_INT_VAR, "1234", () => {
      const result = parsePositiveIntEnv(TEST_INT_VAR, 0);
      expect(result).toBe(1234);
    });
  });

  test("throws on a non-integer value", () => {
    withEnv(TEST_INT_VAR, "not-a-number", () => {
      expect(() => parsePositiveIntEnv(TEST_INT_VAR, 0)).toThrow();
    });
  });

  test("throws on zero", () => {
    withEnv(TEST_INT_VAR, "0", () => {
      expect(() => parsePositiveIntEnv(TEST_INT_VAR, 42)).toThrow();
    });
  });
});

describe("hosted Ops shutdown", () => {
  const signal = "SIGTERM";
  const budget = 2000;
  function fixture(
    options: {
      tick?: () => Promise<void>;
      cancel?: () => void;
      stop?: () => Promise<void>;
      close?: () => Promise<void>;
    } = {}
  ) {
    const events: string[] = [];
    let now = 0;
    const timers = new Map<() => void, number>();
    const stopping = Promise.withResolvers<void>();
    let run!: () => Promise<void>;
    const container = {
      async close() {
        events.push("close");
        await options.close?.();
      },
    } as unknown as AppContainerInterface;
    let shutdown!: (reason: string) => Promise<void>;
    withEnv("__TEST_HOSTED_ENABLED", "true", () => {
      shutdown = startHostedOps({
        container,
        timeoutMs: budget,
        clock: {
          now: () => now,
          schedule(callback, ms) {
            timers.set(callback, now + ms);
            return () => timers.delete(callback);
          },
        },
        definitions: (options.cancel ? ["first", "second"] : ["fixture"]).map((name) => ({
          name,
          envPrefix: "__TEST_HOSTED",
          defaultIntervalMs: 1000,
          executeFlag: null,
          tick() {
            events.push("tick");
            return options.tick?.() ?? Promise.resolve();
          },
        })),
        schedule(callback) {
          run = callback;
          return () => {
            events.push("cancel");
            options.cancel?.();
          };
        },
        serve: () => ({
          async stop() {
            events.push("stop");
            stopping.resolve();
            await options.stop?.();
          },
        }),
        exit: (code) => events.push(`exit ${code}`),
      });
    });
    function advance(ms: number) {
      now += ms;
      for (const [callback, due] of [...timers]) {
        if (due <= now && timers.delete(callback)) callback();
      }
    }
    return { events, run, shutdown, advance, stopping: stopping.promise };
  }

  test("signals join one drain, reject queued callbacks and await server stop before close", async () => {
    const tick = Promise.withResolvers<void>();
    const stop = Promise.withResolvers<void>();

    const { events, run, shutdown, advance, stopping } = fixture({
      tick: () => tick.promise,
      stop: () => stop.promise,
    });
    const active = run();
    const first = shutdown(signal);
    const second = shutdown("SIGINT");
    expect(second).toBe(first);
    expect(events).toEqual(["tick", "cancel"]);
    tick.resolve();
    await active;
    await stopping;
    await run();
    expect(events).toEqual(["tick", "cancel", "stop"]);
    advance(budget - 1);
    stop.resolve();
    await Promise.all([first, second]);
    expect(events).toEqual(["tick", "cancel", "stop", "close", "exit 0"]);
  });

  test("a tick finishing just before the deadline can close immediately", async () => {
    const tick = Promise.withResolvers<void>();
    const { run, shutdown, events, advance } = fixture({ tick: () => tick.promise });
    const active = run();
    const done = shutdown(signal);
    await Bun.sleep(0);
    advance(budget - 2);
    await Bun.sleep(0);
    tick.resolve();
    await active;
    await Bun.sleep(0);
    advance(2);
    await done;
    expect(events).toEqual(["tick", "cancel", "stop", "close", "exit 0"]);
  });

  test("cancels all intervals even when the first throws", async () => {
    let count = 0;
    const { events, run, shutdown } = fixture({
      cancel() {
        if (++count === 1) throw new Error("cancel failed");
      },
    });
    await shutdown(signal);
    await run();
    expect(events).toEqual(["cancel", "cancel", "stop", "close", "exit 1"]);
  });

  test("a synchronous tick error releases the slot for another tick and shutdown", async () => {
    const { events, run, shutdown } = fixture({
      tick() {
        throw new Error("tick failed");
      },
    });
    await run();
    await run();
    await shutdown(signal);
    expect(events).toEqual(["tick", "tick", "cancel", "stop", "close", "exit 0"]);
  });

  for (const phase of ["tick", "stop", "close"] as const) {
    test(`exits unsuccessfully when ${phase} stalls`, async () => {
      const entered = Promise.withResolvers<void>();
      const { events, run, shutdown, advance } = fixture({
        [phase]: () => {
          entered.resolve();
          return new Promise<void>(() => {});
        },
      });
      if (phase === "tick") void run();
      const done = shutdown(signal);
      await entered.promise;
      advance(budget);
      await done;
      expect(events.filter((event) => event.startsWith("exit"))).toEqual(["exit 1"]);
    });
  }

  test("reports a rejected container close as unsuccessful", async () => {
    const { events, shutdown } = fixture({
      close: async () => {
        throw new Error("close failed");
      },
    });
    await shutdown(signal);
    expect(events).toEqual(["cancel", "stop", "close", "exit 1"]);
  });

  for (const mode of [[], ["--local-daemon"]]) {
    test(`rejects invalid drain configuration before initialization in ${mode[0] ?? "hosted mode"}`, async () => {
      const key = "OPS_DRAIN_TIMEOUT_MS";
      const original = process.env[key];
      let initialized = false;
      const container = {
        async initialize() {
          initialized = true;
          throw new Error("unexpected initialization");
        },
      } as unknown as AppContainerInterface;
      try {
        process.env[key] = "0";
        await expect(
          createOpsStartCommand(container).parseAsync(mode, { from: "user" })
        ).rejects.toThrow(key);
        expect(initialized).toBe(false);
      } finally {
        if (original === undefined) delete process.env[key];
        else process.env[key] = original;
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Integration tests: ops start command boot + health endpoint
// ---------------------------------------------------------------------------

// Live health and signal checks run via bun run test:ops (tests/ops/start-command.test.ts).

describe("OPS_LOOP_DEFINITIONS", () => {
  test("each loop declares its execute flag; only the toil miner has no dry-run", () => {
    // The flag is what makes a loop live, and a loop without a dry-run must
    // not run before something says live.
    expect(OPS_LOOP_DEFINITIONS.map((loop) => [loop.name, loop.executeFlag])).toEqual([
      ["adoption-sweeper", "ADOPTION_SWEEPER_EXECUTE"],
      ["toil-miner", "TOIL_MINER_EXECUTE"],
      ["remainder-expiry", "REMAINDER_EXPIRY_EXECUTE"],
      ["package-lifecycle", "PACKAGE_LIFECYCLE_EXECUTE"],
      ["table-writes", "TABLE_WRITES_EXECUTE"],
      ["transcript-check", "TRANSCRIPT_CHECK_EXECUTE"],
    ]);
    expect(OPS_LOOP_DEFINITIONS.filter((loop) => loop.hasDryRun === false)).toEqual([
      expect.objectContaining({ name: "toil-miner" }),
    ]);
  });
});

describe("ops start command", () => {
  test("createOpsStartCommand returns a Command named 'start'", async () => {
    const { createOpsStartCommand } = await import("./start-command");
    const cmd = createOpsStartCommand();
    expect(cmd.name()).toBe("start");
    // Verify --port and --host options are registered.
    const optionNames = cmd.options.map((o) => o.long);
    expect(optionNames).toContain("--port");
    expect(optionNames).toContain("--host");
  });

  test("createOpsCommand returns a Command named 'ops' with 'start' subcommand", async () => {
    const { createOpsCommand } = await import("./index");
    const cmd = createOpsCommand();
    expect(cmd.name()).toBe("ops");
    const subNames = cmd.commands.map((c) => c.name());
    expect(subNames).toContain("start");
  });
});

// ---------------------------------------------------------------------------
// Unit tests: adoptionSweeperTick — callsite-check container-blindness fix
// (mt#3328)
// ---------------------------------------------------------------------------

function specTexts(ids: string[], text: string) {
  return Object.fromEntries(ids.map((id) => [id, text]));
}

/**
 * Build a minimal `AppContainerInterface` fake that resolves `"taskService"`
 * to the given fake object, regardless of key. `adoptionSweeperTick` only
 * ever calls `container.get("taskService")`, so this narrow fake avoids
 * having to stub every other `AppServices` key.
 */
function makeFakeContainer(taskService: Record<string, unknown>): AppContainerInterface {
  return {
    get: (() => taskService) as AppContainerInterface["get"],
  } as unknown as AppContainerInterface;
}

/** Repo root, resolved from this test file's location (src/commands/ops/). */
const REPO_ROOT = path.resolve(__dirname, "../../..");

/**
 * Shared log-event-name constant (used by both the mt#3328 and mt#3351
 * describe blocks below) — extracted to satisfy
 * `custom/no-magic-string-duplication`.
 */
const CALLSITE_CHECK_UNAVAILABLE_EVENT = "adoption_sweeper.callsite_check_unavailable";
const DRY_RUN_PROPOSED_FILING_EVENT = "adoption_sweeper.dry_run_proposed_filing";
const POSITIVE_CONTROL_SOURCE = "positive_control";

describe("adoptionSweeperTick spec coverage", () => {
  const nowMs = Date.UTC(2026, 11, 25);
  function sweep(contents: Array<string | Error>, dates: Array<Date | string> = []) {
    const events: Parameters<typeof collectingEmitEvent>[0] = [];
    const tasks = contents.map((_, index) => ({
      id: `mt#${index + 1}`,
      status: "DONE",
      updatedAt: dates[index],
    }));
    const read = mock(async (ids: string[]) => {
      const texts: Record<string, string> = {};
      for (const id of ids) {
        const content = contents[tasks.findIndex((task) => task.id === id)];
        if (content instanceof Error) throw content;
        if (content) texts[id] = content;
      }
      return texts;
    });
    const listTasks = mock(() => tasks);
    const container = makeFakeContainer({
      getWorkspacePath: () => REPO_ROOT,
      listTasks,
      getTaskSpecTexts: read,
    });
    const run = adoptionSweeperTick(container, {
      nowMs,
      executeOverride: false,
      hasLocalRepoOverride: false,
      fetchRepoSourceSnapshotFn: async () => ({
        status: "ok",
        snapshot: {
          files: new Map([
            ["src/canary.ts", `${ADOPTION_SWEEPER_POSITIVE_CONTROL_SIGNAL_NAME}();`],
          ]),
        },
      }),
      emitEvent: collectingEmitEvent(events),
    });
    return { run, events, read, listTasks };
  }

  test("reads recent native and ISO parents together and skips historical parents", async () => {
    const recent = new Date(nowMs);
    const old = new Date(0);
    const { run, read, events, listTasks } = sweep(
      ["", "", "", ""],
      [recent, old, recent.toISOString(), old.toISOString()]
    );
    await run;
    expect(listTasks).toHaveBeenCalledWith({ status: "DONE", updatedSince: expect.any(Date) });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(["mt#1", "mt#3"]);
    expect(events).toEqual([]);
  });

  test("counts only the final parent when a short last batch fails", async () => {
    const { run, events } = sweep([...Array<string>(100).fill(""), new Error("private")]);
    await expect(run).rejects.toThrow(/^adoption_sweeper: spec read failed for 1 task$/);
    expect(events[0]?.payload).toMatchObject({
      tasksFound: 101,
      specsAbsent: 100,
      specReadFailures: 1,
    });
  });

  test("reports aggregate partial coverage across batches without exposing task data", async () => {
    const failure = new Error("private read detail");
    // A failed bulk query leaves every member of that batch unverified.
    const { run, events, read } = sweep([
      failure,
      ...Array<string>(99).fill(""),
      "",
      "private spec body",
    ]);
    await expect(run).rejects.toThrow(/^adoption_sweeper: spec read failed for 100 tasks$/);
    expect(read).toHaveBeenCalledTimes(2);
    const event = "adoption_sweeper.spec_read_failed";
    expect(events).toEqual([
      {
        level: "error",
        event,
        payload: { event, tasksFound: 102, specsRead: 1, specsAbsent: 1, specReadFailures: 100 },
      },
    ]);
  });

  // mt#6516: the database can be back by the time the host sees the aggregate failure.
  for (const [code, retry] of [
    ["CONNECT_TIMEOUT", true],
    ["28P01", false],
  ] as const) {
    test(`preserves the early retry decision for a spec read with ${code}`, async () => {
      const h = harness();
      const cause = Object.assign(new Error("private driver detail"), { code });
      const failure = new Error("private query text", { cause });
      const { run, events } = sweep([
        failure,
        ...Array<string>(99).fill(""),
        "",
        "",
        "later readable spec",
      ]);
      const error = await run.catch((reason: unknown) => reason);
      if (!(error instanceof Error)) throw new Error("Expected a failed spec read");
      expect(error.message).toBe("adoption_sweeper: spec read failed for 100 tasks");
      expect(error.cause).toBeUndefined();
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toEqual({
        event: "adoption_sweeper.spec_read_failed",
        tasksFound: 103,
        specsRead: 1,
        specsAbsent: 2,
        specReadFailures: 100,
      });

      let attempts = 0;
      const host = createOpsLoopHost({
        ...h.options,
        database: { away: () => false, answers: async () => true },
        definitions: h.options.definitions.map((definition) =>
          definition.name === ADOPTION
            ? {
                ...definition,
                tick: async () => {
                  if (++attempts === 1) throw error;
                },
              }
            : definition
        ),
      });

      expect(await host.attempt(ADOPTION)).toEqual({ ok: false });
      const failedForDatabase = h.saved.state[ADOPTION]?.failedForDatabase;
      if (retry) expect(failedForDatabase).toBe(true);
      else expect(failedForDatabase).toBeUndefined();
      await host.attempt(ADOPTION);
      expect(attempts).toBe(retry ? 2 : 1);
    });
  }

  test("finishes without a failure or proposal when a spec is absent", async () => {
    const { run, events } = sweep([""]);

    await run;

    expect(events).toEqual([]);
  });
});

describe("adoptionSweeperTick follow-up lookup", () => {
  const taskId = "mt#5544";
  const signalName = "firstExport";
  const title = `${taskId} adoption: ${signalName}`;
  const unavailable = "adoption_sweeper.follow_up_lookup_unavailable";
  const failure = /follow-up lookup unavailable for 1 signal/;

  const secondExport = "secondExport";
  const twoSignals = [signalName, secondExport];
  const sameTitle = [signalName, signalName.toUpperCase()];

  function fixture(execAsyncFn?: ExecAsyncFn, doneIds = [taskId]) {
    const tasks: Array<{ id: string; title: string; status: string }> = [];
    const events: Parameters<typeof collectingEmitEvent>[0] = [];
    let failNextLookup = false;
    let signals = [signalName];
    const lookup = mock(async (titles?: readonly string[]) => {
      if (failNextLookup) {
        failNextLookup = false;
        throw new Error("private backend detail");
      }
      return tasks.filter((task) => !titles || titles.includes(task.title.toLowerCase()));
    });
    const create = mock(async (name: string, _spec: string, opts: { status: string }) => {
      const task = { id: `mt#${tasks.length + 1}`, title: name, status: opts.status };
      tasks.push(task);
      return task;
    });
    const container = makeFakeContainer({
      getWorkspacePath: () => REPO_ROOT,
      async listTasks(opts?: { status?: string; exactTitles?: readonly string[] }) {
        if (opts?.status === "DONE") return doneIds.map((id) => ({ id, status: "DONE" }));
        return lookup(opts?.exactTitles);
      },
      getTaskSpecTexts: (ids: string[]) =>
        specTexts(ids, signals.map((name) => `export function ${name}() {}`).join("\n")),
      createTaskFromTitleAndSpec: create,
    });
    return {
      tasks,
      events,
      lookup,
      create,
      run({ failLookup = false, execute = true, names = [signalName] } = {}) {
        failNextLookup = failLookup;
        signals = names;
        return adoptionSweeperTick(container, {
          executeOverride: execute,
          execAsyncFn,
          hasLocalRepoOverride: execAsyncFn !== undefined,
          fetchRepoSourceSnapshotFn: async () => ({
            status: "ok",
            snapshot: {
              files: new Map([
                ["src/consumer.ts", "adoptedExport();"],
                ["src/canary.ts", `function ${ADOPTION_SWEEPER_POSITIVE_CONTROL_SIGNAL_NAME}() {}`],
              ]),
            },
          }),
          emitEvent: collectingEmitEvent(events),
        });
      },
    };
  }

  test("failed replay lookup preserves the committed TODO and reports only signal context", async () => {
    // mt#5544: the first create committed, but replay cannot see whether it did.
    const { tasks, events, run } = fixture();
    await run();
    const committed = [{ id: "mt#1", title, status: "TODO" }];
    expect(tasks).toEqual(committed);

    const result = await run({ failLookup: true }).catch((error: unknown) => error);
    expect(tasks).toEqual(committed);
    expect(result).toBeInstanceOf(Error);
    expect(result).toMatchObject({ message: expect.stringMatching(failure) });
    expect(events).toEqual([
      {
        level: "error",
        event: unavailable,
        payload: { event: unavailable, taskId, signalKind: "function", signalName },
      },
    ]);
  });

  test("bounds the shared follow-up query to distinct candidate titles", async () => {
    const { run, lookup } = fixture();
    await run({ names: [...sameTitle, secondExport], execute: false });
    expect(lookup.mock.calls).toEqual([
      [[title.toLowerCase(), `${taskId} adoption: ${secondExport}`.toLowerCase()]],
    ]);
  });

  test("files a genuine miss and skips a visible exact match ignoring case", async () => {
    const { tasks, run } = fixture();
    tasks.push({ id: "mt#9", title: `${title} extra`, status: "TODO" });
    await run();
    expect(tasks.map((task) => task.title)).toEqual([`${title} extra`, title]);
    tasks[1] = { id: "mt#2", title: title.toUpperCase(), status: "TODO" };
    await run();
    expect(tasks).toHaveLength(2);
  });

  test("a failed shared lookup skips both signals and recovers on the next tick", async () => {
    const { tasks, run, lookup, events } = fixture();

    // The old per-signal lookup could file the second title after an error.
    // One failed snapshot leaves neither title verified until the next tick.
    await expect(run({ failLookup: true, names: twoSignals })).rejects.toThrow(
      /follow-up lookup unavailable for 2 signal/
    );
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(tasks).toEqual([]);
    expect(events.map(({ event, payload }) => [event, payload.signalName])).toEqual([
      [unavailable, signalName],
      [unavailable, secondExport],
    ]);

    await run({ names: twoSignals });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(tasks.map((task) => task.title)).toEqual([title, `${taskId} adoption: ${secondExport}`]);
  });

  test("does not list follow-ups when every signal has a consumer", async () => {
    const { lookup, run } = fixture();

    await run({ names: ["adoptedExport"] });

    expect(lookup).not.toHaveBeenCalled();
  });

  test("dry run shares one title lookup across concurrent tasks and later batches", async () => {
    const ids = [taskId, "mt#5545", "mt#5546", "mt#5547"];
    const { tasks, lookup, run, events } = fixture(undefined, ids);

    await run({ execute: false, names: twoSignals });

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(events.map(({ payload }) => payload.proposedTitle).sort()).toEqual(
      ids.flatMap((id) => twoSignals.map((name) => `${id} adoption: ${name}`)).sort()
    );
    expect(tasks).toEqual([]);
  });

  test("records a successful filing for later signals with the same title", async () => {
    const { tasks, lookup, create, run } = fixture();

    await run({ names: sameTitle });

    expect(create).toHaveBeenCalledTimes(1);
    expect(tasks.map((task) => task.title)).toEqual([title]);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  test("concurrent copies of one task cannot file the same title twice", async () => {
    const { tasks, lookup, create, run } = fixture(undefined, [taskId, taskId]);

    await run();

    expect(create).toHaveBeenCalledTimes(1);
    expect(tasks.map((task) => task.title)).toEqual([title]);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  test("a lost create reply cannot trigger a second write in the same tick", async () => {
    const { tasks, create, lookup, run } = fixture();
    create.mockImplementationOnce(async () => {
      tasks.push({ id: "mt#1", title, status: "TODO" });
      throw new Error("reply lost after commit");
    });

    await run({ names: sameTitle });

    expect(create).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(1);
    await run();
    expect(create).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(tasks.map((task) => task.title)).toEqual([title]);
  });

  test("reports both unavailable checks in the same tick error", async () => {
    const { run, tasks } = fixture(async (command) => {
      if (command.includes(secondExport)) throw new Error("private grep detail");
      const canary = command.includes(ADOPTION_SWEEPER_POSITIVE_CONTROL_SIGNAL_NAME);
      return { stdout: canary ? "src/canary.ts" : "", stderr: "" };
    });

    const error = await run({ failLookup: true, names: twoSignals }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toMatch(failure);
    expect(message).toContain(unavailable);
    expect(message).toContain("callsite check unavailable for 1 signal");
    expect(message).toContain(CALLSITE_CHECK_UNAVAILABLE_EVENT);
    expect(message).not.toContain("private");
    expect(tasks).toHaveLength(0);
  });

  test("dry-run proposes a confirmed miss without writing", async () => {
    const { tasks, events, run } = fixture();
    await run({ execute: false });
    expect(tasks).toHaveLength(0);
    expect(events.map((entry) => entry.event)).toEqual([DRY_RUN_PROPOSED_FILING_EVENT]);
  });

  // mt#6516: a diagnostic means Git may have skipped an unreadable consumer.
  for (const exitCode of [0, 1]) {
    test(`dry-run skips an incomplete Git search with exit ${exitCode}`, async () => {
      const { run, tasks, events } = fixture(async (command) => {
        if (command.includes(ADOPTION_SWEEPER_POSITIVE_CONTROL_SIGNAL_NAME)) {
          return { stdout: "src/canary.ts\0", stderr: "" };
        }
        const stderr = "error: cannot open private file";
        if (exitCode === 1) throw Object.assign(new Error(stderr), { code: exitCode, stderr });
        return { stdout: "src/only.test.ts\0", stderr };
      });

      await expect(run({ execute: false })).rejects.toThrow(/callsite check unavailable/);
      expect(tasks).toEqual([]);
      expect(events.map(({ event }) => event)).toEqual([CALLSITE_CHECK_UNAVAILABLE_EVENT]);
      expect(events[0]?.payload.result).toEqual({
        status: "unavailable",
        reason: "Git reported an incomplete source search",
      });
    });
  }

  test("dry-run rejects an unavailable lookup without proposing or writing", async () => {
    const { tasks, events, run } = fixture();
    await expect(run({ execute: false, failLookup: true })).rejects.toThrow(failure);
    expect(tasks).toHaveLength(0);
    expect(events.map((entry) => entry.event)).toEqual([unavailable]);
  });
});

describe("adoptionSweeperTick", () => {
  test("local git-grep command failure hard-skips: distinct log event, no task creation, tick rejects", async () => {
    const createTaskSpy = mock(() => ({ id: "mt#unused", title: "unused", status: "TODO" }));
    const taskService = {
      // REPO_ROOT has a real `.git`, so the mt#3351 router selects the local
      // git-grep path (not the GitHub-API path) — this test exercises a git
      // grep INVOCATION failure (corrupted repo, git binary crash, timeout,
      // etc.), distinct from the "no .git at all" container scenario, which
      // is covered by the "container path (no local .git)" describe block
      // below.
      getWorkspacePath: () => REPO_ROOT,
      listTasks: mock(() => []),
      getTaskSpecTexts: mock((ids: string[]) => specTexts(ids, "")),
      createTaskFromTitleAndSpec: createTaskSpy,
    };
    const container = makeFakeContainer(taskService);

    // Simulates a git-grep command failure on a real repo: every invocation
    // rejects with a non-1 exit code (the mt#3328 "check could not run"
    // outcome).
    const execAsyncFn = mock(() => {
      const notARepoError = "fatal: not a git repository (or any of the parent directories): .git";
      const err = Object.assign(new Error(notARepoError), {
        code: 128,
        stderr: notARepoError,
      });
      return Promise.reject(err);
    });

    const events: Array<{
      level: "info" | "error";
      event: string;
      payload: Record<string, unknown>;
    }> = [];
    const emitEvent = collectingEmitEvent(events);

    await expect(adoptionSweeperTick(container, { execAsyncFn, emitEvent })).rejects.toThrow(
      /callsite check unavailable/
    );

    // Distinct structured event fired for the positive-control failure (never
    // converted into a silent "zero callsites" outcome). Asserted via the
    // injected sink, not a logger spy (mt#3629).
    const unavailableCalls = events.filter((e) => e.event === CALLSITE_CHECK_UNAVAILABLE_EVENT);
    expect(unavailableCalls.length).toBeGreaterThan(0);
    expect(unavailableCalls[0]?.payload).toMatchObject({ source: POSITIVE_CONTROL_SOURCE });

    // Never files a task when the check could not run.
    expect(createTaskSpy.mock.calls.length).toBe(0);
  });

  test("zero-match grep on a real repo preserves the existing unadopted (file-a-task) path", async () => {
    // A per-run-unique name: the literal name itself must NOT appear
    // anywhere in the repo's committed/on-disk source (including this very
    // test file), or the real git grep below would find a false match.
    // Assigning Date.now() to a variable first (rather than interpolating it
    // directly in the template literal) means only the variable REFERENCE
    // appears in this file's source text, not the runtime-expanded digits.
    const runSuffix = Date.now();
    const signalName = `mt3328TestOnlyZeroMatchCanarySymbol_${runSuffix}`;
    const specText = ["## Summary", "", `export function ${signalName}() {}`, ""].join("\n");

    const createTaskSpy = mock((title: string, _spec: string, _options?: unknown) => ({
      id: "mt#99999",
      title,
      status: "TODO",
    }));

    const taskService = {
      getWorkspacePath: () => REPO_ROOT,
      listTasks: mock(
        (opts?: { status?: string }) =>
          opts && opts.status === "DONE"
            ? [{ id: "mt#12345", title: "Fake done task", status: "DONE" }]
            : [] // No existing adoption follow-up task.
      ),
      getTaskSpecTexts: mock((ids: string[]) => specTexts(ids, specText)),
      createTaskFromTitleAndSpec: createTaskSpy,
    };
    const container = makeFakeContainer(taskService);

    const events: Array<{
      level: "info" | "error";
      event: string;
      payload: Record<string, unknown>;
    }> = [];
    const emitEvent = collectingEmitEvent(events);

    // No execAsyncFn override: exercises the REAL git grep against the
    // real repo. The positive control (self-referential canary) succeeds
    // because its own function is committed to start-command.ts; the
    // invented signal name is guaranteed absent from the tree, exercising
    // the genuine zero-match path (not the unavailable path).
    // executeOverride: true selects the execute (not dry-run) branch
    // directly, without touching process.env (mt#3328 review R1).
    await adoptionSweeperTick(container, { executeOverride: true, emitEvent });

    const unavailableCalls = events.filter((e) => e.event === CALLSITE_CHECK_UNAVAILABLE_EVENT);
    expect(unavailableCalls.length).toBe(0);

    expect(createTaskSpy.mock.calls.length).toBe(1);
    expect(createTaskSpy.mock.calls[0]?.[0]).toBe(`mt#12345 adoption: ${signalName}`);
  }, 30_000);

  test("dry-run mode (default) logs a proposed filing without creating a task", async () => {
    // See the sibling test above for why Date.now() is assigned to a
    // variable first rather than interpolated directly.
    const runSuffix = Date.now();
    const signalName = `mt3328TestOnlyDryRunCanarySymbol_${runSuffix}`;
    const specText = ["## Summary", "", `export function ${signalName}() {}`, ""].join("\n");

    const createTaskSpy = mock(() => ({ id: "mt#unused", title: "unused", status: "TODO" }));
    const taskService = {
      getWorkspacePath: () => REPO_ROOT,
      listTasks: mock((opts?: { status?: string }) =>
        opts && opts.status === "DONE"
          ? [{ id: "mt#54321", title: "Fake done task 2", status: "DONE" }]
          : []
      ),
      getTaskSpecTexts: mock((ids: string[]) => specTexts(ids, specText)),
      createTaskFromTitleAndSpec: createTaskSpy,
    };
    const container = makeFakeContainer(taskService);

    const events: Array<{
      level: "info" | "error";
      event: string;
      payload: Record<string, unknown>;
    }> = [];
    const emitEvent = collectingEmitEvent(events);

    // No executeOverride: exercises the real default (dry-run) directly,
    // without touching process.env (mt#3328 review R1).
    await adoptionSweeperTick(container, { emitEvent });

    // Dry-run never calls createTaskFromTitleAndSpec.
    expect(createTaskSpy.mock.calls.length).toBe(0);

    const proposedCalls = events.filter((e) => e.event === DRY_RUN_PROPOSED_FILING_EVENT);
    expect(proposedCalls.length).toBe(1);
    expect(proposedCalls[0]?.payload).toMatchObject({
      parentTaskId: "mt#54321",
      signalName,
    });
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Unit tests: mt#3351 — container-compatible callsite check (GitHub API)
// ---------------------------------------------------------------------------

const textEncoder = new TextEncoder();

/** Write `text`'s ASCII/UTF-8 bytes into `target` at `offset`, truncating at `target`'s end. */
function writeField(target: Uint8Array, text: string, offset: number): void {
  const bytes = textEncoder.encode(text);
  target.set(bytes.subarray(0, Math.min(bytes.length, target.length - offset)), offset);
}

function concatUint8Arrays(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/**
 * Build a minimal valid ustar tar entry (single 512-byte header + padded
 * content) for `path`/`content`. No `prefix` field usage — test paths here
 * are all well under the 100-byte `name` field limit.
 */
function buildTarEntry(entryPath: string, content: string): Uint8Array {
  const header = new Uint8Array(512); // zero-filled
  writeField(header, entryPath, 0);
  writeField(header, "0000644\0", 100); // mode
  writeField(header, "0000000\0", 108); // uid
  writeField(header, "0000000\0", 116); // gid
  const contentBytes = textEncoder.encode(content);
  const sizeOctal = `${contentBytes.length.toString(8).padStart(11, "0")}\0`;
  writeField(header, sizeOctal, 124); // size
  writeField(header, "00000000000\0", 136); // mtime
  header[156] = "0".charCodeAt(0); // typeflag: regular file
  writeField(header, "ustar\0", 257); // magic
  writeField(header, "00", 263); // version

  // chksum: sum of all header bytes with the chksum field itself treated as
  // ASCII spaces, then written back as 6 octal digits + NUL + space.
  writeField(header, "        ", 148);
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i] ?? 0;
  writeField(header, `${checksum.toString(8).padStart(6, "0")}\0 `, 148);

  const paddingLength = (512 - (contentBytes.length % 512)) % 512;
  return concatUint8Arrays([header, contentBytes, new Uint8Array(paddingLength)]);
}

/** Build a `.tar.gz` buffer wrapping every entry under a `<topLevelDir>/` prefix, GitHub-tarball-style. */
function buildTestTarGz(
  topLevelDir: string,
  entries: Array<{ path: string; content: string }>
): Uint8Array {
  const blocks = entries.map((e) => buildTarEntry(`${topLevelDir}/${e.path}`, e.content));
  const eofMarker = new Uint8Array(1024); // two zero blocks
  return gzipSync(concatUint8Arrays([...blocks, eofMarker]));
}

describe("adoptionSweeperPositiveControlCanary / ADOPTION_SWEEPER_POSITIVE_CONTROL_SIGNAL_NAME", () => {
  test("the canary function's name and the exported signal-name constant stay in sync", () => {
    // The coupling between this function's literal identifier and the
    // string constant is inherently manual (mt#3351 review R1 BLOCKING) —
    // the whole point of the canary is that the constant's VALUE textually
    // matches a real, grep-able identifier. This test is the structural
    // drift detector: if either is ever renamed without the other, this
    // fails immediately instead of silently breaking the positive control.
    expect(adoptionSweeperPositiveControlCanary.name).toBe(
      ADOPTION_SWEEPER_POSITIVE_CONTROL_SIGNAL_NAME
    );
  });
});

/**
 * Shared fixture constants for the `checkCallsitesInSnapshot` /
 * `extractTypeScriptSources` / `fetchRepoSourceSnapshot` suites below —
 * extracted to satisfy `custom/no-magic-string-duplication`.
 */
const SAMPLE_TS_CONTENT = "export function foo() {}";
const NESTED_TS_PATH = "src/nested/bar.ts";
const FAKE_INSTALLATION_TOKEN = "fake-installation-token";

describe("checkCallsitesInSnapshot", () => {
  const name = "sampleAction";
  const usage = `${name}()`;

  async function expectReaders(
    files: Array<{ path: string; content: string }>,
    expected: CallsiteCheckResult,
    { pattern, kind: symbolKind }: { pattern: string; kind?: SymbolKind } = {
      pattern: name,
      kind: "function",
    }
  ) {
    const snapshot = extractTypeScriptSources(buildTestTarGz("repo", files));
    const archive = checkCallsitesInSnapshot(snapshot, pattern, symbolKind);
    const result = await checkCallsites(
      async () => ({ stdout: files.map(({ path }) => `${path}\0`).join(""), stderr: "" }),
      "/repo",
      pattern,
      (text) => text,
      symbolKind,
      async (path) => {
        const file = files.find((entry) => path === `/repo/${entry.path}`);
        if (!file) throw new Error("Unknown fixture");
        return file.content;
      }
    );
    expect({ archive, host: result }).toEqual({ archive: expected, host: expected });
  }

  for (const [kind, definition, consumer] of [
    [
      "function",
      `export function ${name}(n: number): number { return n ? ${name}(n - 1) : 0; }`,
      `export const result = ${name}(3);`,
    ],
    [
      "class",
      `export class ${name} { static create(): ${name} { return new ${name}(); } }`,
      `export const instance = new ${name}();`,
    ],
  ] as const) {
    test(`host and archive skip a ${kind}'s own references but keep a same-file user`, async () => {
      const path = "packages/domain/src/declared.ts";
      const signal = { pattern: name, kind };

      await expectReaders([{ path, content: definition }], { status: "zero" }, signal);
      await expectReaders(
        [{ path, content: `${definition}\n${consumer}` }],
        { status: "found", count: 1 },
        signal
      );
    });
  }

  test("host and archive count only production symbol users across both roots", async () => {
    const user = "packages/domain/src/use.ts";
    const fixtures = [
      { path: "src/def.ts", content: "export function sampleAction() {}" },
      { path: "src/example.test.ts", content: usage },
      { path: "src/example.fixture.ts", content: usage },
      { path: "src/utils/test-utils/example.ts", content: usage },
      { path: "packages/domain/src/__tests__/other.ts", content: usage },
      { path: "packages/shared/src/test-support/example.ts", content: usage },
      { path: "src/__fixtures__/other.tsx", content: usage },
      { path: "src/unrelated.ts", content: "// sampleAction()\n sampleActionLater()" },
    ];
    await expectReaders(fixtures, { status: "zero" });
    await expectReaders([...fixtures, { path: user, content: usage }], {
      status: "found",
      count: 1,
    });
  });

  test("host and archive ignore standalone and hyphenated test fixtures", async () => {
    const fixtures = [
      "src/mcp/boot-persistence-test-fixtures.ts",
      "packages/domain/src/capacity/sign-in-fixtures.ts",
      "packages/domain/src/principal-words/fixtures.ts",
    ];

    await expectReaders(
      fixtures.map((path) => ({ path, content: usage })),
      { status: "zero" }
    );
  });

  test("host and archive exclude helpers that import Bun's test runtime", async () => {
    const helpers = [
      {
        path: "packages/domain/src/tasks/mock-backend-factory.ts",
        content: `import { mock } from "bun:test";\nexport const run = mock(() => ${usage});`,
      },
      {
        path: "src/views/helpers.tsx",
        content: `import {\n  expect as check\n} from 'bun:test';\ncheck(${usage}).toBe(1);`,
      },
    ];

    await expectReaders(helpers, { status: "zero" });
  });

  test("host and archive keep production uses beside examples of test imports", async () => {
    const example = 'import { mock } from "bun:test";';

    await expectReaders(
      [
        { path: "src/mock-server.ts", content: `// ${example}\n${usage};` },
        {
          path: "packages/domain/src/guide.ts",
          content: `const example = '${example}';\n${usage};`,
        },
      ],
      { status: "found", count: 2 }
    );
  });

  test("host and archive report an unavailable scan for unreadable imports", async () => {
    const content = `${usage};\nimport { mock } from "bun:test`;

    await expectReaders([{ path: "src/incomplete.ts", content }], {
      status: "unavailable",
      reason: "Cannot inspect a matching source's imports",
    });
  });

  test("host and archive preserve a call after an escaped slash in a regex", async () => {
    const condition = String.raw`if (/^origin\//.test(ref))`;

    await expectReaders(
      [
        { path: "packages/domain/src/branches.ts", content: `${condition} ${usage}` },
        { path: "src/comment.ts", content: `${condition} return; // ${usage}` },
      ],
      { status: "found", count: 1 }
    );
  });

  test("host and archive reject an incomplete source instead of inferring zero users", async () => {
    await expectReaders([{ path: "src/broken.ts", content: `export function ${name}(` }], {
      status: "unavailable",
      reason: "Cannot parse a matching production source",
    });
  });

  test("host and archive preserve a call between a quote in a regex and a string", async () => {
    const content = `if (/"/.test(input)) ${usage};\nconst label = "x";`;

    await expectReaders([{ path: "src/quoted.ts", content }], { status: "found", count: 1 });
  });

  test("host and archive ignore parameter declarations and other binding names", async () => {
    await expectReaders(
      [
        { path: "src/wrapper.ts", content: `export function wrapper(${name}: () => void) {}` },
        { path: "src/alias.ts", content: `const { action: ${name} } = actions;` },
        { path: "src/method.ts", content: `class Example { ${name}() {} }` },
        { path: "src/pattern.ts", content: `const matcher = /${name}/;` },
      ],
      { status: "zero" }
    );
  });

  test("host and archive count imports, property access and references in expressions", async () => {
    await expectReaders(
      [
        { path: "src/import.ts", content: `import { ${name} as action } from "./action";` },
        { path: "src/access.ts", content: `service.${usage};` },
        { path: "src/view.tsx", content: `const view = <Button onClick={${name}} />;` },
      ],
      { status: "found", count: 3 }
    );
  });

  // Raw checks and the positive control keep the original src/**/*.ts search.
  for (const pattern of [
    '"sample.action"',
    '"pull_request.opened"',
    "STATUS.DONE",
    ADOPTION_SWEEPER_POSITIVE_CONTROL_SIGNAL_NAME,
  ]) {
    test(`host and archive keep test files in the raw search for ${pattern}`, async () => {
      await expectReaders(
        [{ path: "src/example.test.ts", content: pattern }],
        { status: "found", count: 1 },
        { pattern }
      );
    });
  }

  test("host and archive leave packages and TSX out of the raw search", async () => {
    await expectReaders(
      [
        { path: "packages/domain/src/raw.ts", content: usage },
        { path: "src/view.tsx", content: usage },
      ],
      { status: "zero" },
      { pattern: name }
    );
  });

  test("an unreadable host candidate is unavailable without exposing failure details", async () => {
    const result = await checkCallsites(
      async () => ({ stdout: "src/unreadable.ts\0", stderr: "" }),
      "/repo",
      "missingCandidate",
      (text) => text,
      "function",
      async () => {
        throw Object.assign(new Error("private source path"), { code: 1 });
      }
    );
    expect(result).toEqual({
      status: "unavailable",
      reason: "Cannot read a matching production source",
    });
  });

  test("a class declaration alone is not a consumer but constructing it is", () => {
    const files = new Map([["src/model.ts", "export class SampleRecord {}"]]);
    const check = () => checkCallsitesInSnapshot({ files }, "SampleRecord", "class");
    expect(check()).toEqual({ status: "zero" });
    files.set("src/use.ts", "new SampleRecord()");
    expect(check()).toEqual({ status: "found", count: 1 });
  });

  function snapshotOf(files: Record<string, string>): RepoSourceSnapshot {
    return { files: new Map(Object.entries(files)) };
  }

  test("found: returns the count of matching files", () => {
    const snapshot = snapshotOf({
      "src/a.ts": "export function myAdoptedThing() {}",
      "src/b.ts": "import { myAdoptedThing } from './a';\nmyAdoptedThing();",
      "src/c.ts": "export function unrelated() {}",
    });

    const result = checkCallsitesInSnapshot(snapshot, "myAdoptedThing");
    expect(result).toEqual({ status: "found", count: 2 });
  });

  test("zero: returns zero when no file matches", () => {
    const snapshot = snapshotOf({ "src/a.ts": "export function somethingElse() {}" });
    const result = checkCallsitesInSnapshot(snapshot, "definitelyNotPresentSymbol");
    expect(result).toEqual({ status: "zero" });
  });

  test("unavailable: an invalid regex pattern is reported as unavailable, not zero", () => {
    const snapshot = snapshotOf({ "src/a.ts": SAMPLE_TS_CONTENT });
    // Unterminated character class — `[` means the same thing in both BRE
    // and JS regex (untouched by the BRE-to-JS escape translation below),
    // so this stays a genuine parse failure in both dialects, unlike a lone
    // `(` or `+` (see the BRE-parity test below for why those are NOT
    // invalid-pattern cases post-mt#3351).
    const result = checkCallsitesInSnapshot(snapshot, "foo[bar");
    expect(result.status).toBe("unavailable");
    if (result.status === "unavailable") {
      expect(result.reason).toMatch(/Invalid pattern/);
    }
  });

  test("BRE parity: a literal '+' in an adoption signal's callsite is found, not silently missed", () => {
    // mt#3351 review non-blocking finding: git's default BRE dialect treats
    // `+ ? | ( ) { }` as literal unless backslash-escaped; JS RegExp treats
    // them as metacharacters unless escaped — the opposite default. An
    // UNESCAPED `new RegExp("foo+bar")` means "fo" + one-or-more "o" +
    // "bar" — it does NOT expect any "+" character at all, so it would
    // FAIL to find a genuine literal "foo+bar" substring. That's the
    // DANGEROUS direction for this sweeper: a false "zero" would file a
    // bogus duplicate adoption task even though the signal IS already
    // adopted. Escaping `+` (this fix) finds the literal substring
    // correctly instead.
    const snapshot = snapshotOf({ "src/a.ts": "the callsite is foo+bar here" });
    const result = checkCallsitesInSnapshot(snapshot, "foo+bar");
    expect(result).toEqual({ status: "found", count: 1 });
  });
});

describe("extractTypeScriptSources", () => {
  test("extracts only src/**/*.ts entries and strips the top-level <owner>-<repo>-<sha>/ prefix", () => {
    const tarGz = buildTestTarGz("edobry-minsky-abc1234", [
      { path: "src/foo.ts", content: SAMPLE_TS_CONTENT },
      { path: NESTED_TS_PATH, content: "export function bar() {}" },
      { path: "docs/readme.md", content: "# not typescript" },
      { path: "src/notes.txt", content: "not a .ts file" },
    ]);

    const snapshot = extractTypeScriptSources(new Uint8Array(tarGz));

    expect(Array.from(snapshot.files.keys()).sort()).toEqual(["src/foo.ts", NESTED_TS_PATH]);
    expect(snapshot.files.get("src/foo.ts")).toBe(SAMPLE_TS_CONTENT);
    expect(snapshot.files.get(NESTED_TS_PATH)).toBe("export function bar() {}");
  });
});

describe("fetchRepoSourceSnapshot", () => {
  test("a partial archive containing the canary cannot authorize a zero result", async () => {
    const canary = buildTarEntry(
      "repo/src/canary.ts",
      ADOPTION_SWEEPER_POSITIVE_CONTROL_SIGNAL_NAME
    );
    const user = buildTarEntry("repo/packages/domain/src/use.ts", "sampleAction()");
    // A valid gzip envelope can still wrap a tar cut off before a consumer's body.
    const truncated = gzipSync(concatUint8Arrays([canary, user.subarray(0, 512)]));
    const fetchImpl = async () => new Response(new Uint8Array(truncated));

    const result = await fetchRepoSourceSnapshot({
      acquireTokenFn: async () => FAKE_INSTALLATION_TOKEN,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.status).toBe("unavailable");
  });

  test("success: extracts a snapshot from a direct 200 response (no redirect)", async () => {
    const tarGz = buildTestTarGz("edobry-minsky-def5678", [
      { path: "src/foo.ts", content: SAMPLE_TS_CONTENT },
    ]);

    const fetchImpl = mock(
      async () =>
        new Response(new Uint8Array(tarGz), {
          status: 200,
          statusText: "OK",
        })
    );

    const result = await fetchRepoSourceSnapshot({
      acquireTokenFn: async () => FAKE_INSTALLATION_TOKEN,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.snapshot.files.get("src/foo.ts")).toBe(SAMPLE_TS_CONTENT);
    }
    expect(fetchImpl.mock.calls.length).toBe(1);
  });

  test("success: follows an explicit 302 redirect, re-attaching Authorization to the redirect target", async () => {
    // Regression coverage for mt#3351 review R1 BLOCKING: GitHub's tarball
    // endpoint redirects cross-origin (api.github.com -> codeload.github.com),
    // and `fetch`'s automatic redirect-follow strips Authorization on a
    // cross-origin hop. This asserts the manual-redirect + re-attach path
    // actually resends the header to whatever URL the Location points at.
    const tarGz = buildTestTarGz("edobry-minsky-abcdef1", [
      { path: "src/foo.ts", content: SAMPLE_TS_CONTENT },
    ]);
    const redirectTarget =
      "https://codeload.github.com/edobry/minsky/legacy.tar.gz/refs/heads/main";

    const fetchImpl = mock(async (input: unknown, init?: { headers?: Record<string, string> }) => {
      if (input === redirectTarget) {
        expect(init?.headers).toMatchObject({
          Authorization: `Bearer ${FAKE_INSTALLATION_TOKEN}`,
        });
        return new Response(new Uint8Array(tarGz), { status: 200, statusText: "OK" });
      }
      return new Response(null, {
        status: 302,
        statusText: "Found",
        headers: { location: redirectTarget },
      });
    });

    const result = await fetchRepoSourceSnapshot({
      acquireTokenFn: async () => FAKE_INSTALLATION_TOKEN,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.snapshot.files.get("src/foo.ts")).toBe(SAMPLE_TS_CONTENT);
    }
    expect(fetchImpl.mock.calls.length).toBe(2);
  });

  test("unavailable: a redirect with no Location header is unavailable, never zero", async () => {
    const fetchImpl = mock(async () => new Response(null, { status: 302, statusText: "Found" }));

    const result = await fetchRepoSourceSnapshot({
      acquireTokenFn: async () => FAKE_INSTALLATION_TOKEN,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.status).toBe("unavailable");
    if (result.status === "unavailable") {
      expect(result.reason).toMatch(/no Location header/);
    }
  });

  test("unavailable: a non-ok response (simulated rate limit) is unavailable, never zero", async () => {
    const fetchImpl = mock(
      async () =>
        new Response("rate limit exceeded", {
          status: 403,
          statusText: "Forbidden",
        })
    );

    const result = await fetchRepoSourceSnapshot({
      acquireTokenFn: async () => FAKE_INSTALLATION_TOKEN,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.status).toBe("unavailable");
    if (result.status === "unavailable") {
      expect(result.reason).toMatch(/403/);
    }
  });

  test("unavailable: a thrown network error is unavailable, never zero", async () => {
    const fetchImpl = mock(async () => {
      throw new Error("getaddrinfo ENOTFOUND api.github.com");
    });

    const result = await fetchRepoSourceSnapshot({
      acquireTokenFn: async () => FAKE_INSTALLATION_TOKEN,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.status).toBe("unavailable");
    if (result.status === "unavailable") {
      expect(result.reason).toMatch(/ENOTFOUND/);
    }
  });

  test("unavailable: a token-acquisition failure is unavailable, never zero", async () => {
    const result = await fetchRepoSourceSnapshot({
      acquireTokenFn: async () => {
        throw new Error("GitHub App private key is not configured");
      },
    });

    expect(result.status).toBe("unavailable");
    if (result.status === "unavailable") {
      expect(result.reason).toMatch(/private key is not configured/);
    }
  });
});

// ---------------------------------------------------------------------------
// mt#3351 — adoptionSweeperTick routed through the container (no local .git) path
// ---------------------------------------------------------------------------

describe("adoptionSweeperTick — container path (mt#3351, no local .git)", () => {
  test("API-path unavailable (simulated 403 rate-limit) hard-skips: no task filed, tick rejects", async () => {
    const createTaskSpy = mock(() => ({ id: "mt#unused", title: "unused", status: "TODO" }));
    const taskService = {
      getWorkspacePath: () => REPO_ROOT,
      listTasks: mock(() => []),
      getTaskSpecTexts: mock((ids: string[]) => specTexts(ids, "")),
      createTaskFromTitleAndSpec: createTaskSpy,
    };
    const container = makeFakeContainer(taskService);

    const events: Array<{
      level: "info" | "error";
      event: string;
      payload: Record<string, unknown>;
    }> = [];
    const emitEvent = collectingEmitEvent(events);

    await expect(
      adoptionSweeperTick(container, {
        hasLocalRepoOverride: false, // force the container (API) path
        fetchRepoSourceSnapshotFn: async () => ({
          status: "unavailable",
          reason: "GitHub tarball fetch failed: 403 Forbidden (rate limit exceeded)",
        }),
        emitEvent,
      })
    ).rejects.toThrow(/callsite check unavailable/);

    const unavailableCalls = events.filter((e) => e.event === CALLSITE_CHECK_UNAVAILABLE_EVENT);
    expect(unavailableCalls.length).toBeGreaterThan(0);
    expect(unavailableCalls[0]?.payload).toMatchObject({ source: POSITIVE_CONTROL_SOURCE });

    // Never files a task when the check could not run.
    expect(createTaskSpy.mock.calls.length).toBe(0);
  });

  test("API-path snapshot containing the canary + a zero-callsite signal completes normally (dry-run)", async () => {
    const runSuffix = Date.now();
    const signalName = `mt3351TestOnlyContainerPathCanarySymbol_${runSuffix}`;
    const specText = ["## Summary", "", `export function ${signalName}() {}`, ""].join("\n");

    const createTaskSpy = mock(() => ({ id: "mt#unused", title: "unused", status: "TODO" }));
    const taskService = {
      getWorkspacePath: () => REPO_ROOT,
      listTasks: mock((opts?: { status?: string }) =>
        opts && opts.status === "DONE"
          ? [{ id: "mt#67890", title: "Fake done task 3", status: "DONE" }]
          : []
      ),
      getTaskSpecTexts: mock((ids: string[]) => specTexts(ids, specText)),
      createTaskFromTitleAndSpec: createTaskSpy,
    };
    const container = makeFakeContainer(taskService);

    const events: Array<{
      level: "info" | "error";
      event: string;
      payload: Record<string, unknown>;
    }> = [];
    const emitEvent = collectingEmitEvent(events);

    // The snapshot's own source contains the positive-control canary's name
    // — via the EXPORTED `ADOPTION_SWEEPER_POSITIVE_CONTROL_SIGNAL_NAME`
    // constant, not a hardcoded literal (mt#3351 review R1 BLOCKING: a
    // hardcoded copy would silently go stale if the canary were renamed) —
    // so the positive control passes; the per-task signal is absent from
    // every file, so it resolves "zero".
    const fakeSnapshot: RepoSourceSnapshot = {
      files: new Map([
        ["src/canary.ts", `function ${ADOPTION_SWEEPER_POSITIVE_CONTROL_SIGNAL_NAME}() {}`],
        ["src/unrelated.ts", "export function totallyUnrelated() {}"],
      ]),
    };

    await adoptionSweeperTick(container, {
      hasLocalRepoOverride: false,
      fetchRepoSourceSnapshotFn: async () => ({ status: "ok", snapshot: fakeSnapshot }),
      emitEvent,
    });

    const unavailableCalls = events.filter((e) => e.event === CALLSITE_CHECK_UNAVAILABLE_EVENT);
    expect(unavailableCalls.length).toBe(0);

    const proposedCalls = events.filter((e) => e.event === DRY_RUN_PROPOSED_FILING_EVENT);
    expect(proposedCalls.length).toBe(1);
    expect(proposedCalls[0]?.payload).toMatchObject({
      parentTaskId: "mt#67890",
      signalName,
    });
  });
});

// ---------------------------------------------------------------------------
// Pure-core tests: structured-event payload classification (mt#3629)
// ---------------------------------------------------------------------------

describe("classifyCallsiteCheckUnavailable (pure core)", () => {
  test("positive_control source carries the mechanism-broken explanatory message", () => {
    const result: CallsiteCheckResult = { status: "unavailable", reason: "boom" };
    const event = classifyCallsiteCheckUnavailable(POSITIVE_CONTROL_SOURCE, result);
    expect(event).toMatchObject({
      event: CALLSITE_CHECK_UNAVAILABLE_EVENT,
      source: POSITIVE_CONTROL_SOURCE,
      result,
    });
    expect(event.message).toMatch(/Positive control failed/);
    expect(event.taskId).toBeUndefined();
  });

  test("per_task_signal source carries the context fields, no mechanism message", () => {
    const result: CallsiteCheckResult = { status: "unavailable", reason: "boom" };
    const event = classifyCallsiteCheckUnavailable("per_task_signal", result, {
      taskId: "mt#1",
      signalKind: "export",
      signalName: "foo",
    });
    expect(event).toEqual({
      event: CALLSITE_CHECK_UNAVAILABLE_EVENT,
      source: "per_task_signal",
      result,
      reason: "boom",
      taskId: "mt#1",
      signalKind: "export",
      signalName: "foo",
    });
    expect(event.message).toBeUndefined();
  });

  // Reviewer-bot R1/R2 (PR #2597): the pre-extraction per-task-signal payload
  // carried `reason` at the TOP LEVEL (and had no `result` field at all) —
  // any downstream consumer (dashboard, alert, log parser) matching on a
  // top-level `reason` must keep seeing it. Pinning both directions: present
  // when the result IS "unavailable" (has a reason to mirror), absent when
  // it is not (nothing to mirror — never a bare `reason: undefined`).
  test("mirrors result.reason at the top level when the result is unavailable (backward-compat)", () => {
    const result: CallsiteCheckResult = { status: "unavailable", reason: "network timeout" };
    const event = classifyCallsiteCheckUnavailable("per_task_signal", result, {
      taskId: "mt#1",
      signalKind: "export",
      signalName: "foo",
    });
    expect(event.reason).toBe("network timeout");
  });

  test('carries no top-level reason when the result is not unavailable (e.g. status "zero")', () => {
    const result: CallsiteCheckResult = { status: "zero" };
    const event = classifyCallsiteCheckUnavailable(POSITIVE_CONTROL_SOURCE, result);
    expect("reason" in event).toBe(false);
  });
});

describe("classifyDryRunProposedFiling (pure core)", () => {
  test("builds the proposed-filing event payload", () => {
    const event = classifyDryRunProposedFiling(
      "mt#123",
      { kind: "export", name: "foo" },
      "mt#123 adoption: foo"
    );
    expect(event).toEqual({
      event: DRY_RUN_PROPOSED_FILING_EVENT,
      parentTaskId: "mt#123",
      signalKind: "export",
      signalName: "foo",
      proposedTitle: "mt#123 adoption: foo",
    });
  });
});

describe("required Ops handoff startup", () => {
  const file = ["--state-file", "/state/ops/loops.json"];
  const daemon = ["--local-daemon"];
  const complete = [...daemon, ...file];
  const modes = [
    { args: [] },
    { args: file },
    { args: daemon },
    { args: complete, adoption: "true" },
    { args: complete, adoption: "false", lifecycle: "false" },
  ];
  for (const { args, adoption, lifecycle } of modes) {
    test(`rejects incompatible handoff before initialization ${JSON.stringify({ args, adoption, lifecycle })}`, async () => {
      const key = "OPS_REQUIRED_STATE_SHA256";
      const settings: Record<string, string> = {
        OPS_EXCLUSIVE_STATE: "true",
        [key]: "a".repeat(64),
        ADOPTION_SWEEPER_ENABLED: adoption ?? "false",
        PACKAGE_LIFECYCLE_ENABLED: lifecycle ?? "true",
      };
      const saved = new Map(Object.keys(settings).map((name) => [name, process.env[name]]));
      let calls = 0;
      const container = {
        initialize: async () => {
          calls++;
          throw new Error("unexpected initialization");
        },
      } as unknown as AppContainerInterface;
      try {
        Object.assign(process.env, settings);
        await expect(
          createOpsStartCommand(container).parseAsync(args, { from: "user" })
        ).rejects.toThrow(key);
        expect(calls).toBe(0);
      } finally {
        for (const [name, value] of saved) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    });
  }
});

describe("opsLoopDefinitions", () => {
  test("passes the daemon state file to the transcript check", async () => {
    const file = "/state/ops/manual.json";
    const calls: (string | null)[] = [];
    const loops = opsLoopDefinitions(file, undefined, async (_container, _execute, state) => {
      calls.push(state);
    });
    await loops
      .find((loop) => loop.name === "transcript-check")
      ?.tick({} as AppContainerInterface, { claimedAtMs: 0, execute: false });
    expect(calls).toEqual([file]);
  });

  test("hands the daemon's state file to the table-writes tick", async () => {
    const stateFile = "/state/ops/loops.json";
    const calls: [boolean, string | null][] = [];
    const loops = opsLoopDefinitions(stateFile, async (_container, execute, file) => {
      calls.push([execute, file]);
    });
    expect(loops.map((loop) => loop.name)).toEqual(OPS_LOOP_DEFINITIONS.map((loop) => loop.name));
    const writes = loops.find((loop) => loop.name === "table-writes");
    await writes?.tick({} as AppContainerInterface, { claimedAtMs: 0, execute: true });
    expect(calls).toEqual([[true, stateFile]]);
  });
});
