/**
 * The compile of the server's own checkout when its HEAD moved.
 *
 * Every compile here is a stand-in, and git is a function that answers from a table: no process is
 * started and no checkout is read. The commits and paths are made up.
 */

// The file store is tested on the real filesystem, because writing and removing a real file is
// what it is for. Its folder comes from `mkdtempSync`, which the system makes unique, and is
// removed again. Every other test in this file keeps its warnings in memory.
/* eslint-disable custom/no-real-fs-in-tests */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  compileWarning,
  MANUAL_COMPILE_COMMAND,
  NOT_A_MINSKY_CHECKOUT,
  SESSION_COMPILE_LIMIT_MS,
  skippedSourcesWarning,
  type CheckoutCompileOutcome,
} from "@minsky/domain/compile/run-checkout-compile";
import {
  COMPILE_HOLD_LIMIT_MS,
  COMPILE_RETRY_PAUSE_MS,
  fileCompileWarningStore,
  CompileOnHeadMove,
  moveNeedsCompile,
  type CompileWarningStore,
} from "./compile-on-head-move";
import { DisconnectTracker } from "./disconnect-tracker";
import type { MinskyMCPServer } from "./server";
import {
  processRestartWait,
  setProcessStalenessDetector,
  StalenessDetector,
} from "./staleness-detector";
import { createTestServer } from "./test-support/create-test-server";
import { getToolsCallHandler } from "./test-support/tools-call-handler";

const ROOT = "/made-up/checkout";
const HEAD_A = "aaaaaaaa11111111aaaaaaaa11111111aaaaaaaa";
const HEAD_B = "bbbbbbbb22222222bbbbbbbb22222222bbbbbbbb";
const HEAD_C = "cccccccc33333333cccccccc33333333cccccccc";
const RULE_FILE = ".minsky/rules/example.mdc";
const README = "README.md";
const SERVER_FILE = "src/mcp/example.ts";
const MINUTE = 60_000;
const noPause = async () => undefined;
const COMPILED: CheckoutCompileOutcome = { status: "compiled", changedFiles: [] };
const LEFT_OUT_SOURCES = [
  { kind: "rule" as const, name: "made-up-rule", reason: "made-up reason" },
];
const LEFT_OUT: CheckoutCompileOutcome = {
  ...COMPILED,
  skippedSources: LEFT_OUT_SOURCES,
  warning: skippedSourcesWarning(LEFT_OUT_SOURCES),
};
const FAILED: CheckoutCompileOutcome = {
  status: "failed",
  warning: compileWarning("exit code 1\nmade-up compiler error"),
};

function memoryStore(initial: string | null = null): CompileWarningStore & { text: string | null } {
  const store = {
    text: initial,
    read: () => store.text,
    write: (warning: string | null) => {
      store.text = warning;
    },
  };
  return store;
}

interface Logged {
  level: "debug" | "info" | "warn";
  message: string;
}

function recordingLogger() {
  const lines: Logged[] = [];
  const at = (level: Logged["level"]) => (message: string) => void lines.push({ level, message });
  return { lines, logger: { debug: at("debug"), info: at("info"), warn: at("warn") } };
}

/** A compile whose end the test decides. */
function standInCompile() {
  const roots: string[] = [];
  const ends: Array<(outcome: CheckoutCompileOutcome) => void> = [];
  const compile = (root: string) => {
    roots.push(root);
    return new Promise<CheckoutCompileOutcome>((end) => ends.push(end));
  };
  return { compile, roots, end: (outcome: CheckoutCompileOutcome) => ends.shift()?.(outcome) };
}

/** Git as a table: the HEAD the checkout is on, and the files that differ between two commits. */
function fakeGit(startHead: string, diffs: Record<string, string[] | Error>) {
  const git = {
    head: startHead,
    exec: (command: string) => {
      if (command.startsWith("git rev-parse")) return git.head;
      const [from, to] = command.split(" ").slice(-3);
      const files = diffs[`${from}..${to}`];
      if (!files || files instanceof Error) throw files ?? new Error(`no diff for ${command}`);
      return files.join("\0");
    },
  };
  return git;
}

function watchedCheckout(
  diffs: Record<string, string[] | Error>,
  serverFiles: string[] = [],
  outcome?: CheckoutCompileOutcome
) {
  const git = fakeGit(HEAD_A, diffs);
  const standIn = standInCompile();
  const store = memoryStore();
  const { lines, logger } = recordingLogger();
  const step = new CompileOnHeadMove(ROOT, {
    compile: outcome ? async (root) => (standIn.roots.push(root), outcome) : standIn.compile,
    store,
    logger,
    pause: noPause,
  });
  const detector = new StalenessDetector(
    ROOT,
    git.exec,
    (changed) => changed.filter((file) => serverFiles.includes(file)),
    (head, changed) => step.headMoved(head, changed)
  );
  return { git, standIn, store, lines, step, detector };
}

afterEach(() => setProcessStalenessDetector(null));

describe("which moves call for a compile", () => {
  test("a changed compile input does, any other file does not", () => {
    expect(moveNeedsCompile([README, RULE_FILE])).toBe(true);
    expect(moveNeedsCompile(["packages/domain/src/example.ts"])).toBe(true);
    expect(moveNeedsCompile([README, SERVER_FILE])).toBe(false);
    expect(moveNeedsCompile([])).toBe(false);
  });

  test("a difference git could not read does", () => {
    expect(moveNeedsCompile(null)).toBe(true);
  });
});

describe("the detector's look at HEAD starts the compile", () => {
  test("a move that changes a compile input compiles once, without a restart", async () => {
    const { git, standIn, step, detector } = watchedCheckout(
      { [`${HEAD_A}..${HEAD_B}`]: [RULE_FILE] },
      [],
      COMPILED
    );

    git.head = HEAD_B;
    expect(detector.getStaleWarning(MINUTE)).toBeNull();
    await detector.settled();
    await step.settled();

    expect(standIn.roots).toEqual([ROOT]);
    expect(detector.isCurrentlyStale()).toBe(false);
  });

  test("a compile that left out a source it could not read is a stored warning naming it", async () => {
    const { git, standIn, store, step, detector } = watchedCheckout(
      { [`${HEAD_A}..${HEAD_B}`]: [RULE_FILE] },
      [],
      LEFT_OUT
    );

    git.head = HEAD_B;
    detector.getStaleWarning(MINUTE);
    await detector.settled();
    await step.settled();

    // Tried a second time, as a failed compile is: an import can fail while a pull installs.
    expect(standIn.roots).toEqual([ROOT, ROOT]);
    expect(store.text).toContain(ROOT);
    expect(store.text).toContain("- rule made-up-rule: made-up reason");
    // Was "Chats do not get that rule until its source is repaired": since mt#6318 a rule
    // source that cannot be read keeps every rule file as it was, instead of removing the rule.
    expect(store.text).toContain("Chats get the earlier text until the source is repaired");
  });

  test("a source left out only in the first attempt is no warning", async () => {
    const outcomes = [LEFT_OUT, COMPILED];
    const store = memoryStore();
    const { lines, logger } = recordingLogger();
    const step = new CompileOnHeadMove(ROOT, {
      compile: async () => outcomes.shift() ?? COMPILED,
      store,
      logger,
      pause: noPause,
    });

    step.headMoved(HEAD_B, [RULE_FILE]);
    await step.settled();

    expect(outcomes).toEqual([]);
    expect(step.takeWarning()).toBeNull();
    expect(store.text).toBeNull();
    expect(lines.filter((line) => line.level === "warn")).toEqual([]);
  });

  test("a move that changes no compile input does not compile", async () => {
    const { git, standIn, step, detector } = watchedCheckout(
      { [`${HEAD_A}..${HEAD_B}`]: [README, SERVER_FILE] },
      [SERVER_FILE],
      COMPILED
    );

    git.head = HEAD_B;
    detector.getStaleWarning(MINUTE);
    await detector.settled();
    await step.settled();

    expect(standIn.roots).toEqual([]);
    // The same move does restart the server: the two questions are answered apart.
    expect(detector.isCurrentlyStale()).toBe(true);
  });

  test("a second look at the same HEAD does not compile again", async () => {
    const { git, standIn, step, detector } = watchedCheckout(
      { [`${HEAD_A}..${HEAD_B}`]: [RULE_FILE] },
      [],
      COMPILED
    );

    git.head = HEAD_B;
    detector.getStaleWarning(MINUTE);
    await detector.settled();
    await step.settled();
    detector.getStaleWarning(2 * MINUTE);
    detector.getStaleWarning(3 * MINUTE);
    await detector.settled();
    await step.settled();

    expect(standIn.roots).toHaveLength(1);
  });

  test("a compile that failed twice is not tried again on the next look", async () => {
    const { git, standIn, step, detector } = watchedCheckout(
      { [`${HEAD_A}..${HEAD_B}`]: [RULE_FILE] },
      [],
      FAILED
    );

    git.head = HEAD_B;
    detector.getStaleWarning(MINUTE);
    await step.settled();
    detector.getStaleWarning(2 * MINUTE);
    await step.settled();

    // Two attempts for the one move, and none for the second look.
    expect(standIn.roots).toHaveLength(2);
  });

  test("the files are compared with the HEAD before, not with the one at startup", async () => {
    // B changed a rule and C put it back: against the startup HEAD nothing differs at C, yet
    // the outputs compiled at B are out of date there.
    const { git, standIn, step, detector } = watchedCheckout(
      {
        [`${HEAD_A}..${HEAD_B}`]: [RULE_FILE],
        [`${HEAD_B}..${HEAD_C}`]: [RULE_FILE],
        [`${HEAD_A}..${HEAD_C}`]: [],
      },
      [],
      COMPILED
    );

    git.head = HEAD_B;
    detector.getStaleWarning(MINUTE);
    await detector.settled();
    await step.settled();
    git.head = HEAD_C;
    detector.getStaleWarning(2 * MINUTE);
    await step.settled();

    expect(standIn.roots).toHaveLength(2);
  });

  test("a move seen while the restart is already waiting is compiled too", async () => {
    const { git, standIn, step, detector } = watchedCheckout(
      {
        [`${HEAD_A}..${HEAD_B}`]: [SERVER_FILE],
        [`${HEAD_B}..${HEAD_C}`]: [RULE_FILE],
      },
      [SERVER_FILE],
      COMPILED
    );

    git.head = HEAD_B;
    detector.getStaleWarning(MINUTE);
    await detector.settled();
    expect(detector.isCurrentlyStale()).toBe(true);
    git.head = HEAD_C;
    expect(detector.getStaleWarning(2 * MINUTE)).not.toBeNull();
    await step.settled();

    expect(standIn.roots).toEqual([ROOT]);
  });

  test("a difference that git cannot read compiles", async () => {
    const { git, standIn, step, detector } = watchedCheckout(
      { [`${HEAD_A}..${HEAD_B}`]: new Error("made-up git failure") },
      [],
      COMPILED
    );

    git.head = HEAD_B;
    detector.getStaleWarning(MINUTE);
    await step.settled();

    expect(standIn.roots).toEqual([ROOT]);
  });

  test("the look returns while a slow compile still runs", async () => {
    const { git, standIn, step, detector } = watchedCheckout({
      [`${HEAD_A}..${HEAD_B}`]: [RULE_FILE],
    });

    git.head = HEAD_B;
    detector.getStaleWarning(MINUTE);

    // The look is over and the stand-in compile has not been ended by anyone.
    expect(standIn.roots).toEqual([ROOT]);
    expect(step.isRunning()).toBe(true);

    standIn.end(COMPILED);
    await step.settled();
    expect(step.isRunning()).toBe(false);
  });
});

describe("the compile step by itself", () => {
  test("a HEAD seen while a compile runs is compiled after it, once", async () => {
    const standIn = standInCompile();
    const step = new CompileOnHeadMove(ROOT, {
      compile: standIn.compile,
      store: memoryStore(),
      logger: recordingLogger().logger,
      pause: noPause,
    });

    step.headMoved(HEAD_B, [RULE_FILE]);
    step.headMoved(HEAD_C, [RULE_FILE]);
    step.headMoved(HEAD_A, [RULE_FILE]);
    expect(standIn.roots).toHaveLength(1);

    standIn.end(COMPILED);
    await until(() => standIn.roots.length === 2);
    expect(standIn.roots).toHaveLength(2);
    standIn.end(COMPILED);
    await step.settled();

    expect(standIn.roots).toHaveLength(2);
  });

  test("a failed compile is logged and handed to one tool response", async () => {
    const store = memoryStore();
    const { lines, logger } = recordingLogger();
    const step = new CompileOnHeadMove(ROOT, {
      compile: async () => FAILED,
      store,
      logger,
      pause: noPause,
    });

    step.headMoved(HEAD_B, [RULE_FILE]);
    await step.settled();

    const logged = lines.filter((line) => line.level === "warn");
    expect(logged).toHaveLength(1);
    expect(logged[0]?.message).toContain(MANUAL_COMPILE_COMMAND);
    expect(store.text).toContain(MANUAL_COMPILE_COMMAND);

    const warning = step.takeWarning();
    expect(warning).toContain(MANUAL_COMPILE_COMMAND);
    expect(warning).toContain(ROOT);
    expect(warning).toContain(HEAD_B.slice(0, 8));
    expect(warning).toContain("made-up compiler error");
    expect(step.takeWarning()).toBeNull();
    expect(store.text).toBeNull();
  });

  test("a compile that throws is a warning as well", async () => {
    const step = new CompileOnHeadMove(ROOT, {
      compile: async () => {
        throw new Error("made-up crash");
      },
      store: memoryStore(),
      logger: recordingLogger().logger,
      pause: noPause,
    });

    step.headMoved(HEAD_B, null);
    await step.settled();

    const warning = step.takeWarning();
    expect(warning).toContain("made-up crash");
    expect(warning).toContain(MANUAL_COMPILE_COMMAND);
  });

  test("the next server process hands over a warning the last one could not", () => {
    const store = memoryStore("a warning from the process before");
    const step = new CompileOnHeadMove(ROOT, { store, logger: recordingLogger().logger });

    expect(step.takeWarning()).toBe("a warning from the process before");
    expect(store.text).toBeNull();
  });

  test("a later compile that works withdraws the warning", async () => {
    const outcomes = [FAILED, FAILED, COMPILED];
    const store = memoryStore();
    const step = new CompileOnHeadMove(ROOT, {
      compile: async () => outcomes.shift() ?? COMPILED,
      store,
      logger: recordingLogger().logger,
      pause: noPause,
    });

    step.headMoved(HEAD_B, [RULE_FILE]);
    await step.settled();
    step.headMoved(HEAD_C, [RULE_FILE]);
    await step.settled();

    expect(step.takeWarning()).toBeNull();
    expect(store.text).toBeNull();
  });

  test("a checkout that is not Minsky's source is left alone, without a warning", async () => {
    const store = memoryStore();
    const { lines, logger } = recordingLogger();
    const step = new CompileOnHeadMove(ROOT, {
      compile: async () => ({ status: "skipped", reason: NOT_A_MINSKY_CHECKOUT }),
      store,
      logger,
    });

    step.headMoved(HEAD_B, [RULE_FILE]);
    await step.settled();

    expect(step.takeWarning()).toBeNull();
    expect(store.text).toBeNull();
    expect(lines.filter((line) => line.level !== "debug")).toEqual([]);
  });

  test("a store that cannot be written does not stop the warning", async () => {
    const step = new CompileOnHeadMove(ROOT, {
      compile: async () => FAILED,
      store: {
        read: () => {
          throw new Error("made-up read failure");
        },
        write: () => {
          throw new Error("made-up write failure");
        },
      },
      logger: recordingLogger().logger,
      pause: noPause,
    });

    step.headMoved(HEAD_B, [RULE_FILE]);
    await step.settled();

    expect(step.takeWarning()).toContain(MANUAL_COMPILE_COMMAND);
  });

  test("two servers on one checkout each compile and each warn once", async () => {
    // Nothing is shared between two server processes but the checkout and the stored warning.
    const store = memoryStore();
    const first = standInCompile();
    const second = standInCompile();
    const logger = recordingLogger().logger;
    const one = new CompileOnHeadMove(ROOT, {
      compile: first.compile,
      store,
      logger,
      pause: noPause,
    });
    const two = new CompileOnHeadMove(ROOT, {
      compile: second.compile,
      store,
      logger,
      pause: noPause,
    });

    one.headMoved(HEAD_B, [RULE_FILE]);
    two.headMoved(HEAD_B, [RULE_FILE]);
    expect(first.roots).toEqual([ROOT]);
    expect(second.roots).toEqual([ROOT]);

    // The first to end fails, the other one works: the stored warning goes with the last result.
    first.end(FAILED);
    await until(() => first.roots.length === 2);
    first.end(FAILED);
    await one.settled();
    second.end(COMPILED);
    await two.settled();

    expect(store.text).toBeNull();
    expect(one.takeWarning()).toContain(MANUAL_COMPILE_COMMAND);
    expect(two.takeWarning()).toBeNull();
  });

  test("the wait for a compile is above the limit of the compile itself", () => {
    // 60 s for the compile, two reads of git status of 10 s, and 2 s for each of the three
    // processes to end once stopped.
    const attemptMs = SESSION_COMPILE_LIMIT_MS + 2 * 10_000 + 3 * 2_000;
    // Two attempts and the pause between them.
    expect(COMPILE_HOLD_LIMIT_MS).toBeGreaterThan(2 * attemptMs + COMPILE_RETRY_PAUSE_MS);
  });
});

describe("a compile that fails is tried once more", () => {
  test("a second attempt that works leaves no warning and waits the pause first", async () => {
    const outcomes = [FAILED, COMPILED];
    const pauses: number[] = [];
    const store = memoryStore();
    const { lines, logger } = recordingLogger();
    const step = new CompileOnHeadMove(ROOT, {
      compile: async () => outcomes.shift() ?? COMPILED,
      store,
      logger,
      pause: async (ms) => void pauses.push(ms),
    });

    step.headMoved(HEAD_B, [RULE_FILE]);
    await step.settled();

    expect(outcomes).toEqual([]);
    expect(pauses).toEqual([COMPILE_RETRY_PAUSE_MS]);
    expect(step.takeWarning()).toBeNull();
    expect(store.text).toBeNull();
    expect(lines.filter((line) => line.level === "warn")).toEqual([]);
  });

  test("a checkout that is not Minsky's source is not tried twice", async () => {
    let compiles = 0;
    const step = new CompileOnHeadMove(ROOT, {
      compile: async () => {
        compiles++;
        return { status: "skipped", reason: NOT_A_MINSKY_CHECKOUT };
      },
      store: memoryStore(),
      logger: recordingLogger().logger,
      pause: noPause,
    });

    step.headMoved(HEAD_B, [RULE_FILE]);
    await step.settled();

    expect(compiles).toBe(1);
  });
});

describe("the stored warning, in a real folder", () => {
  function inTemporaryFolder(run: (dir: string) => Promise<void> | void) {
    return async () => {
      const dir = mkdtempSync(join(tmpdir(), "compile-warning-store-"));
      try {
        await run(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
  }

  const failingStep = (dir: string) =>
    new CompileOnHeadMove(ROOT, {
      compile: async () => FAILED,
      store: fileCompileWarningStore(ROOT, dir),
      logger: recordingLogger().logger,
      pause: noPause,
    });

  test(
    "is written by the process that failed and read once by the next",
    inTemporaryFolder(async (dir) => {
      const store = fileCompileWarningStore(ROOT, join(dir, "not-made-yet"));
      expect(store.read()).toBeNull();

      const failed = failingStep(join(dir, "not-made-yet"));
      failed.headMoved(HEAD_B, [RULE_FILE]);
      await failed.settled();
      expect(readdirSync(join(dir, "not-made-yet"))).toHaveLength(1);
      expect(store.read()).toContain(MANUAL_COMPILE_COMMAND);

      // The next server process: it never compiled, and its first response carries the warning.
      const next = new CompileOnHeadMove(ROOT, { store, logger: recordingLogger().logger });
      expect(next.warningBlocks()).toEqual([{ type: "text", text: failed.takeWarning() ?? "" }]);
      expect(next.warningBlocks()).toEqual([]);
      expect(readdirSync(join(dir, "not-made-yet"))).toEqual([]);
      expect(store.read()).toBeNull();
    })
  );

  test(
    "keeps the warnings of two checkouts apart",
    inTemporaryFolder((dir) => {
      const one = fileCompileWarningStore(ROOT, dir);
      const other = fileCompileWarningStore("/made-up/other-checkout", dir);

      one.write("a warning for the first checkout");

      expect(other.read()).toBeNull();
      other.write(null);
      expect(one.read()).toBe("a warning for the first checkout");
    })
  );

  test(
    "a folder that cannot be made does not stop the step or lose its warning",
    inTemporaryFolder(async (dir) => {
      // A file where the folder should be: it can be neither read as a folder nor made.
      const blocked = join(dir, "a-file");
      writeFileSync(blocked, "not a folder");

      const step = failingStep(blocked);
      step.headMoved(HEAD_B, [RULE_FILE]);
      await step.settled();

      expect(step.takeWarning()).toContain(MANUAL_COMPILE_COMMAND);
      expect(
        new CompileOnHeadMove(ROOT, { store: fileCompileWarningStore(ROOT, blocked) }).takeWarning()
      ).toBeNull();
    })
  );
});

interface ServerInternals {
  server: unknown;
  compileOnHeadMove: CompileOnHeadMove;
  inFlightRequests: Map<number, { toolName: string; limitMs: number }>;
  triggerStaleSignal(sdkServer: unknown): void;
}

const LONG_TOOL = "long";

function serverWithStandInCompile() {
  DisconnectTracker.resetForTest("compile-on-head-move-test");
  const exits: number[] = [];
  const server: MinskyMCPServer = createTestServer({
    exit: (code) => exits.push(code),
    projectContext: { repositoryPath: "/mock/test-repo" },
  });
  server.addTool({ name: "quick", description: "Answers at once", handler: async () => "ok" });
  let endLong: () => void = () => undefined;
  server.addTool({
    name: LONG_TOOL,
    description: "Runs until the test ends it",
    handler: () => new Promise<string>((done) => (endLong = () => done("long done"))),
  });
  const internals = server as unknown as ServerInternals;
  const standIn = standInCompile();
  // The server's own step, as its constructor set it up, with a compile the test ends.
  Object.assign(internals.compileOnHeadMove, {
    compile: standIn.compile,
    store: memoryStore(),
    logger: recordingLogger().logger,
    pause: noPause,
  });
  const handler = getToolsCallHandler(internals.server);
  const call = async (name = "quick") =>
    (
      (await handler({ method: "tools/call", params: { name, arguments: {} } })) as {
        content: Array<{ text: string }>;
      }
    ).content.map((block) => block.text);
  return { internals, standIn, exits, call, endLong: () => endLong() };
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Waits until `condition` holds, for 5 seconds at most. */
async function until(condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 500 && !condition(); turn++) await sleep(10);
}

describe("the server around the compile", () => {
  test("answers tool calls while the compile runs, and a restart waits for it", async () => {
    const { internals, standIn, exits, call } = serverWithStandInCompile();

    internals.compileOnHeadMove.headMoved(HEAD_B, [RULE_FILE]);
    // The compile is not one of the tool calls.
    expect(internals.inFlightRequests.size).toBe(0);
    expect(await call()).toEqual(["ok"]);

    internals.triggerStaleSignal(internals.server);
    expect(processRestartWait()).toMatchObject({
      waitsFor: "running-work",
      maxWaitSeconds: COMPILE_HOLD_LIMIT_MS / 1000,
    });
    await sleep(300);
    expect(exits).toEqual([]);
    expect(await call()).toEqual(["ok"]);

    standIn.end(COMPILED);
    await until(() => exits.length > 0);
    expect(exits).toEqual([0]);
  });

  test("a tool call admitted while only the compile is waited for keeps its whole limit", async () => {
    const { internals, standIn, exits, call, endLong } = serverWithStandInCompile();

    internals.compileOnHeadMove.headMoved(HEAD_B, [RULE_FILE]);
    internals.triggerStaleSignal(internals.server);
    const long = call(LONG_TOOL);
    await until(() => internals.inFlightRequests.size === 1);
    const limitMs = [...internals.inFlightRequests.values()][0]?.limitMs ?? 0;
    // The call's own limit is far above the compile's wait, which is what makes this a test.
    expect(limitMs).toBeGreaterThan(5 * COMPILE_HOLD_LIMIT_MS);

    standIn.end(COMPILED);
    await internals.compileOnHeadMove.settled();
    await sleep(300);

    // The compile is over and the call still runs: no exit, and the latest moment of the restart
    // is the end of the call's limit, not of the compile's.
    expect(exits).toEqual([]);
    const wait = processRestartWait() as { maxWaitSeconds: number };
    expect(wait.maxWaitSeconds).toBeGreaterThan((limitMs - MINUTE) / 1000);
    expect(wait.maxWaitSeconds).toBeLessThanOrEqual(limitMs / 1000);

    endLong();
    expect(await long).toEqual(["long done"]);
    await until(() => exits.length > 0);
    expect(exits).toEqual([0]);
  });

  test("with no compile running the restart goes on in the same turn", () => {
    const { internals } = serverWithStandInCompile();

    internals.triggerStaleSignal(internals.server);

    expect((internals as unknown as { exitCommitted: boolean }).exitCommitted).toBe(true);
  });

  test("the next tool response carries the warning of a failed compile, once", async () => {
    const { internals, standIn, call } = serverWithStandInCompile();

    internals.compileOnHeadMove.headMoved(HEAD_B, [RULE_FILE]);
    expect(await call()).toEqual(["ok"]);
    standIn.end(FAILED);
    await until(() => standIn.roots.length === 2);
    standIn.end(FAILED);
    await internals.compileOnHeadMove.settled();

    const blocks = await call();
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toBe("ok");
    expect(blocks[1]).toContain(MANUAL_COMPILE_COMMAND);
    expect(blocks[1]).toContain("/mock/test-repo");
    expect(await call()).toEqual(["ok"]);
  });
});
