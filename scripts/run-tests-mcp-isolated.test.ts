/* eslint-disable custom/no-real-fs-in-tests -- the synthetic-collision describe block below
   spawns real `bun test` subprocesses against real temp-directory fixture files to reproduce
   bun's own positional-arg substring-matching behavior; this IS the contract under test and
   cannot be verified any other way (mirrors scripts/run-tests-main-sharded.test.ts's identical
   justification for its own real-subprocess collision tests). */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { FULL_SUITE_PER_TEST_TIMEOUT_MS } from "./spawn-with-watchdog";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import {
  DEFAULT_MAX_CONCURRENCY,
  discoverMcpTestFiles,
  parseConcurrencyArg,
  resolveConcurrency,
  runIsolatedFiles,
  toBunTestArg,
  verifyIsolatedRun,
  type IsolatedFileOutcome,
} from "./run-tests-mcp-isolated";

// mt#3704 — see run-tests-main.test.ts for why this derives from the constant.
const BUN_TEST_PRELOAD_ARGS = [
  "--preload",
  "./tests/setup.ts",
  `--timeout=${FULL_SUITE_PER_TEST_TIMEOUT_MS}`,
];

// Shared fixture path for the verifyIsolatedRun unit tests below (mt#3014 R1
// lint fix: avoids the repeated string literal custom/no-magic-string-duplication
// flags).
const SAMPLE_FILE = "src/mcp/server.test.ts";

/** The JUnit report a real run of SAMPLE_FILE with these counts would have written. */
const reportOf = (tests: number, failures = 0) => ({
  tests,
  skipped: 0,
  failures,
  files: [SAMPLE_FILE],
});

describe("discoverMcpTestFiles", () => {
  it("returns the real, sorted src/mcp/**.test.ts file list", () => {
    const files = discoverMcpTestFiles();
    expect(files.length).toBeGreaterThan(0);
    expect(files).toEqual([...files].sort());
    expect(files.every((f) => f.startsWith("src/mcp/"))).toBe(true);
  });

  it("returns an empty array for a directory that doesn't exist", () => {
    expect(discoverMcpTestFiles("./this-directory-does-not-exist")).toEqual([]);
  });
});

describe("toBunTestArg", () => {
  it("prefixes the file path with ./", () => {
    expect(toBunTestArg(SAMPLE_FILE)).toBe(`./${SAMPLE_FILE}`);
  });

  it("is idempotent -- does not double-prefix a path that already starts with ./, ../, or /", () => {
    expect(toBunTestArg(`./${SAMPLE_FILE}`)).toBe(`./${SAMPLE_FILE}`);
    expect(toBunTestArg(`../${SAMPLE_FILE}`)).toBe(`../${SAMPLE_FILE}`);
    expect(toBunTestArg(`/abs/${SAMPLE_FILE}`)).toBe(`/abs/${SAMPLE_FILE}`);
  });
});

describe("verifyIsolatedRun", () => {
  it("passes a healthy run with a completion summary and exit 0", () => {
    const v = verifyIsolatedRun(
      SAMPLE_FILE,
      "",
      "5 pass\n0 fail\nRan 5 tests across 1 file. [12.00ms]\n",
      0,
      reportOf(5)
    );
    expect(v.passed).toBe(true);
  });

  it("fails closed when no completion summary is printed regardless of exit code (mt#2665 signature)", () => {
    const v = verifyIsolatedRun(SAMPLE_FILE, "", '{"message":"mcp_disconnect"}\n', 0, undefined);
    expect(v.passed).toBe(false);
    expect(v.reason).toMatch(/no completion summary/);
  });

  it("reports a genuine test failure by its count", () => {
    const v = verifyIsolatedRun(
      SAMPLE_FILE,
      "",
      "4 pass\n1 fail\nRan 5 tests across 1 file. [12.00ms]\n",
      1,
      reportOf(5, 1)
    );
    expect(v.passed).toBe(false);
    expect(v.reason).toMatch(/1 failing test/);
  });

  it("fails when a clean completion summary is present but the exit code is non-zero", () => {
    const v = verifyIsolatedRun(
      SAMPLE_FILE,
      "",
      "5 pass\n0 fail\nRan 5 tests across 1 file. [12.00ms]\n",
      1,
      reportOf(5)
    );
    expect(v.passed).toBe(false);
    expect(v.reason).toMatch(/exited 1/);
  });

  it("handles the singular 'file' form (no trailing s)", () => {
    const v = verifyIsolatedRun(
      SAMPLE_FILE,
      "",
      "1 pass\n0 fail\nRan 1 tests across 1 file. [1.00ms]\n",
      0,
      reportOf(1)
    );
    expect(v.passed).toBe(true);
  });

  it("checks stdout as well as stderr for the summary", () => {
    const summary = "0 fail\nRan 1 tests across 1 file.\n";
    const v = verifyIsolatedRun(SAMPLE_FILE, summary, "", 0, reportOf(1));
    expect(v.passed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Synthetic cross-file substring-collision repro (mt#3014 acceptance test):
// two fixture files where one's path is a literal substring of the other's,
// demonstrating that an un-prefixed arg breaks this script's ONE-file
// isolation guarantee, and that toBunTestArg's ./-prefix fix restores it. No
// real src/mcp collision exists in the current file tree (verified during
// mt#3014's investigation), so this uses a synthetic fixture rather than a
// real one -- unlike scripts/run-tests-main.test.ts, which reproduces a REAL
// collision that already exists elsewhere in the repo.
// ---------------------------------------------------------------------------
describe("cross-file substring-collision (synthetic fixture, mt#3014 acceptance test)", () => {
  it("an UN-prefixed positional arg leaks a sibling file in, breaking one-file isolation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-tests-mcp-isolated-collision-"));
    try {
      writeFileSync(
        join(dir, "foo.test.ts"),
        'import { test, expect } from "bun:test";\ntest("foo", () => expect(1).toBe(1));\n'
      );
      writeFileSync(
        join(dir, "foo.test.ts.extra.test.ts"),
        'import { test, expect } from "bun:test";\ntest("extra", () => expect(1).toBe(1));\n'
      );
      const shortArg = "foo.test.ts";
      const proc = Bun.spawn(["bun", "test", "--timeout=15000", shortArg], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stderr] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      // Both fixture files ran -- 2 files, not the intended 1 -- reproducing
      // the isolation-breaking bug this fix closes. "tests?" handles bun's
      // singular "1 test" form (these fixtures have exactly one test each).
      expect(/Ran \d+ tests? across 2 files?/.test(stderr)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it("the ./-prefixed positional arg (toBunTestArg, this script's actual fix) runs ONLY the intended file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-tests-mcp-isolated-collision-"));
    try {
      writeFileSync(
        join(dir, "foo.test.ts"),
        'import { test, expect } from "bun:test";\ntest("foo", () => expect(1).toBe(1));\n'
      );
      writeFileSync(
        join(dir, "foo.test.ts.extra.test.ts"),
        'import { test, expect } from "bun:test";\ntest("extra", () => expect(1).toBe(1));\n'
      );
      const prefixedArg = toBunTestArg("foo.test.ts");
      const proc = Bun.spawn(["bun", "test", "--timeout=15000", prefixedArg], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stderr] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      // "tests?" handles bun's singular "1 test" form (see comment above).
      expect(/Ran \d+ tests? across 1 files?/.test(stderr)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it("a REAL src/mcp file run in isolation (with the ./-prefix fix) produces exactly 1 file in its summary", async () => {
    const files = discoverMcpTestFiles();
    const file = files[0];
    expect(file).toBeDefined();
    const proc = Bun.spawn(
      ["bun", "test", ...BUN_TEST_PRELOAD_ARGS, toBunTestArg(file as string)],
      {
        stdout: "pipe",
        stderr: "pipe",
      }
    );
    const [stderr] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(/Ran \d+ tests? across 1 files?/.test(stderr)).toBe(true);
  }, 30000);
});

// ---------------------------------------------------------------------------
// mt#5680: bounded-concurrency orchestration (pure, injectable -- no subprocesses).
// ---------------------------------------------------------------------------
const HEALTHY: IsolatedFileOutcome = { passed: true };
const FAILED: IsolatedFileOutcome = { passed: false, reason: "boom" };
const fileName = (i: number) => `src/mcp/f${i}.test.ts`;
const makeFiles = (n: number) => Array.from({ length: n }, (_, i) => fileName(i));

describe("resolveConcurrency / parseConcurrencyArg", () => {
  it("defaults to the core count, capped at DEFAULT_MAX_CONCURRENCY", () => {
    expect(resolveConcurrency(undefined, 64)).toBe(DEFAULT_MAX_CONCURRENCY);
    expect(resolveConcurrency(undefined, 2)).toBe(2);
    expect(resolveConcurrency(undefined, 0)).toBe(1);
  });

  it("honors an explicit value, including 1 (serial)", () => {
    expect(resolveConcurrency(1, 8)).toBe(1);
    expect(resolveConcurrency(3, 8)).toBe(3);
  });

  it("rejects non-positive or non-integer explicit values", () => {
    expect(() => resolveConcurrency(DEFAULT_MAX_CONCURRENCY + 1, 4)).toThrow();
    expect(() => resolveConcurrency(0, 4)).toThrow();
    expect(() => resolveConcurrency(1.5, 4)).toThrow();
  });

  it("parses --serial and --concurrency=N and rejects garbage", () => {
    expect(parseConcurrencyArg([])).toBeUndefined();
    expect(parseConcurrencyArg(["--serial"])).toBe(1);
    expect(parseConcurrencyArg(["--concurrency=3"])).toBe(3);
    expect(() => parseConcurrencyArg(["--concurrency=abc"])).toThrow();
    expect(() => parseConcurrencyArg(["--concurrency=0"])).toThrow();
    expect(() => parseConcurrencyArg(["--concurrency"])).toThrow();
    expect(() => parseConcurrencyArg(["--seral"])).toThrow(/--seral/);
    expect(() => parseConcurrencyArg(["--serial", "--concurrency=2"])).toThrow();
    expect(() => parseConcurrencyArg(["--serial", "other"])).toThrow();
  });
});

describe("runIsolatedFiles", () => {
  it("runs every file exactly once and never exceeds the concurrency bound", async () => {
    const files = makeFiles(12);
    const seen: string[] = [];
    let active = 0;
    let peak = 0;
    const result = await runIsolatedFiles(files, 3, async (file) => {
      seen.push(file);
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
      return HEALTHY;
    });
    expect([...seen].sort()).toEqual([...files].sort());
    expect(peak).toBe(3);
    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(result.outcomes.length).toBe(files.length);
  });

  it("returns outcomes in input order despite out-of-order completion", async () => {
    const files = makeFiles(5);
    const first = Promise.withResolvers<IsolatedFileOutcome>();
    const pending = runIsolatedFiles(files, 5, async (_file, index) => {
      if (index === 0) return first.promise;
      return index === 2 ? FAILED : HEALTHY;
    });
    first.resolve(HEALTHY);
    const result = await pending;
    expect(result.outcomes.map((o) => o.file)).toEqual(files);
    expect(result.exitCode).toBe(1);
    expect(result.failures.map((f) => f.file)).toEqual([fileName(2)]);
  });

  it("with concurrency 1 runs strictly serially in order", async () => {
    const files = makeFiles(4);
    const order: string[] = [];
    let peak = 0;
    let active = 0;
    await runIsolatedFiles(files, 1, async (file) => {
      active++;
      peak = Math.max(peak, active);
      order.push(file);
      await Promise.resolve();
      active--;
      return HEALTHY;
    });
    expect(peak).toBe(1);
    expect(order).toEqual(files);
  });

  it("a thrown runner error becomes a failure and does not drop other files", async () => {
    const files = makeFiles(6);
    const ran: string[] = [];
    const result = await runIsolatedFiles(files, 2, async (file, index) => {
      ran.push(file);
      if (index === 1) throw new Error("spawn exploded");
      return index === 4 ? FAILED : HEALTHY;
    });
    expect(ran.sort()).toEqual([...files].sort());
    expect(result.exitCode).toBe(1);
    expect(result.failures.map((f) => f.file)).toEqual([fileName(1), fileName(4)]);
    expect(result.failures[0]?.reason).toMatch(/spawn exploded/);
  });

  it("rejects invalid pool sizes that would silently leave files untested", async () => {
    await expect(runIsolatedFiles(makeFiles(2), NaN, async () => HEALTHY)).rejects.toThrow(
      /concurrency/
    );
  });

  it("fails closed on an empty file set", async () => {
    await expect(runIsolatedFiles([], 4, async () => HEALTHY)).rejects.toThrow(/zero/);
  });

  it("clamps concurrency above the file count without error", async () => {
    const result = await runIsolatedFiles(makeFiles(2), 16, async () => HEALTHY);
    expect(result.outcomes.length).toBe(2);
  });
});
