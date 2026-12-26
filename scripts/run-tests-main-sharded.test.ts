/* eslint-disable custom/no-real-fs-in-tests -- the duration-cache describe block below tests
   real fs read/write round-tripping (readDurationCache/writeDurationCache/
   collectShardDurationsSec are thin wrappers over node:fs by design); exercising real fs I/O
   IS the contract under test, mirroring src/cockpit/prod-state-cache.test.ts's identical
   justification for the same rule. */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readTextFileSync } from "@minsky/shared/fs";
import { FULL_SUITE_PER_TEST_TIMEOUT_MS } from "./spawn-with-watchdog";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  aggregateShardResults,
  assertBinPackCompleteness,
  attachShardReport,
  binPackFiles,
  collectShardDurationsSec,
  describePart,
  detectShardScopeViolations,
  formatSlowReport,
  mergeDurationsIntoCache,
  ownTimeoutsOf,
  planMainSuite,
  planShards,
  printSlowReports,
  readDurationCache,
  resolveCaseTimeoutMs,
  resolveShardCount,
  resolveShardProfile,
  resolveShardTimeoutMs,
  runShardedSuite,
  runShardsConcurrently,
  runTimedShards,
  saveShardTimings,
  shardResources,
  SLOWEST_SHOWN,
  stripAnsi,
  takePart,
  verifyShard,
  writeDurationCache,
  type ShardOutcome,
} from "./run-tests-main-sharded";
import { bunReportArgs, readBunRunReport, type BunRunReport } from "./run-tests-gated";
import { discoverTestFiles } from "./run-tests-main";

/** The JUnit report a real shard with these counts would have written. */
function reportOf(tests: number, fileCount: number, failures = 0): BunRunReport {
  const files = Array.from({ length: fileCount }, (_, i) => `src/file-${i}.test.ts`);
  return { tests, skipped: 0, failures, files };
}

// Shared `bun test` invocation args, reused across several real-subprocess
// tests below.
// mt#3704 — see run-tests-main.test.ts for why this derives from the constant.
const BUN_TEST_PRELOAD_ARGS = [
  "--preload",
  "./tests/setup.ts",
  `--timeout=${FULL_SUITE_PER_TEST_TIMEOUT_MS}`,
];

// The real, currently-existing file pair in this repo whose relative paths
// exhibit the R1-review-discovered substring collision (see
// run-tests-main-sharded.ts's header docstring / `detectShardScopeViolations`
// for the full explanation): `REAL_COLLISION_SHORT_PATH` is a literal
// substring of `REAL_COLLISION_LONG_PATH`.
const REAL_COLLISION_SHORT_PATH = "src/composition/container.test.ts";
const REAL_COLLISION_LONG_PATH = "packages/domain/src/composition/container.test.ts";

// ---------------------------------------------------------------------------
// resolveShardCount / resolveShardTimeoutMs
// ---------------------------------------------------------------------------

describe("resolveShardProfile", () => {
  it("keeps local history and forwards test arguments by default", () => {
    const local = { "local.test.ts": 999 };
    const args = ["--only-failures"];
    expect(resolveShardProfile(args, () => local)).toEqual({
      durations: local,
      updateLocal: true,
      testArgs: args,
    });
  });

  it("uses fixed weights in CI without reading or overwriting local history", () => {
    const args = ["--only-failures", "--ci-shards"];
    const profile = resolveShardProfile(args, () => {
      throw new Error("Unexpected local timing read");
    });
    expect(profile.updateLocal).toBe(false);
    expect(profile.testArgs).toEqual(["--only-failures"]);
    const entries = Object.entries(profile.durations);
    expect(entries.length).toBeGreaterThan(1);
    for (const [, duration] of entries) {
      expect(Number.isSafeInteger(duration) && duration > 0).toBe(true);
    }

    // Simulate one deletion and an addition. Only discovery decides membership.
    const paths = entries.slice(1).map(([path]) => path);
    paths.push("new.test.ts");
    const first = planShards(paths, 2, args, () => ({})).shards;
    const second = planShards(paths, 2, args, () => ({ "new.test.ts": 10000 })).shards;
    expect(first).toEqual(
      binPackFiles(
        paths.map((path) => ({ path, durationMs: profile.durations[path] ?? 0 })),
        2
      )
    );
    expect(first).toEqual(second);
    expect(first.flat().sort()).toEqual([...paths].sort());
  });
});

describe("parts of the main suite", () => {
  const FIXED = "--ci-shards";
  const partsOf = (files: string[], count: number) =>
    Array.from({ length: count }, (_, i) =>
      planMainSuite(files, [FIXED, `--part=${i + 1}/${count}`])
    );

  it.each([1, 2, 3])("%i part(s) hold every test file once, a new one included", (count) => {
    const files = [...discoverTestFiles(), "scripts/has-no-weight-yet.test.ts"].sort();
    const parts = partsOf(files, count);

    // What the processes of each part are given.
    const given = parts.map(({ shards }) => shards.flat().sort());
    expect(given.flat().sort()).toEqual(files);
    // Every part plans the same split, and runs its own entry of it.
    for (const { part } of parts) {
      expect(part?.plan.map((own) => [...own].sort())).toEqual(given);
    }
    // No part gets more than its share of the time that the weights record.
    const { durations } = resolveShardProfile([FIXED]);
    const loads = given.map((own) => own.reduce((sum, file) => sum + (durations[file] ?? 0), 0));
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThan(5_000);
  });

  it("without --part, plans the whole suite", () => {
    const files = ["a.test.ts", "b.test.ts", "c.test.ts"];
    const { part, shards } = planMainSuite(files, [], () => ({}));
    expect(part).toBeUndefined();
    expect(shards.flat().sort()).toEqual(files);
  });

  it("needs the fixed weights, which every machine has", () => {
    expect(() => planMainSuite(["a.test.ts"], ["--part=1/1"])).toThrow("--part needs --ci-shards");
  });

  it("refuses more parts than there are files", () => {
    expect(() => partsOf(["a.test.ts", "b.test.ts"], 3)).toThrow("into 3 parts, only into 2");
  });

  it.each([
    [["--part"]],
    [["--part", "1/2"]],
    [["--part="]],
    [["--part=1"]],
    [["--part=0/2"]],
    [["--part=3/2"]],
    [["--part=1/2/3"]],
    [["--part=1.5/2"]],
    [["--part=1/2", "--part=2/2"]],
  ])("refuses %j", (args) => {
    expect(() => takePart(args)).toThrow("--part takes one <index>/<count>");
  });

  it("takes --part out of the arguments for bun", () => {
    expect(takePart(["--dots", "--part=2/3"])).toEqual({
      part: { index: 2, count: 3 },
      rest: ["--dots"],
    });
    expect(takePart(["--dots"])).toEqual({ rest: ["--dots"] });
  });
});

describe("describePart", () => {
  const plan = [["b.test.ts", "a.test.ts"], ["c.test.ts"]];
  const ran = (files: string[]) => describePart(plan, 1, files, 7);

  it("shows whether a part ran its own files, in any order", () => {
    const own = ran(["a.test.ts", "b.test.ts"]);
    expect(own).toMatchObject({ part: 1, files: 2, tests: 7 });
    expect(own.plan).toHaveLength(2);
    expect(own.ran).toBe(own.plan[0] ?? "");
  });

  it.each([
    ["left one out", ["a.test.ts"]],
    ["ran one twice", ["a.test.ts", "b.test.ts", "b.test.ts"]],
    ["ran one of another part", ["a.test.ts", "b.test.ts", "c.test.ts"]],
  ])("shows when it %s", (_what, files) => {
    const { plan: planned, ran: actual } = ran(files);
    expect(planned).not.toContain(actual);
  });
});

describe("saveShardTimings", () => {
  it("keeps a seeded cache byte-for-byte in CI and merges the same report locally", () => {
    const seed = '{ "stale.test.ts": 84 }\n';
    let bytes = seed;
    const read = () => JSON.parse(bytes) as Record<string, number>;
    const write = (cache: Record<string, number>) => {
      bytes = JSON.stringify(cache);
    };
    const report = () => new Map([["fresh.test.ts", 1.25]]);

    const paths = ["fresh.test.ts"];
    saveShardTimings(planShards(paths, 1, ["--ci-shards"], read), report, write);
    expect(bytes).toBe(seed);

    saveShardTimings(planShards(paths, 1, [], read), report, write);
    expect(read()).toEqual({ "stale.test.ts": 84, "fresh.test.ts": 1250 });
  });
});

describe("resolveShardCount", () => {
  const originalOverride = process.env.TEST_SHARD_COUNT;
  afterEach(() => {
    if (originalOverride === undefined) delete process.env.TEST_SHARD_COUNT;
    else process.env.TEST_SHARD_COUNT = originalOverride;
  });

  it("defaults to the provided cpu count, capped to the file count", () => {
    delete process.env.TEST_SHARD_COUNT;
    expect(resolveShardCount(100, 8)).toBe(8);
    expect(resolveShardCount(4, 8)).toBe(4); // capped: never more shards than files
  });

  it("never returns less than 1", () => {
    delete process.env.TEST_SHARD_COUNT;
    expect(resolveShardCount(0, 8)).toBe(1);
  });

  it("respects a valid TEST_SHARD_COUNT override", () => {
    process.env.TEST_SHARD_COUNT = "3";
    expect(resolveShardCount(100, 16)).toBe(3);
  });

  it("caps an override larger than the file count", () => {
    process.env.TEST_SHARD_COUNT = "50";
    expect(resolveShardCount(5, 16)).toBe(5);
  });

  it("throws on a non-integer or non-positive override", () => {
    process.env.TEST_SHARD_COUNT = "not-a-number";
    expect(() => resolveShardCount(10, 8)).toThrow();
    process.env.TEST_SHARD_COUNT = "0";
    expect(() => resolveShardCount(10, 8)).toThrow();
    process.env.TEST_SHARD_COUNT = "-1";
    expect(() => resolveShardCount(10, 8)).toThrow();
    process.env.TEST_SHARD_COUNT = "2.5";
    expect(() => resolveShardCount(10, 8)).toThrow();
  });
});

describe("resolveShardTimeoutMs", () => {
  const originalOverride = process.env.TEST_SHARD_TIMEOUT_MS;
  afterEach(() => {
    if (originalOverride === undefined) delete process.env.TEST_SHARD_TIMEOUT_MS;
    else process.env.TEST_SHARD_TIMEOUT_MS = originalOverride;
  });

  it("defaults to 5 minutes when unset", () => {
    delete process.env.TEST_SHARD_TIMEOUT_MS;
    expect(resolveShardTimeoutMs()).toBe(5 * 60 * 1000);
  });

  it("respects a valid override", () => {
    process.env.TEST_SHARD_TIMEOUT_MS = "12345";
    expect(resolveShardTimeoutMs()).toBe(12345);
  });

  it("throws on a non-positive or non-numeric override", () => {
    process.env.TEST_SHARD_TIMEOUT_MS = "0";
    expect(() => resolveShardTimeoutMs()).toThrow();
    process.env.TEST_SHARD_TIMEOUT_MS = "-5";
    expect(() => resolveShardTimeoutMs()).toThrow();
    process.env.TEST_SHARD_TIMEOUT_MS = "nope";
    expect(() => resolveShardTimeoutMs()).toThrow();
  });
});

// ---------------------------------------------------------------------------
// stripAnsi (production-hardening requirement #2)
// ---------------------------------------------------------------------------

describe("stripAnsi", () => {
  it("strips ANSI color codes captured from a REAL `FORCE_COLOR=1 bun test` failure line", () => {
    // Captured empirically during mt#2990 implementation: `1 fail` wrapped in
    // a red-color escape, with a reset code immediately after "fail" -- this
    // is the exact byte sequence that defeats FAIL_LINE_PATTERN's `$` anchor
    // if not stripped first.
    const raw = "\x1b[31m 1 fail\x1b[0m";
    expect(stripAnsi(raw)).toBe(" 1 fail");
  });

  it("strips ANSI codes from a colorized completion-summary line without altering the text", () => {
    const raw = "Ran \x1b[1m5\x1b[0m tests across \x1b[1m2\x1b[0m files. \x1b[2m[12.00ms]\x1b[0m";
    expect(stripAnsi(raw)).toBe("Ran 5 tests across 2 files. [12.00ms]");
  });

  it("is a no-op on plain text", () => {
    const plain = "5 pass\n0 fail\nRan 5 tests across 2 files.";
    expect(stripAnsi(plain)).toBe(plain);
  });
});

// ---------------------------------------------------------------------------
// Bin-packing completeness assertion (hardening requirement #5)
// ---------------------------------------------------------------------------

describe("assertBinPackCompleteness", () => {
  const files = [
    { path: "a.test.ts", durationMs: 10 },
    { path: "b.test.ts", durationMs: 10 },
    { path: "c.test.ts", durationMs: 10 },
  ];

  it("does not throw for a complete, non-duplicated assignment", () => {
    expect(() =>
      assertBinPackCompleteness(files, [["a.test.ts"], ["b.test.ts", "c.test.ts"]])
    ).not.toThrow();
  });

  it("throws when a file is dropped (never assigned to any shard)", () => {
    expect(() => assertBinPackCompleteness(files, [["a.test.ts"], ["b.test.ts"]])).toThrow(
      /dropped/
    );
  });

  it("throws when a file is duplicated across shards", () => {
    expect(() =>
      assertBinPackCompleteness(files, [
        ["a.test.ts", "b.test.ts"],
        ["b.test.ts", "c.test.ts"],
      ])
    ).toThrow(/duplicate/);
  });

  it("throws when a shard contains a phantom file not present in the input", () => {
    expect(() =>
      assertBinPackCompleteness(files, [["a.test.ts", "b.test.ts", "c.test.ts", "ghost.test.ts"]])
    ).toThrow(/not present in the input/);
  });
});

describe("binPackFiles (production wrapper over the prototype's validated LPT algorithm)", () => {
  it("balances known-duration files and asserts completeness", () => {
    const files = [
      { path: "a.test.ts", durationMs: 5 },
      { path: "b.test.ts", durationMs: 5 },
      { path: "c.test.ts", durationMs: 5 },
      { path: "d.test.ts", durationMs: 5 },
    ];
    const shards = binPackFiles(files, 2);
    expect(shards).toHaveLength(2);
    const allAssigned = shards.flat().sort();
    expect(allAssigned).toEqual(["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts"]);
  });

  it("delegates the shardCount<1 guard to the core algorithm", () => {
    expect(() => binPackFiles([], 0)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// detectShardScopeViolations -- cross-shard leakage backstop (R1 review)
// ---------------------------------------------------------------------------

describe("detectShardScopeViolations", () => {
  it("returns an empty array when actualFiles is a subset of assignedFiles", () => {
    expect(detectShardScopeViolations(["a.test.ts", "b.test.ts"], ["a.test.ts"])).toEqual([]);
    expect(
      detectShardScopeViolations(["a.test.ts", "b.test.ts"], ["a.test.ts", "b.test.ts"])
    ).toEqual([]);
  });

  it("reports files that ran but were not assigned", () => {
    expect(
      detectShardScopeViolations(
        [REAL_COLLISION_SHORT_PATH],
        [REAL_COLLISION_SHORT_PATH, REAL_COLLISION_LONG_PATH]
      )
    ).toEqual([REAL_COLLISION_LONG_PATH]);
  });

  it("returns an empty array for an empty actualFiles list", () => {
    expect(detectShardScopeViolations(["a.test.ts"], [])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// verifyShard -- ANSI + stream-separation hardening (requirements #2, #4)
// ---------------------------------------------------------------------------

describe("verifyShard", () => {
  it("passes a healthy shard using only stderr", () => {
    const healthy: ShardOutcome = {
      label: "shard-a",
      stdout: "bun test v1.2.21 (7c45ed97)\n",
      stderr: "5 pass\n0 fail\n10 expect() calls\nRan 5 tests across 2 files. [12.00ms]\n",
      exitCode: 0,
      timedOut: false,
      report: reportOf(5, 2),
    };
    const v = verifyShard(healthy);
    expect(v.passed).toBe(true);
    expect(v.testCount).toBe(5);
    expect(v.fileCount).toBe(2);
    expect(v.failCount).toBe(0);
  });

  it("parses correctly even when stderr is wrapped in ANSI color codes", () => {
    const colored: ShardOutcome = {
      label: "shard-colored",
      stdout: "",
      stderr:
        "\x1b[32m 4 pass\x1b[0m\n\x1b[31m 1 fail\x1b[0m\n1 expect() calls\nRan 5 tests across 2 files.\n",
      exitCode: 1,
      timedOut: false,
      report: reportOf(5, 2, 1),
    };
    const v = verifyShard(colored);
    expect(v.passed).toBe(false);
    expect(v.failCount).toBe(1);
  });

  it("uses ONLY stderr -- a misleading/fabricated summary on stdout is ignored", () => {
    const misleadingStdout: ShardOutcome = {
      label: "shard-b",
      // A fabricated, WRONG summary on stdout must never be trusted.
      stdout: "Ran 999 tests across 1 files.\n0 fail\n",
      stderr: "", // real bun output never leaves stderr empty on a genuine run
      exitCode: 0,
      timedOut: false,
      report: reportOf(999, 1),
    };
    const v = verifyShard(misleadingStdout);
    expect(v.passed).toBe(false);
    expect(v.reason).toMatch(/no completion summary/);
  });

  it("FAILS a shard with no completion summary on stderr even though it exited 0 (mt#2665 signature)", () => {
    const truncated: ShardOutcome = {
      label: "shard-c",
      stdout: "",
      stderr: '{"message":"mcp_disconnect","serverName":"srv"}\n',
      exitCode: 0,
      timedOut: false,
    };
    const v = verifyShard(truncated);
    expect(v.passed).toBe(false);
    expect(v.reason).toMatch(/no completion summary/);
  });

  it("fails closed when the summary is present but the fail-count line is missing", () => {
    const malformed: ShardOutcome = {
      label: "shard-d",
      stdout: "",
      stderr: "Ran 2 tests across 1 file. [1.00ms]\n",
      exitCode: 0,
      timedOut: false,
      report: reportOf(2, 1),
    };
    const v = verifyShard(malformed);
    expect(v.passed).toBe(false);
    expect(v.reason).toMatch(/fail-closed/);
  });

  it("fails a shard whose non-zero exit contradicts a clean-looking summary", () => {
    const contradictory: ShardOutcome = {
      label: "shard-f",
      stdout: "",
      stderr: "2 pass\n0 fail\n4 expect() calls\nRan 2 tests across 1 file. [2.00ms]\n",
      exitCode: 1,
      timedOut: false,
      report: reportOf(2, 1),
    };
    const v = verifyShard(contradictory);
    expect(v.passed).toBe(false);
    expect(v.reason).toMatch(/non-zero exit contradicts/);
  });

  it("handles the singular 'file' form (no trailing s)", () => {
    const single: ShardOutcome = {
      label: "shard-g",
      stdout: "",
      stderr: "1 pass\n0 fail\n2 expect() calls\nRan 1 tests across 1 file. [1.00ms]\n",
      exitCode: 0,
      timedOut: false,
      report: reportOf(1, 1),
    };
    expect(verifyShard(single).passed).toBe(true);
  });

  it(
    "handles the REAL singular 'test' form too (no trailing s, mt#3014 finding): bun " +
      "independently pluralizes the test count, so a shard whose combined output has exactly " +
      'one test prints "Ran 1 test across 1 file." -- confirmed empirically against the pinned ' +
      "bun 1.2.21, distinct from the already-covered singular-FILE case above",
    () => {
      const single: ShardOutcome = {
        label: "shard-h",
        stdout: "",
        stderr: "1 pass\n0 fail\n1 expect() calls\nRan 1 test across 1 file. [1.00ms]\n",
        exitCode: 0,
        timedOut: false,
        report: reportOf(1, 1),
      };
      expect(verifyShard(single).passed).toBe(true);
    }
  );

  it("FAILS immediately on timedOut, without inspecting output text (requirement #1)", () => {
    const timedOut: ShardOutcome = {
      label: "shard-hung",
      // Even if the output happens to LOOK healthy, timedOut must dominate.
      stdout: "",
      stderr: "5 pass\n0 fail\nRan 5 tests across 2 files.\n",
      exitCode: 0,
      timedOut: true,
      report: reportOf(5, 2),
    };
    const v = verifyShard(timedOut);
    expect(v.passed).toBe(false);
    expect(v.reason).toMatch(/timeout/);
  });

  it("FAILS on a scope violation even though the output otherwise looks healthy (R1 review backstop)", () => {
    const leaked: ShardOutcome = {
      label: "shard-leaked",
      stdout: "",
      stderr: "6 pass\n0 fail\nRan 6 tests across 2 files.\n",
      exitCode: 0,
      timedOut: false,
      report: reportOf(6, 2),
      scopeViolationFiles: [REAL_COLLISION_LONG_PATH],
    };
    const v = verifyShard(leaked);
    expect(v.passed).toBe(false);
    expect(v.reason).toMatch(/cross-shard/);
  });

  it("does not fail on an empty scopeViolationFiles array", () => {
    const clean: ShardOutcome = {
      label: "shard-clean",
      stdout: "",
      stderr: "1 pass\n0 fail\nRan 1 tests across 1 file.\n",
      exitCode: 0,
      timedOut: false,
      report: reportOf(1, 1),
      scopeViolationFiles: [],
      missingFiles: [],
    };
    expect(verifyShard(clean).passed).toBe(true);
  });

  it("FAILS a shard whose own report omits a file it was assigned", () => {
    const incomplete: ShardOutcome = {
      label: "shard-incomplete",
      stdout: "",
      stderr: "1 pass\n0 fail\nRan 1 tests across 1 file.\n",
      exitCode: 0,
      timedOut: false,
      report: reportOf(1, 1),
      missingFiles: ["src/never-ran.test.ts"],
    };
    const v = verifyShard(incomplete);
    expect(v.passed).toBe(false);
    expect(v.reason).toContain("src/never-ran.test.ts");
  });
});

// ---------------------------------------------------------------------------
// aggregateShardResults -- contract fidelity with the CI/pre-push grep gate
// (hardening requirement #6)
// ---------------------------------------------------------------------------

describe("aggregateShardResults", () => {
  const healthyA: ShardOutcome = {
    label: "shard-a",
    stdout: "",
    stderr: "5 pass\n0 fail\n10 expect() calls\nRan 5 tests across 2 files. [12.00ms]\n",
    exitCode: 0,
    timedOut: false,
    report: reportOf(5, 2),
  };
  const healthyB: ShardOutcome = {
    label: "shard-b",
    stdout: "",
    stderr: "3 pass\n0 fail\n6 expect() calls\nRan 3 tests across 1 file. [8.00ms]\n",
    exitCode: 0,
    timedOut: false,
    report: reportOf(3, 1),
  };
  const truncated: ShardOutcome = {
    label: "shard-c",
    stdout: "",
    stderr: '{"message":"mcp_disconnect","serverName":"srv"}\n',
    exitCode: 0,
    timedOut: false,
  };

  it("aggregates all-healthy shards to an overall PASS with correct sums", () => {
    const result = aggregateShardResults([healthyA, healthyB]);
    expect(result.passed).toBe(true);
    expect(result.totalTests).toBe(8);
    expect(result.totalFiles).toBe(3);
    expect(result.totalFail).toBe(0);
  });

  it("mt#2981/mt#2990 acceptance test: a truncated shard mixed with healthy shards fails the WHOLE run", () => {
    const result = aggregateShardResults([healthyA, truncated, healthyB]);
    expect(result.passed).toBe(false);
    expect(result.shardResults.find((r) => r.label === "shard-c")?.passed).toBe(false);
    expect(result.shardResults.find((r) => r.label === "shard-a")?.passed).toBe(true);
    expect(result.shardResults.find((r) => r.label === "shard-b")?.passed).toBe(true);
  });

  it("totals the shards' own counts when one shard's output opens with nested summaries (mt#5639)", () => {
    // The shape of CI job 157392492823's shard 6, which was reported as 1 test and 0 failures.
    const nested =
      " 1 pass\n 0 fail\n 1 expect() calls\nRan 1 test across 1 file. [3.00ms]\n\n" +
      " 17 pass\n 0 fail\n 49 expect() calls\nRan 17 tests across 1 file. [232.00ms]\n\n";
    const withFailure: ShardOutcome = {
      label: "shard-6",
      stdout: "",
      stderr: `${nested} 2585 pass\n 1 fail\n 14218 expect() calls\nRan 2586 tests across 170 files. [86.36s]\n`,
      exitCode: 1,
      timedOut: false,
      report: reportOf(2586, 170, 1),
    };
    const result = aggregateShardResults([healthyA, withFailure, healthyB]);
    expect(result.passed).toBe(false);
    expect(result.summaryLine).toBe("Ran 2594 tests across 173 files.");
    expect(result.failLine).toBe("1 fail");
  });

  it("synthesized summaryLine matches .github/workflows/ci.yml's exact grep pattern", () => {
    const result = aggregateShardResults([healthyA, healthyB]);
    // Literal pattern from .github/workflows/ci.yml's "Test" step -- requirement #6.
    expect(/Ran [0-9]+ tests across [0-9]+ files?/.test(result.summaryLine)).toBe(true);
  });

  it("synthesized failLine matches .github/workflows/ci.yml's exact grep pattern", () => {
    const result = aggregateShardResults([healthyA, healthyB]);
    // Literal pattern: `grep -E "^ *[0-9]+ fail$"` from ci.yml.
    expect(/^ *[0-9]+ fail$/.test(result.failLine)).toBe(true);
  });

  it("singular-file summaryLine still matches the ci.yml pattern (files? load-bearing)", () => {
    const result = aggregateShardResults([healthyB]);
    expect(result.summaryLine).toBe("Ran 3 tests across 1 file.");
    expect(/Ran [0-9]+ tests across [0-9]+ files?/.test(result.summaryLine)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// runShardsConcurrently -- empty-command guard (#3) + timeout/abort (#1)
// ---------------------------------------------------------------------------

describe("shardResources", () => {
  it("distinguishes a real zero from unavailable counters and ignores unrelated fields", () => {
    const snapshot = {
      cpuTime: { user: 0n, system: 76 },
      maxRSS: 23n,
      command: "unreported",
      env: { HOME: "private" },
    };
    expect(shardResources(52, 89, () => snapshot)).toEqual({
      startUnixMs: 52,
      wallMs: 37,
      userUs: 0,
      systemUs: 76,
      maxRssRaw: 23,
    });
    expect(shardResources(40, 40, () => undefined)).toEqual({
      startUnixMs: 40,
      wallMs: 0,
      userUs: null,
      systemUs: null,
      maxRssRaw: null,
    });
  });

  it("keeps safe fields when an individual reading is missing or invalid", () => {
    for (const invalid of [-1, -1n, 0.5, NaN, Infinity, 2n ** 53n, "private", null, {}]) {
      expect(
        shardResources(7, 6, () => ({ cpuTime: { user: invalid, system: 0n }, maxRSS: invalid }))
      ).toEqual({ startUnixMs: 7, wallMs: null, userUs: null, systemUs: 0, maxRssRaw: null });
    }
  });

  it("preserves other counters if one platform getter fails", () => {
    const snapshot = {
      cpuTime: {
        get user(): number {
          throw new Error("unreported");
        },
        system: 101n,
      },
      maxRSS: 0,
    };
    expect(shardResources(undefined, 15, () => snapshot)).toEqual({
      startUnixMs: null,
      wallMs: null,
      userUs: null,
      systemUs: 101,
      maxRssRaw: 0,
    });
  });

  it("keeps the wall measurement if a platform cannot read process usage", () => {
    const unavailable = () => {
      throw new Error("unreported");
    };
    expect(shardResources(52, 89, unavailable)).toEqual({
      startUnixMs: 52,
      wallMs: 37,
      userUs: null,
      systemUs: null,
      maxRssRaw: null,
    });
  });
});

describe("runShardsConcurrently", () => {
  it("throws synchronously for an empty command array WITHOUT spawning anything", async () => {
    await expect(runShardsConcurrently([{ label: "broken", command: [] }])).rejects.toThrow(
      /empty command array/
    );
  });

  it("fails the aggregated run when one real subprocess silently truncates", async () => {
    const outcomes = await runShardsConcurrently([
      {
        label: "shard-healthy",
        command: [
          "bun",
          "-e",
          'console.error("2 pass\\n0 fail\\n4 expect() calls\\nRan 2 tests across 1 file. [3.00ms]")',
        ],
      },
      {
        label: "shard-truncated",
        command: [
          "bun",
          "-e",
          'console.log("{\\"message\\":\\"mcp_disconnect\\"}"); process.exit(0)',
        ],
      },
    ]);
    expect(outcomes).toHaveLength(2);
    // Neither stand-in process is a `bun test` run, so supply the healthy one's report here.
    const result = aggregateShardResults(
      outcomes.map((o) => (o.label === "shard-healthy" ? { ...o, report: reportOf(2, 1) } : o))
    );
    expect(result.passed).toBe(false);
    expect(result.shardResults.find((r) => r.label === "shard-truncated")?.passed).toBe(false);
    expect(result.shardResults.find((r) => r.label === "shard-healthy")?.passed).toBe(true);
  });

  it("aborts hung shards (and their siblings) rather than letting them stall past the timeout (requirement #1)", async () => {
    const timeoutMs = 200;
    const sleepMs = 5000;
    const commands = [
      {
        label: "hung-a",
        command: ["bun", "-e", `await Bun.sleep(${sleepMs}); console.log("should never print")`],
      },
      {
        label: "hung-b",
        command: ["bun", "-e", `await Bun.sleep(${sleepMs}); console.log("should never print")`],
      },
    ];
    const start = Date.now();
    const reported: number[] = [];
    const missing: (number | null)[] = [];
    const outcomes = await runShardsConcurrently(
      commands,
      timeoutMs,
      {},
      {
        read: () => {
          throw new Error("counters unavailable");
        },
        report: (slot, sample) => {
          reported.push(slot);
          missing.push(sample.userUs);
          throw new Error("diagnostic unavailable");
        },
      }
    );
    const elapsed = Date.now() - start;
    expect(reported).toEqual([0, 1]);
    expect(missing).toEqual([null, null]);

    // Well under the full sleep duration -- proves both were killed near
    // the timeout boundary rather than allowed to run to completion.
    expect(elapsed).toBeLessThan(sleepMs - 1000);
    expect(outcomes.every((o) => o.timedOut)).toBe(true);
    expect(outcomes.every((o) => !o.stdout.includes("should never print"))).toBe(true);
    expect(aggregateShardResults(outcomes).passed).toBe(false);
  }, 10000);

  it("ends the processes a hung shard started, instead of waiting for them (mt#5868)", async () => {
    // The child holds the shard's output open, so a run that leaves it alive takes a minute.
    const start = Date.now();
    const [outcome] = await runShardsConcurrently(
      [{ label: "hung", command: ["sh", "-c", "sleep 60 & wait"] }],
      200
    );
    expect(outcome?.timedOut).toBe(true);
    expect(Date.now() - start).toBeLessThan(10_000);
  }, 90_000);

  it("does not flag a healthy, fast shard as timed out under a generous timeout", async () => {
    const samples: { slot: number; value: unknown }[] = [];
    let nowMs = 40;
    const { outcomes, wallClockMs } = await runTimedShards(
      [
        {
          label: "fast",
          command: [
            "bun",
            "-e",
            'console.error("1 pass\\n0 fail\\n1 expect() calls\\nRan 1 tests across 1 file.")',
          ],
        },
      ],
      60_000,
      {},
      {
        // A missing counter is legal on some hosts. Supply known readings, and
        // only once the real child has exited successfully.
        read: (worker) => {
          nowMs += 17;
          return worker.exitCode === 0
            ? { cpuTime: { user: 7n, system: 19 }, maxRSS: 53 }
            : undefined;
        },
        report: (slot, value) => {
          // A slow, failing sink must not inflate the suite duration.
          nowMs += 500;
          samples.push({ slot, value });
          throw new Error("diagnostic unavailable");
        },
      },
      () => nowMs
    );
    expect(wallClockMs).toBe(17);
    expect(samples).toEqual([
      {
        slot: 0,
        value: {
          startUnixMs: expect.any(Number),
          wallMs: expect.any(Number),
          userUs: 7,
          systemUs: 19,
          maxRssRaw: 53,
        },
      },
    ]);
    expect(outcomes[0]?.timedOut).toBe(false);
    const reported = outcomes.map((o) => ({ ...o, report: reportOf(1, 1) }));
    expect(aggregateShardResults(reported).passed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Duration cache round-trip
// ---------------------------------------------------------------------------

describe("duration cache", () => {
  let dir: string;
  let cachePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "run-tests-main-sharded-cache-test-"));
    cachePath = join(dir, "test-duration-cache.json");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("readDurationCache returns {} when the file does not exist", () => {
    expect(readDurationCache(cachePath)).toEqual({});
  });

  it("round-trips through write/read", () => {
    writeDurationCache({ "src/a.test.ts": 123, "src/b.test.ts": 456 }, cachePath);
    expect(existsSync(cachePath)).toBe(true);
    expect(readDurationCache(cachePath)).toEqual({ "src/a.test.ts": 123, "src/b.test.ts": 456 });
  });

  it("gracefully ignores a corrupt cache file (starts cold rather than throwing)", () => {
    writeFileSync(cachePath, "{ not valid json");
    expect(readDurationCache(cachePath)).toEqual({});
  });

  it("gracefully ignores a non-object JSON cache file", () => {
    writeFileSync(cachePath, "[1,2,3]");
    expect(readDurationCache(cachePath)).toEqual({});
  });

  it("mergeDurationsIntoCache overwrites only the files present in the fresh measurement", () => {
    const cache = { "src/a.test.ts": 100, "src/stale.test.ts": 999 };
    const fresh = new Map([["src/a.test.ts", 0.05]]); // 50ms
    const merged = mergeDurationsIntoCache(cache, fresh);
    expect(merged["src/a.test.ts"]).toBe(50);
    expect(merged["src/stale.test.ts"]).toBe(999); // untouched, not dropped
  });

  it("collectShardDurationsSec parses a real bun JUnit fragment and skips a missing file", () => {
    const xmlPath = join(dir, "shard-0.xml");
    writeFileSync(
      xmlPath,
      `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="1" assertions="1" failures="0" skipped="0" time="0.007277">
  <testsuite name="x.test.ts" file="x.test.ts" tests="1" assertions="1" failures="0" skipped="0" time="0" hostname="Mac">
    <testcase name="a" classname="" time="0.000012" file="x.test.ts" line="2" assertions="1" />
  </testsuite>
</testsuites>`
    );
    const missingPath = join(dir, "does-not-exist.xml");
    const totals = collectShardDurationsSec([xmlPath, missingPath]);
    expect(totals.get("x.test.ts")).toBeCloseTo(0.000012, 6);
  });
});

describe("attachShardReport", () => {
  let dir: string;
  const outcome: ShardOutcome = {
    label: "shard-1",
    stdout: "",
    stderr: "",
    exitCode: 0,
    timedOut: false,
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "run-tests-main-sharded-report-test-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("records the leaked and the missing files a real bun JUnit report shows", () => {
    const xmlPath = join(dir, "shard-1.xml");
    writeFileSync(
      xmlPath,
      `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="2" assertions="2" failures="0" skipped="0" time="0.01">
  <testsuite name="a.test.ts" file="a.test.ts" tests="1" assertions="1" failures="0" skipped="0" time="0" hostname="Mac">
    <testcase name="x" classname="" time="0.000012" file="a.test.ts" line="2" assertions="1" />
  </testsuite>
  <testsuite name="b.test.ts" file="b.test.ts" tests="1" assertions="1" failures="0" skipped="0" time="0" hostname="Mac">
    <testcase name="y" classname="" time="0.000013" file="b.test.ts" line="2" assertions="1" />
  </testsuite>
</testsuites>`
    );
    const attached = attachShardReport(outcome, ["a.test.ts", "c.test.ts"], xmlPath);
    expect(attached.report?.files).toEqual(["a.test.ts", "b.test.ts"]);
    expect(attached.scopeViolationFiles).toEqual(["b.test.ts"]);
    expect(attached.missingFiles).toEqual(["c.test.ts"]);
  });

  it("leaves the outcome without a report when the file is missing or is not a report", () => {
    const corrupt = join(dir, "corrupt.xml");
    writeFileSync(corrupt, "not xml at all {{{");
    for (const path of [join(dir, "does-not-exist.xml"), corrupt]) {
      const attached = attachShardReport(outcome, ["a.test.ts"], path);
      expect(attached.report).toBeUndefined();
      expect(verifyShard(attached).passed).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Cross-shard file-targeting regression test (R1 review, mt#2990): the EXACT
// real collision found during this PR's own live verification against the
// real suite -- src/composition/container.test.ts and
// packages/domain/src/composition/container.test.ts both exist, and the
// former's path is a literal substring of the latter's.
// ---------------------------------------------------------------------------

describe("cross-shard file-targeting: the real src/composition/container.test.ts collision", () => {
  it("an UN-prefixed positional arg leaks the sibling file in (demonstrates the bug this PR fixes)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-tests-main-sharded-collision-test-"));
    const junitPath = join(dir, "shard.xml");
    try {
      await runShardsConcurrently(
        [
          {
            label: "unprefixed",
            command: [
              "bun",
              "test",
              ...BUN_TEST_PRELOAD_ARGS,
              "--reporter=junit",
              `--reporter-outfile=${junitPath}`,
              // Deliberately NOT `./`-prefixed -- reproduces the bug.
              REAL_COLLISION_SHORT_PATH,
            ],
          },
        ],
        30_000
      );
      const actualFiles = readBunRunReport(junitPath)?.files;
      expect(actualFiles).toBeDefined();
      // The sibling leaked in, proving the collision is real against this
      // repo's actual files (not a synthetic fixture).
      expect(actualFiles).toContain(REAL_COLLISION_LONG_PATH);
      // And detectShardScopeViolations catches it, exactly as the
      // production orchestration's backstop would.
      const violations = detectShardScopeViolations([REAL_COLLISION_SHORT_PATH], actualFiles ?? []);
      expect(violations).toEqual([REAL_COLLISION_LONG_PATH]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it("the `./`-prefixed positional arg (the production fix) runs ONLY the intended file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-tests-main-sharded-collision-test-"));
    const junitPath = join(dir, "shard.xml");
    try {
      await runShardsConcurrently(
        [
          {
            label: "prefixed",
            command: [
              "bun",
              "test",
              ...BUN_TEST_PRELOAD_ARGS,
              "--reporter=junit",
              `--reporter-outfile=${junitPath}`,
              // `./`-prefixed -- the actual production fix.
              `./${REAL_COLLISION_SHORT_PATH}`,
            ],
          },
        ],
        30_000
      );
      const actualFiles = readBunRunReport(junitPath)?.files;
      expect(actualFiles).toEqual([REAL_COLLISION_SHORT_PATH]);
      const violations = detectShardScopeViolations([REAL_COLLISION_SHORT_PATH], actualFiles ?? []);
      expect(violations).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});

describe("runShardedSuite", () => {
  it.each([["--changed"], ["--changed=origin/main"], ["--shard=1/2"]])(
    "refuses %s before it runs anything, because a shard must run all its files",
    async (...args) => {
      const file = "packages/domain/src/tasks/task-id.test.ts";
      let ran = false;

      const exitCode = await runShardedSuite({
        script: "test",
        shardCountOption: "TEST_SHARD_COUNT",
        files: [file],
        shards: [[file]],
        testArgs: [...BUN_TEST_PRELOAD_ARGS, ...args],
        onReports: () => {
          ran = true;
        },
      });

      expect({ exitCode, ran }).toEqual({ exitCode: 1, ran: false });
    },
    30000
  );

  const TWO_SHARDS = [
    ["packages/domain/src/tasks/task-id.test.ts"],
    ["scripts/run-tests-sharded-prototype.test.ts"],
  ];
  const runTwoShards = async (args: string[]) => {
    const reports: string[][] = [];
    const exitCode = await runShardedSuite({
      script: "test",
      shardCountOption: "TEST_SHARD_COUNT",
      files: TWO_SHARDS.flat(),
      shards: TWO_SHARDS,
      testArgs: [...BUN_TEST_PRELOAD_ARGS, ...args],
      onReports: (paths) => reports.push(paths.map((path) => path.split("/").pop() ?? "")),
    });
    return { exitCode, reports };
  };

  it("runs in a random order: both shards pass only because bun printed the seed they got", async () => {
    expect(await runTwoShards(["--seed=31"])).toEqual({
      exitCode: 0,
      reports: [["shard-0.xml", "shard-1.xml"]],
    });
  }, 60000);

  it("--only-shard starts the one process of that number, with the split of the whole run", async () => {
    expect(await runTwoShards(["--seed=31", "--only-shard=1"])).toEqual({
      exitCode: 0,
      reports: [["shard-1.xml"]],
    });
  }, 60000);

  it.each([[["--only-shard=2"]], [["--seed=first"]], [["--seed=1", "--seed=2"]]])(
    "refuses %p before it runs anything",
    async (args) => {
      expect(await runTwoShards(args)).toEqual({ exitCode: 1, reports: [] });
    },
    30000
  );
});

describe("verifyShard: the random order", () => {
  const shard = (stderr: string): ShardOutcome => ({
    label: "shard-0",
    stdout: "",
    stderr,
    exitCode: 0,
    timedOut: false,
    report: reportOf(5, 2),
    expectedSeed: 31,
  });
  const counts = " 5 pass\n 0 fail\nRan 5 tests across 2 files. [12.00ms]\n";

  it("passes a shard in whose output bun names the seed it was given", () => {
    expect(verifyShard(shard(` --seed=31\n${counts}`)).passed).toBe(true);
  });

  it("fails a shard that passed every test in the order given: bun printed no seed", () => {
    const verdict = verifyShard(shard(counts));
    expect(verdict.passed).toBe(false);
    expect(verdict.reason).toContain("did not print that seed");
  });

  it("fails a shard whose only seed line is another run's", () => {
    expect(verifyShard(shard(` --seed=310\n${counts}`)).passed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Slow cases and files
// ---------------------------------------------------------------------------

describe("resolveCaseTimeoutMs", () => {
  it("is the full-suite limit unless a forwarded --timeout replaces it", () => {
    expect(resolveCaseTimeoutMs(["--dots"])).toBe(FULL_SUITE_PER_TEST_TIMEOUT_MS);
    expect(resolveCaseTimeoutMs(["--timeout=5000"])).toBe(5000);
    expect(resolveCaseTimeoutMs(["--timeout", "7000"])).toBe(7000);
  });
});

describe("ownTimeoutsOf", () => {
  const limitOf = ownTimeoutsOf(`
    import { SHARED_MS } from "./shared";
    const LIMIT_MS = 2 * 30_000;
    let CHANGING_MS = 1000;
    const SHADOWED_MS = 1000;
    describe("inner", () => { const SHADOWED_MS = 9000; });
    test("named constant", async () => {}, LIMIT_MS);
    it.skipIf(false)("literal", () => {}, 30_000);
    test("options", () => {}, { retry: 1, timeout: 4000 });
    test("split " + "title", () => {}, 20000 + 500);
    test("none", () => {});
    test("imported", () => {}, SHARED_MS);
    test("reassignable", () => {}, CHANGING_MS);
    test("shadowed", () => {}, SHADOWED_MS);
    test("spread", () => {}, { ...options });
    test("twice", () => {}, 1000);
    test("twice", () => {}, 2000);
  `);

  it("loads TypeScript only when a runner can inspect a case's source", () => {
    // A fresh process keeps this check independent of the suite's imports and test order.
    const probe = `
      import { devNull } from "node:os";
      import "./run-tests-components.ts";
      import "./run-tests-hooks.ts";
      import { startGateBudget } from "./run-tests-gated.ts";
      import { formatSlowReport, printSlowReports } from "./run-tests-main-sharded.ts";
      const loaded = (name = "typescript") => Object.hasOwn(require.cache, require.resolve(name));
      const defaultLimitMs = 10_000;
      const printed = [];
      // Reading the null device gives an empty report without relying on a missing file.
      printSlowReports(
        [{ label: "empty", reportPath: devNull }],
        defaultLimitMs,
        (line) => printed.push(line)
      );
      const afterEmpty = loaded();
      const cases = [{ name: "slow", file: "case.test.ts", classname: "", timeSec: 3 }];
      formatSlowReport("shard", cases, defaultLimitMs, () => { throw new Error("missing"); });
      const before = loaded();
      const report = formatSlowReport("shard", cases, defaultLimitMs, () =>
        'test("slow", () => {}, 5000)'
      );
      const after = loaded();
      const ci = startGateBudget({ CI: "true" });
      const full = startGateBudget({ MINSKY_PREPUSH_FULL_SUITE: "1" });
      const cold = {
        skipsBudget: ci === undefined && full === undefined,
        git: loaded("@minsky/domain/git/push-operations"),
        errors: loaded("@minsky/domain/errors/index"),
      };
      const localBudget = startGateBudget({}, () => 0);
      process.stdout.write(JSON.stringify({
        printed, afterEmpty, before, after, report, cold, local: localBudget.remaining() > 0,
      }));
    `;
    const result = Bun.spawnSync([process.execPath, "-e", probe], {
      cwd: import.meta.dir,
      stderr: "pipe",
      timeout: FULL_SUITE_PER_TEST_TIMEOUT_MS,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({
      printed: [
        expect.stringContaining(
          "empty: no case timings (its JUnit report is incomplete or has none)"
        ),
      ],
      afterEmpty: false,
      before: false,
      after: true,
      cold: { skipsBudget: true, git: false, errors: false },
      local: true,
      report: expect.stringContaining("!    3.00s of 5s (own)  case.test.ts > slow"),
    });
  });

  it("reads the limit a case declares", () => {
    expect(limitOf("named constant")).toBe(60_000);
    expect(limitOf("literal")).toBe(30_000);
    expect(limitOf("options")).toBe(4000);
    expect(limitOf("split title")).toBe(20_500);
    expect(limitOf("none")).toBeNull();
  });

  it("does not guess when the limit cannot be told", () => {
    for (const name of ["imported", "reassignable", "shadowed", "spread", "twice", "absent"]) {
      expect(limitOf(name)).toBeUndefined();
    }
  });

  it("reads a .ts file as TypeScript without JSX, and a .tsx file with it", () => {
    const ONLY_IN_TS = `
      const same = <T>(value: T) => value;
      const text = <string>same("x");
      test("after", () => {}, 4000);
    `;
    const ONLY_IN_TSX = `
      const view = <p>it's</p>;
      test("after", () => {}, 4000);
    `;
    expect(ownTimeoutsOf(ONLY_IN_TS, "scripts/a.test.ts")("after")).toBe(4000);
    expect(ownTimeoutsOf(ONLY_IN_TSX, "src/a.test.tsx")("after")).toBe(4000);
  });
});

describe("formatSlowReport", () => {
  const caseOf = (name: string, timeSec: number, file = "a.test.ts") => ({
    file,
    name,
    classname: "",
    timeSec,
  });
  const fast = Array.from({ length: SLOWEST_SHOWN }, (_, i) => caseOf(`fast ${i}`, 20 + i));

  it("lists a case over half of its own limit even outside the slowest ten", () => {
    const report = formatSlowReport(
      "shard-0",
      [
        ...fast,
        caseOf("tight", 3, "b.test.ts"),
        caseOf("roomy", 2, "b.test.ts"),
        caseOf("brief", 0.3, "c.test.ts"),
      ],
      100_000,
      (file) =>
        ({
          "b.test.ts": `test("tight", () => {}, 5000);`,
          "c.test.ts": `test("brief", () => {}, 500);`,
        })[file] ?? ""
    );
    expect(report).toContain("!    3.00s of 5s (own)  b.test.ts > tight");
    expect(report).toContain("!    0.30s of 0.5s (own)  c.test.ts > brief");
    expect(report).not.toContain("roomy");
    expect(report).toContain(
      "    29.00s of 100s (default; own limit not read)  a.test.ts > fast 9"
    );
    // Files are ranked by their summed case time.
    expect(report).toContain("   245.00s  a.test.ts\n     5.00s  b.test.ts");
  });

  it("reads the limit of a case that follows a generic arrow function in a .ts file", () => {
    const report = formatSlowReport(
      "shard-0",
      [caseOf("tight", 3)],
      100_000,
      () => `const same = <T>(value: T) => value;\ntest("tight", () => {}, 5000);`
    );
    expect(report).toContain("!    3.00s of 5s (own)  a.test.ts > tight");
  });

  it("reads a source only for the cases shown and for others that take a tenth of a second", () => {
    const read: string[] = [];
    const report = formatSlowReport(
      "shard-0",
      [...fast, caseOf("brief", 0.09, "b.test.ts"), caseOf("longer", 0.11, "c.test.ts")],
      100_000,
      (file) => {
        read.push(file);
        return `test("longer", () => {}, 200);`;
      }
    );
    expect(read).toEqual(["a.test.ts", "c.test.ts"]);
    expect(report).toContain("!    0.11s of 0.2s (own)  c.test.ts > longer");
  });

  it("lists a brief case over half of a low default", () => {
    const cases = [...fast, caseOf("brief", 0.06, "b.test.ts")];
    const report = formatSlowReport("shard-0", cases, 100, () => `test("brief", () => {});`);
    expect(report).toContain("!    0.06s of 0.1s (default)  b.test.ts > brief");
  });

  it("marks against the default when a source cannot be read", () => {
    const report = formatSlowReport("shard-0", [caseOf("slow", 60)], 100_000, () => {
      throw new Error("gone");
    });
    expect(report).toContain("!   60.00s of 100s (default; own limit not read)  a.test.ts > slow");
  });
});

describe("printSlowReports", () => {
  it("prints no durations from a report that is cut short or has an unreadable time", () => {
    const dir = mkdtempSync(join(tmpdir(), "run-tests-main-sharded-bad-report-test-"));
    const suiteOf = (time: string) =>
      `<testsuites tests="1" failures="0" skipped="0"><testsuite file="a.test.ts">` +
      `<testcase name="x" time="${time}" file="a.test.ts" /></testsuite></testsuites>`;
    const reports = { good: suiteOf("2"), nan: suiteOf("abc"), cut: suiteOf("2").slice(0, -20) };
    try {
      const printed: string[] = [];
      for (const [label, xml] of Object.entries(reports)) {
        writeFileSync(join(dir, label), xml);
        printSlowReports([{ label, reportPath: join(dir, label) }], 100_000, (text) =>
          printed.push(text)
        );
      }
      expect(printed[0]).toContain("2.00s of 100s");
      expect(printed[1]).toContain("nan: no case timings");
      expect(printed[2]).toContain("cut: no case timings");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prints the durations of a real run's JUnit report, and only says so when one is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-tests-main-sharded-slow-test-"));
    const reportPath = join(dir, "shard.xml");
    const suite = join(dir, "slow.test.ts");
    writeFileSync(
      suite,
      `import { test } from "bun:test";\n` +
        // Its limit is only read back by the report below; the case ends by itself.
        `test("waits", async () => { await Bun.sleep(300); }, 25_000);\n` +
        `test("returns", () => {});\n`
    );
    try {
      const [outcome] = await runShardsConcurrently(
        [{ label: "s", command: ["bun", "test", ...bunReportArgs(reportPath), suite] }],
        30_000
      );
      expect(outcome?.exitCode).toBe(0);

      const printed: string[] = [];
      printSlowReports(
        [
          { label: "shard-0", reportPath },
          { label: "shard-1", reportPath: join(dir, "never-written.xml") },
        ],
        100_000,
        (text) => printed.push(text)
      );
      const recorded = Number(
        /name="waits"[^>]*? time="([^"]+)"/.exec(readTextFileSync(reportPath))?.[1]
      );
      expect(recorded).toBeGreaterThanOrEqual(0.29);
      expect(printed[0]).toContain(`${recorded.toFixed(2)}s of 25s (own)`);
      expect(printed[1]).toContain("shard-1: no case timings (");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Fault-injection acceptance test (mt#2990 requirement): a deliberately
// truncated shard mixed with a REAL suite file must fail the aggregate, not
// pass through as green.
// ---------------------------------------------------------------------------

describe("fault-injection acceptance test: truncated shard vs a REAL suite file", () => {
  it("fails the aggregate even though a real, healthy test file ran successfully in a sibling shard", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-tests-main-sharded-fault-test-"));
    const realFile = "scripts/run-tests-sharded-prototype.test.ts";
    const reportPath = join(dir, "real-shard.xml");
    const outcomes = await runShardsConcurrently(
      [
        {
          label: "real-shard",
          command: [
            "bun",
            "test",
            ...BUN_TEST_PRELOAD_ARGS,
            ...bunReportArgs(reportPath),
            "--seed=31",
            `./${realFile}`,
          ],
        },
        {
          label: "truncated-shard",
          command: [
            "bun",
            "-e",
            'console.log("{\\"message\\":\\"mcp_disconnect\\"}"); process.exit(0)',
          ],
        },
      ],
      60_000
    );
    // With `expectedSeed`, the real shard passes only in the order of the seed it was started
    // with: a seed that bun draws anew each time would make this test's result one that the seed
    // of the run around it does not repeat.
    const result = aggregateShardResults(
      outcomes.map((o) =>
        o.label === "real-shard"
          ? { ...attachShardReport(o, [realFile], reportPath), expectedSeed: 31 }
          : o
      )
    );
    rmSync(dir, { recursive: true, force: true });
    expect(result.passed).toBe(false);

    const real = result.shardResults.find((r) => r.label === "real-shard");
    expect(real?.passed).toBe(true);
    expect(real?.testCount).toBeGreaterThan(0);

    const truncated = result.shardResults.find((r) => r.label === "truncated-shard");
    expect(truncated?.passed).toBe(false);
  }, 30000);
});
