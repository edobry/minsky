/**
 * One merge at a time, each with a check of what it makes. Time is a manual clock, the database a
 * fake with PostgreSQL's advisory locks, and GitHub a base branch that is a string.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { CombinationCheckRequest, Verdict } from "./combination-check";
import { LocalQueue } from "./local-queue";
import {
  HOLD_LIMIT_MS,
  MergeTurn,
  openLockDatabase,
  WAIT_LIMIT_MS,
  type MergeTurnRequest,
} from "./merge-turn";
import type { PersistenceProvider } from "../../persistence/types";
import { UnconfiguredPersistenceProvider } from "../../persistence/unconfigured-provider";
import { MergeRefusedError } from "./patience";
import type { MergeTurnRecord, MergePhaseRecord } from "./record";
import { FakeLockServer, ManualClock, settle } from "./test-support";

const MINUTE = 60_000;
/** A commit that somebody merged without taking a turn. */
const FROM_ELSEWHERE = "main-from-elsewhere";
const PASSED: Verdict = { outcome: "passed", notes: [] };
const SWITCHED_OFF: Verdict = { outcome: "not-needed", why: "switched-off" };
const FAILS = "combination-fails";
const FAILED: Verdict = {
  outcome: "failed",
  failures: [
    {
      check: "tests",
      what: "src/a.test.ts",
      details: ["adds up"],
      baseCommits: ["abc1234 feat: Subtract instead"],
    },
  ],
  notes: [],
};

let clock: ManualClock;
let server: FakeLockServer;
let records: MergeTurnRecord[];
let phases: MergePhaseRecord[];
let sequence: number;
/** What happened, in order. */
let events: string[];
/** The newest commit of the base branch. */
let main: string;
let checks: CombinationCheckRequest[];
let check: (request: CombinationCheckRequest) => Promise<Verdict>;
let restartIsDue: boolean;
/** The newest commit of each pull request, when it is not the one that passed the gates. */
let pushed: Map<number, string>;

beforeEach(() => {
  clock = new ManualClock();
  server = new FakeLockServer(clock);
  records = [];
  phases = [];
  sequence = 0;
  events = [];
  main = "main-0";
  checks = [];
  check = async () => PASSED;
  restartIsDue = false;
  pushed = new Map();
});

afterEach(() => expect(server.crashes).toBe(0));

/** A process of its own: an MCP server, or the command line. */
function startProcess(
  database: FakeLockServer | "none" = server,
  writePhase: (row: MergePhaseRecord) => void = (row) => phases.push(row)
): MergeTurn {
  return new MergeTurn({
    clock,
    queue: new LocalQueue(clock),
    database: async () => database,
    check: (request) => {
      checks.push(request);
      return check(request);
    },
    write: (record) => records.push(record),
    evidence: { nextId: () => `attempt-${++sequence}`, write: writePhase },
    restartIsDue: () => restartIsDue,
    now: () => new Date(0),
  });
}

function pullRequest(
  number: number,
  changes: Partial<MergeTurnRequest<string>> = {}
): MergeTurnRequest<string> {
  return {
    repository: "edobry/minsky",
    pullRequest: number,
    target: {
      gated: { baseRef: "main", headSha: `head-${number}` },
      read: async () => ({
        baseRef: "main",
        baseSha: main,
        headSha: pushed.get(number) ?? `head-${number}`,
      }),
    },
    source: { url: "https://example.com/minsky.git" },
    merge: async (headSha) => {
      events.push(`merge ${number} at ${headSha} into ${main}`);
      main = `main-with-${number}`;
      return main;
    },
    ...changes,
  };
}

/** A check that takes two minutes and says when it starts and ends. */
function slowCheck(name = (request: CombinationCheckRequest) => request.target.headSha) {
  return async (request: CombinationCheckRequest): Promise<Verdict> => {
    events.push(`check ${name(request)} with ${request.target.baseSha}`);
    await new Promise<void>((resolve) => clock.after(2 * MINUTE, resolve));
    return PASSED;
  };
}

async function refusalOf(merge: Promise<unknown>): Promise<MergeRefusedError> {
  const error = await merge.then(
    () => undefined,
    (reason: unknown) => reason
  );
  if (error instanceof MergeRefusedError) return error;
  throw new Error(`not refused, but: ${error}`);
}

describe("a merge whose caller stops waiting", () => {
  test("the check passed but the turn was cancelled before any write", async () => {
    const process = startProcess("none");
    const caller = new AbortController();
    const first = process.run(
      pullRequest(1, {
        merge: () => new Promise<string>((resolve) => clock.after(166669, () => resolve("first"))),
      })
    );
    await settle();
    check = () => new Promise((resolve) => clock.after(130121, () => resolve(PASSED)));
    const second = refusalOf(
      process.run(
        pullRequest(4755, {
          signal: caller.signal,
          beforeFinalChecks: () =>
            new Promise<void>((resolve) =>
              clock.after(1238, () => {
                caller.abort();
                resolve();
              })
            ),
        })
      )
    );
    await clock.advance(166669 + 131359);
    await first;
    expect((await second).kind).toBe("waited");
    expect(records.at(-1)).toMatchObject({
      waitedMs: 166669,
      heldMs: 131359,
      check: { durationMs: 130121, outcome: "passed" },
    });
    expect(events).toEqual([]);
    const attempt = phases.filter((row) => row.pullRequest === 4755);
    expect(attempt.map((row) => row.phase)).toEqual([
      "queued",
      "checking",
      "cancelled-before-merge",
    ]);
    expect(attempt.at(-1)).toMatchObject({
      attemptId: "attempt-2",
      repository: "edobry/minsky",
      headSha: "head-4755",
      base: "main",
      baseSha: "main-0",
    });
  });

  test("cancellation after the callback starts leaves one write and a later confirmation", async () => {
    const caller = new AbortController();
    const run = startProcess().run(
      pullRequest(4, {
        signal: caller.signal,
        merge: async () => {
          events.push("sent");
          caller.abort();
          await new Promise<void>((resolve) => clock.after(100, resolve));
          return "landed";
        },
      })
    );
    await settle();
    expect(phases.at(-1)?.phase).toBe("merge-started");
    await clock.advance(100);
    expect((await run).result).toBe("landed");
    expect(events).toEqual(["sent"]);
    expect(phases.at(-1)?.phase).toBe("merged");
  });

  test("a lost callback reply stays unknown even if the caller also cancelled", async () => {
    const diagnostic = "private diagnostic";
    const caller = new AbortController();
    const run = startProcess().run(
      pullRequest(4, {
        signal: caller.signal,
        merge: async () => {
          caller.abort();
          throw new Error(diagnostic);
        },
      })
    );
    await expect(run).rejects.toThrow(diagnostic);
    expect(phases.at(-1)?.phase).toBe("unknown");
    expect(JSON.stringify(phases)).not.toContain(diagnostic);
  });

  test("a changed head is refused on a distinct attempt for the same PR", async () => {
    const process = startProcess();
    await process.run(pullRequest(4));
    pushed.set(4, "different");
    await refusalOf(process.run(pullRequest(4)));
    expect(phases.filter((row) => row.phase === "queued").map((row) => row.attemptId)).toEqual([
      "attempt-1",
      "attempt-2",
    ]);
    expect(phases.at(-1)).toMatchObject({
      phase: "refused",
      headSha: "head-4",
      attemptId: "attempt-2",
    });
    expect(events).toHaveLength(1);
  });

  test("a failed observer cannot interrupt the merge or change its outcome", async () => {
    let attempts = 0;
    const merge = startProcess("none", () => {
      attempts++;
      throw new Error("storage unavailable");
    });
    const result = await merge.run(pullRequest(6));
    expect(result.result).toBe("main-with-6");
    expect(attempts).toBe(4);
    expect(records.map((row) => row.outcome)).toEqual(["merged"]);
    expect(events).toHaveLength(1);
  });

  test("a concurrent waiter on the same head can cancel without obscuring the holder", async () => {
    const merge = startProcess("none");
    const controller = new AbortController();
    check = slowCheck();
    const holder = merge.run(pullRequest(3));
    await settle();
    const waiter = refusalOf(merge.run(pullRequest(3, { signal: controller.signal })));
    await settle();
    controller.abort();
    await clock.advance(3 * MINUTE);
    await holder;
    expect((await waiter).kind).toBe("waited");
    expect(phases.filter((row) => row.attemptId === "attempt-2").map((row) => row.phase)).toEqual([
      "queued",
      "cancelled-before-merge",
    ]);
    expect(phases.at(-1)).toMatchObject({ attemptId: "attempt-1", phase: "merged" });
  });

  test("a missing configured owner uses the actual GitHub repository from the clone", async () => {
    await startProcess().run(
      pullRequest(7, {
        repository: "undefined/undefined",
        source: { url: "https://github.com/Mixed/Case.git" },
      })
    );
    expect(phases.map((row) => row.repository)).toEqual([
      "mixed/case",
      "mixed/case",
      "mixed/case",
      "mixed/case",
    ]);
  });

  test("an unresolved owner cannot create a fictitious phase history", async () => {
    await startProcess().run(pullRequest(7, { repository: "undefined/repo" }));
    expect(phases).toEqual([]);
  });

  test("a repository URL stays out of evidence even with a target", async () => {
    await startProcess().run(pullRequest(5, { repository: "https://example.org/raw" }));
    expect(phases).toEqual([]);
  });

  test("a backend URL without a gated identity cannot enter the phase log", async () => {
    await startProcess().run(
      pullRequest(5, { repository: "https://example.org/raw", target: undefined })
    );
    expect(phases).toEqual([]);
    expect(records[0]?.outcome).toBe("merged");
  });
});

describe("two merges at once", () => {
  const inOrder = [
    "check head-1 with main-0",
    "merge 1 at head-1 into main-0",
    "check head-2 with main-with-1",
    "merge 2 at head-2 into main-with-1",
  ];

  test("in two processes: the second waits, is checked with the first, and lands too", async () => {
    check = slowCheck();
    const first = startProcess().run(pullRequest(1));
    await settle();
    const second = startProcess().run(pullRequest(2));
    await clock.advance(5 * MINUTE);

    expect(await first).toMatchObject({ result: "main-with-1", report: { waitedMs: 0 } });
    expect(await second).toMatchObject({ result: "main-with-2", report: { check: "passed" } });
    expect(events).toEqual(inOrder);
    expect(records.map(({ outcome, waitedMs }) => [outcome, waitedMs])).toEqual([
      ["merged", 0],
      ["merged", 2 * MINUTE],
    ]);
  });

  test("in one process without a database, too", async () => {
    check = slowCheck();
    const process = startProcess("none");
    const both = [process.run(pullRequest(1)), process.run(pullRequest(2))];
    await clock.advance(5 * MINUTE);
    const [first] = await Promise.all(both);
    expect(events).toEqual(inOrder);
    // Nothing holds other processes back then, and that must not go unnoticed.
    expect(first?.report.lock).toBe("process-only");
    expect(records.map(({ lock }) => lock)).toEqual(["process-only", "process-only"]);
  });

  test("into different branches: nobody waits", async () => {
    check = slowCheck();
    const release = { baseRef: "release", baseSha: "release-0", headSha: "head-2" };
    const other = { gated: release, read: async () => release };
    const both = [
      startProcess().run(pullRequest(1)),
      startProcess().run(pullRequest(2, { target: other })),
    ];
    await settle();
    expect(events).toHaveLength(2);
    await clock.advance(3 * MINUTE);
    await Promise.all(both);
  });

  test("three in one process land in the order they came", async () => {
    const process = startProcess();
    await Promise.all([3, 1, 2].map((number) => process.run(pullRequest(number))));
    expect(events.map((event) => event.split(" ")[1])).toEqual(["3", "1", "2"]);
  });

  test("one that is refused does not stop the one behind it", async () => {
    check = async ({ target }) => (target.headSha === "head-1" ? FAILED : PASSED);
    const refused = refusalOf(startProcess().run(pullRequest(1)));
    const second = startProcess().run(pullRequest(2));
    expect((await refused).kind).toBe(FAILS);
    expect((await second).result).toBe("main-with-2");
    expect(records.map(({ outcome }) => outcome).sort()).toEqual([FAILS, "merged"]);
  });
});

describe("the holder of the lock", () => {
  test("dies: the next one gets the turn, and the dead one merges nothing", async () => {
    check = slowCheck();
    const dying = refusalOf(startProcess().run(pullRequest(1)));
    await settle();
    const next = startProcess().run(pullRequest(2));
    await clock.advance(MINUTE);
    server.killHolder();
    await clock.advance(5 * MINUTE);

    expect((await next).result).toBe("main-with-2");
    expect(await dying).toMatchObject({ kind: "no-lock" });
    expect(events.filter((event) => event.startsWith("merge"))).toEqual([
      "merge 2 at head-2 into main-0",
    ]);
  });

  test("loses the lock without hearing of it: asks before it merges, and does not", async () => {
    check = async () => {
      server.forgetHolder();
      return PASSED;
    };
    const refusal = await refusalOf(startProcess().run(pullRequest(1)));
    expect(refusal).toMatchObject({ kind: "no-lock" });
    expect(refusal.message).toContain("Nothing was merged");
    expect(events).toEqual([]);
  });

  test("sends signs of life while the check runs, and stops with it", async () => {
    check = slowCheck();
    const merge = startProcess().run(pullRequest(1));
    await clock.advance(3 * MINUTE);
    await merge;
    expect(server.signs).toBeGreaterThanOrEqual(11);
    expect(server.signs).toBeLessThanOrEqual(12);
    expect(clock.pending).toBe(0);
  });

  test("a connection that breaks after the merge does not turn it into a failure", async () => {
    const merge = pullRequest(1);
    const { result } = await startProcess().run({
      ...merge,
      merge: async (headSha) => {
        const merged = await merge.merge(headSha);
        server.killHolder();
        return merged;
      },
    });
    expect(result).toBe("main-with-1");
  });
});

describe("whoever waits", () => {
  /** Has the turn for as long as anybody waits at most, and longer. */
  async function occupy(process: MergeTurn): Promise<void> {
    check = () =>
      new Promise((resolve) => clock.after(WAIT_LIMIT_MS + MINUTE, () => resolve(PASSED)));
    // The end of this one is not what these tests are about.
    void process.run(pullRequest(1)).catch(() => {});
    await settle();
  }

  test("gives up after ten minutes and names the pull request in front", async () => {
    await occupy(startProcess());
    const inOther = refusalOf(startProcess().run(pullRequest(2)));
    await clock.advance(WAIT_LIMIT_MS + 1);
    const refusal = await inOther;
    expect(refusal.kind).toBe("waited");
    expect(refusal.message).toContain("within 10 minutes. In front of it: PR #1.");
    expect(records).toMatchObject([{ pullRequest: 2, outcome: "waited", waitedMs: WAIT_LIMIT_MS }]);
  });

  test("the same within one process", async () => {
    const process = startProcess();
    await occupy(process);
    const waiting = refusalOf(process.run(pullRequest(2)));
    await clock.advance(WAIT_LIMIT_MS + 1);
    expect((await waiting).message).toContain("In front of it: PR #1.");
  });

  test("leaves the line when the caller cancels", async () => {
    const process = startProcess();
    await occupy(process);
    const caller = new AbortController();
    const cancelled = refusalOf(process.run(pullRequest(2, { signal: caller.signal })));
    const third = process.run(pullRequest(3));
    await settle();
    caller.abort();
    expect((await cancelled).message).toContain("cancelled");
    check = async () => PASSED;
    server.killHolder();
    await clock.advance(MINUTE);
    void third.catch(() => {});
    expect(events.filter((event) => event.includes(" 2 "))).toEqual([]);
  });

  test("does not join the line of a server that is about to restart", async () => {
    const process = startProcess();
    await occupy(process);
    restartIsDue = true;
    const refusal = await refusalOf(process.run(pullRequest(2)));
    expect(refusal.message).toContain("restarts for new code");
    expect(refusal.message).toContain("PR #1");
  });

  test("merges on such a server when nobody is in front", async () => {
    restartIsDue = true;
    expect((await startProcess().run(pullRequest(1))).result).toBe("main-with-1");
  });
});

test("a database that cannot be reached refuses the merge", async () => {
  server.unreachable = new Error("connect ECONNREFUSED");
  const refusal = await refusalOf(startProcess().run(pullRequest(1)));
  expect(refusal).toMatchObject({ kind: "no-lock" });
  expect(refusal.message).toContain("ECONNREFUSED");
  expect(events).toEqual([]);
});

test("a connection that breaks while it waits for the lock refuses the merge", async () => {
  check = slowCheck();
  const first = startProcess().run(pullRequest(1));
  await settle();
  const waiting = refusalOf(startProcess().run(pullRequest(2)));
  await settle();
  server.killWaiting();
  expect(await waiting).toMatchObject({ kind: "no-lock" });
  await clock.advance(3 * MINUTE);
  expect((await first).result).toBe("main-with-1");
});

describe("the check", () => {
  test("a combination that fails is refused by name, with the commits that take part", async () => {
    check = async () => FAILED;
    const { message } = await refusalOf(startProcess().run(pullRequest(1)));
    expect(message).toContain("PR #1 would break main");
    expect(message).toContain("tests: src/a.test.ts");
    expect(message).toContain("adds up");
    expect(message).toContain("abc1234 feat: Subtract instead");
    expect(events).toEqual([]);
    expect(records[0]).toMatchObject({
      outcome: FAILS,
      check: { outcome: "failed", failures: [{ check: "tests", what: "src/a.test.ts" }] },
    });
  });

  test("one without a result is no pass", async () => {
    check = async () => ({ outcome: "did-not-run", reason: "no space left on device" });
    const refusal = await refusalOf(startProcess().run(pullRequest(1)));
    expect(refusal.kind).toBe("check-did-not-run");
    expect(refusal.message).toContain("no space left on device");
    expect(events).toEqual([]);
  });

  test("the base moves meanwhile: checked again with the new base, then merged", async () => {
    check = async () => {
      if (checks.length === 1) main = FROM_ELSEWHERE;
      return PASSED;
    };
    await startProcess().run(pullRequest(1));
    expect(checks.map(({ target }) => target.baseSha)).toEqual(["main-0", FROM_ELSEWHERE]);
    expect(events).toEqual([`merge 1 at head-1 into ${FROM_ELSEWHERE}`]);
    expect(records[0]?.rounds).toBe(2);
  });

  test("the base moves during both checks: refused, because nobody checked the last one", async () => {
    check = async () => {
      main = `main-from-elsewhere-${checks.length}`;
      return PASSED;
    };
    expect(await refusalOf(startProcess().run(pullRequest(1)))).toMatchObject({ kind: "moved" });
    expect(checks).toHaveLength(2);
    expect(events).toEqual([]);
  });

  test("both checks together get no more time than one turn may take", async () => {
    check = async () => {
      if (checks.length === 1) main = FROM_ELSEWHERE;
      await new Promise<void>((resolve) => clock.after(3 * MINUTE, resolve));
      return PASSED;
    };
    const merge = startProcess().run(pullRequest(1));
    await clock.advance(10 * MINUTE);
    await merge;
    expect(checks.map(({ limitMs }) => limitMs)).toEqual([
      HOLD_LIMIT_MS,
      HOLD_LIMIT_MS - 3 * MINUTE,
    ]);
  });

  test("switched off: merges as before, whatever the base does", async () => {
    check = async () => {
      main = FROM_ELSEWHERE;
      return SWITCHED_OFF;
    };
    const { report } = await startProcess().run(pullRequest(1));
    expect(events).toEqual([`merge 1 at head-1 into ${FROM_ELSEWHERE}`]);
    expect(records[0]?.check).toMatchObject({ outcome: "not-needed", why: "switched-off" });
    expect(report).toMatchObject({ check: "not-needed", why: "switched-off", lock: "database" });
  });

  test("what it notes reaches the caller", async () => {
    check = async () => ({ outcome: "passed", notes: ["the base branch was red already"] });
    const { report } = await startProcess().run(pullRequest(1));
    expect(report.notes).toEqual(["the base branch was red already"]);
  });

  test("what it leaves behind is removed after the lock is free", async () => {
    const order: string[] = [];
    check = async ({ afterwards }) => {
      afterwards(async () => {
        const next = await startProcess().run(pullRequest(2, { target: undefined }));
        order.push(`removed after ${next.result}`);
      });
      return PASSED;
    };
    await startProcess().run(pullRequest(1));
    expect(order).toEqual(["removed after main-with-2"]);
  });

  test("a backend that cannot name the commits gets the turn without a check", async () => {
    await startProcess().run(pullRequest(1, { target: undefined }));
    expect(checks).toEqual([]);
    expect(events).toEqual(["merge 1 at undefined into main-0"]);
  });
});

describe("only the head that passed the gates is merged", () => {
  const CHANGED = "pull-request-changed";

  test("a commit that is pushed during the wait: refused before any check", async () => {
    check = slowCheck();
    const first = startProcess().run(pullRequest(1));
    await settle();
    const second = refusalOf(startProcess().run(pullRequest(2)));
    pushed.set(2, "head-2-new");
    await clock.advance(5 * MINUTE);
    await first;
    const refusal = await second;
    expect(refusal.kind).toBe(CHANGED);
    expect(refusal.message).toContain("PR #2 got a new commit");
    expect(refusal.message).not.toContain("taking turns");
    expect(checks.map(({ target }) => target.headSha)).toEqual(["head-1"]);
    expect(main).toBe("main-with-1");
  });

  test("a commit pushed during the final status read prevents the merge", async () => {
    const request = pullRequest(1, {
      beforeFinalChecks: async () => {
        pushed.set(1, "head-1-new");
      },
    });
    expect(await refusalOf(startProcess().run(request))).toMatchObject({ kind: CHANGED });
    expect(events).toEqual([]);
  });

  test("a commit that is pushed during the check: refused without a second check", async () => {
    check = async () => {
      pushed.set(1, "head-1-new");
      return PASSED;
    };
    expect(await refusalOf(startProcess().run(pullRequest(1)))).toMatchObject({ kind: CHANGED });
    expect(checks).toHaveLength(1);
    expect(events).toEqual([]);
  });

  test("the same with the check switched off", async () => {
    check = async () => {
      pushed.set(1, "head-1-new");
      return SWITCHED_OFF;
    };
    expect(await refusalOf(startProcess().run(pullRequest(1)))).toMatchObject({ kind: CHANGED });
    expect(events).toEqual([]);
  });

  test("another base branch: refused, because the turn is that of the old one", async () => {
    const now = { baseRef: "main", baseSha: main, headSha: "head-1" };
    const target = { gated: { ...now, baseRef: "task/other" }, read: async () => now };
    const refusal = await refusalOf(startProcess().run(pullRequest(1, { target })));
    expect(refusal.kind).toBe(CHANGED);
    expect(refusal.message).toContain("goes into main now");
    expect(events).toEqual([]);
  });
});

describe("the database of a process", () => {
  const refuses = async (persistence: PersistenceProvider | undefined): Promise<string> =>
    openLockDatabase(persistence).then(
      () => "not refused",
      (error: Error) => error.message
    );

  test("that was set up without one: turns within the process, and it says so", async () => {
    const none = new UnconfiguredPersistenceProvider("no Postgres connection configured");
    expect(await openLockDatabase(none)).toBe("none");
  });

  test("whose database did not come up: refused, not merged without a lock", async () => {
    const down = new UnconfiguredPersistenceProvider("no answer on port 1", true);
    expect(await refuses(down)).toContain(down.reason);
  });

  test("without any provider, or without a connection: refused", async () => {
    expect(await refuses(undefined)).toContain("no database that can lock");
    const empty = { capabilities: { sql: true }, getDatabaseConnection: async () => null };
    expect(await refuses(empty as unknown as PersistenceProvider)).toContain("no connection");
  });
});

test("an error of the merge call itself comes through as it is", async () => {
  const error = new Error("merge conflicts");
  const merge = startProcess().run(pullRequest(1, { merge: () => Promise.reject(error) }));
  expect(await merge.catch((reason: unknown) => reason)).toBe(error);
  expect(records[0]?.outcome).toBe("error");
});
