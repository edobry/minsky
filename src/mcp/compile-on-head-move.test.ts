/**
 * The compile of the server's own checkout when its HEAD moved.
 *
 * Every compile here is a stand-in, and git is a function that answers from a table: no process is
 * started and no checkout is read. The commits and paths are made up.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  compileWarning,
  MANUAL_COMPILE_COMMAND,
  NOT_A_MINSKY_CHECKOUT,
  SESSION_COMPILE_LIMIT_MS,
  type CheckoutCompileOutcome,
} from "@minsky/domain/compile/run-checkout-compile";
import {
  COMPILE_HOLD_LIMIT_MS,
  COMPILE_HOLD_NAME,
  CompileOnHeadMove,
  moveNeedsCompile,
  type CompileWarningStore,
} from "./compile-on-head-move";
import { DisconnectTracker } from "./disconnect-tracker";
import type { MinskyMCPServer } from "./server";
import { setProcessStalenessDetector, StalenessDetector } from "./staleness-detector";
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
const COMPILED: CheckoutCompileOutcome = { status: "compiled", changedFiles: [] };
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

  test("a failed compile is not tried again on the next look at the same HEAD", async () => {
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

    expect(standIn.roots).toHaveLength(1);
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
    const step = new CompileOnHeadMove(ROOT, { compile: async () => FAILED, store, logger });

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
    const outcomes = [FAILED, COMPILED];
    const store = memoryStore();
    const step = new CompileOnHeadMove(ROOT, {
      compile: async () => outcomes.shift() ?? COMPILED,
      store,
      logger: recordingLogger().logger,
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
    const one = new CompileOnHeadMove(ROOT, { compile: first.compile, store, logger });
    const two = new CompileOnHeadMove(ROOT, { compile: second.compile, store, logger });

    one.headMoved(HEAD_B, [RULE_FILE]);
    two.headMoved(HEAD_B, [RULE_FILE]);
    expect(first.roots).toEqual([ROOT]);
    expect(second.roots).toEqual([ROOT]);

    // The first to end fails, the other one works: the stored warning goes with the last result.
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
    const worstCaseMs = SESSION_COMPILE_LIMIT_MS + 2 * 10_000 + 3 * 2_000;
    expect(COMPILE_HOLD_LIMIT_MS).toBeGreaterThan(worstCaseMs);
  });
});

interface ServerInternals {
  server: unknown;
  compileOnHeadMove: CompileOnHeadMove;
  inFlightRequests: Map<number, { toolName: string; limitMs: number }>;
  triggerStaleSignal(sdkServer: unknown): void;
}

function serverWithStandInCompile() {
  DisconnectTracker.resetForTest("compile-on-head-move-test");
  const exits: number[] = [];
  const server: MinskyMCPServer = createTestServer({
    exit: (code) => exits.push(code),
    projectContext: { repositoryPath: "/mock/test-repo" },
  });
  server.addTool({ name: "quick", description: "Answers at once", handler: async () => "ok" });
  const internals = server as unknown as ServerInternals;
  const standIn = standInCompile();
  // The server's own step, with its hold on the restart, and a compile the test ends.
  Object.assign(internals.compileOnHeadMove, {
    compile: standIn.compile,
    store: memoryStore(),
    logger: recordingLogger().logger,
  });
  const handler = getToolsCallHandler(internals.server);
  const call = async () =>
    (
      (await handler({ method: "tools/call", params: { name: "quick", arguments: {} } })) as {
        content: Array<{ text: string }>;
      }
    ).content.map((block) => block.text);
  return { internals, standIn, exits, call };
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
    const held = [...internals.inFlightRequests.values()];
    expect(held.map((entry) => entry.toolName)).toEqual([COMPILE_HOLD_NAME]);
    expect(held[0]?.limitMs).toBe(COMPILE_HOLD_LIMIT_MS);

    expect(await call()).toEqual(["ok"]);

    internals.triggerStaleSignal(internals.server);
    // Several turns of the restart's 50 ms poll, with no other call running.
    await sleep(300);
    expect(exits).toEqual([]);
    expect(await call()).toEqual(["ok"]);

    standIn.end(COMPILED);
    await until(() => exits.length > 0);
    expect(exits).toEqual([0]);
    expect(internals.inFlightRequests.size).toBe(0);
  });

  test("the next tool response carries the warning of a failed compile, once", async () => {
    const { internals, standIn, call } = serverWithStandInCompile();

    internals.compileOnHeadMove.headMoved(HEAD_B, [RULE_FILE]);
    expect(await call()).toEqual(["ok"]);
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
