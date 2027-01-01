import { describe, test, expect } from "bun:test";
import { join } from "node:path";
import { readTextFileSync } from "@minsky/shared/fs";
import { createIsolatedServices } from "../../src/utils/test-utils/isolated-services";
import { createMockFilesystem } from "../../src/utils/test-utils/filesystem/mock-filesystem";
import type { FsLike } from "../../scripts/find-related-tests";
import {
  evaluateReportedRun,
  runWithBunReport,
  parseBunRunReport,
  type BunRunReport,
  resolveChangedBase,
  changedFilesSince,
  folderTestsFor,
  selectGateTests,
  planRun,
  runGate,
  startGateBudget,
  gateChildEnv,
  type RunPlan,
  selectedNothing,
  type StepRun,
} from "../../scripts/run-tests-gated";
import {
  mergeChildEnv,
  resolveWatchdogBudgetMs,
  WATCHDOG_BUDGETS_MS,
} from "../../scripts/spawn-with-watchdog";
import { discoverTestFiles } from "../../scripts/run-tests-main";

// Shared fail-closed reason substring, reused across the "no summary at all"
// fixtures below (and to satisfy custom/no-magic-string-duplication).
const NO_SUMMARY_REASON = "no completion summary";
const ONE_FAILING_REASON = "1 failing test(s)";
const TWO_FAILING_REASON = "2 failing test(s)";
const ADDITIONAL_TESTS = "additional tests";

// ---------------------------------------------------------------------------
// mt#3562 — change-scoped selection
// ---------------------------------------------------------------------------

/**
 * Fake git that answers from a map keyed on the joined argv, and throws for
 * anything unlisted — matching production, where a non-zero git exit throws so
 * callers fall back to the full suite rather than reading empty output as
 * "nothing changed".
 */
const fakeGit =
  (responses: Record<string, string>) =>
  (args: string[]): string => {
    const joined = args.join(" ");
    const hit = Object.entries(responses).find(([prefix]) => joined.startsWith(prefix));
    if (!hit) throw new Error(`fake git: unexpected argv ${joined}`);
    return hit[1];
  };

describe("resolveChangedBase (mt#3562)", () => {
  test("returns the merge base with origin/main", () => {
    const git = fakeGit({ "merge-base HEAD origin/main": "abc123def\n" });
    expect(resolveChangedBase(git)).toBe("abc123def");
  });

  test("falls back to origin/master when origin/main is absent", () => {
    const git = fakeGit({ "merge-base HEAD origin/master": "beef42\n" });
    expect(resolveChangedBase(git)).toBe("beef42");
  });

  test("returns null when no upstream ref resolves — caller runs the full suite", () => {
    // Fail-closed: an unscoped run is slow but correct; a wrongly-scoped one is
    // fast and blind, which is the failure mode worth avoiding.
    expect(resolveChangedBase(fakeGit({}))).toBeNull();
  });

  test("treats empty git output as unresolved rather than as a valid base", () => {
    expect(resolveChangedBase(fakeGit({ "merge-base": "   \n" }))).toBeNull();
  });
});

describe("changedFilesSince (mt#3562)", () => {
  test("unions the ref diff with untracked files", () => {
    // bun's --changed=<ref> does the same union (verified 2026-08-08), so
    // planRun learns whether git can read the set bun selects from.
    const git = fakeGit({
      "diff --name-only": "src/a.ts\0src/b.ts\0",
      "ls-files --others": "scratch/new.ts\0",
    });
    expect(changedFilesSince("base", git)).toEqual(["src/a.ts", "src/b.ts", "scratch/new.ts"]);
  });

  test("keeps both names of a rename and whitespace in paths", () => {
    const git = fakeGit({
      "diff --name-only --no-renames -z base": "old path.sh\0new path.sh\0",
      "ls-files --others --exclude-standard -z": "line\nbreak.sh\0",
    });
    const paths = changedFilesSince("base", git);
    expect(paths).toEqual(["old path.sh", "new path.sh", "line\nbreak.sh"]);
  });

  test("returns null when git fails — caller runs everything", () => {
    expect(changedFilesSince("base", fakeGit({}))).toBeNull();
  });

  test("drops empty records rather than emitting empty paths", () => {
    const git = fakeGit({
      "diff --name-only": "src/a.ts\0\0\0",
      "ls-files --others": "\0",
    });
    expect(changedFilesSince("base", git)).toEqual(["src/a.ts"]);
  });
});

describe("planRun — every uncertainty resolves to the full suite (PR #2729 R1)", () => {
  test("scopes when the base resolves and the changed-file list reads", () => {
    const plan = planRun({ forceFull: false, base: "abc123def", changedFiles: ["src/a.ts"] });
    expect(plan.base).toBe("abc123def");
  });

  test("an unreadable changed-file list runs the FULL suite, not a scoped one", () => {
    const plan = planRun({ forceFull: false, base: "abc123def", changedFiles: null });
    expect(plan.base).toBeNull();
    expect(plan.reason).toContain("FULL suite");
  });

  test("an unresolvable merge base runs the FULL suite", () => {
    const plan = planRun({ forceFull: false, base: null, changedFiles: null });
    expect(plan.base).toBeNull();
  });

  test("MINSKY_PREPUSH_FULL_SUITE wins over a resolvable base", () => {
    const plan = planRun({ forceFull: true, base: "abc123def", changedFiles: ["docs/x.md"] });
    expect(plan.base).toBeNull();
  });
});

describe("additional tests across workspace imports", () => {
  const root = "/repo";
  const changed = "packages/domain/src/value.ts";
  const manifest = "packages/domain/package.json";
  const direct = "src/direct.test.ts";
  const indirect = "src/indirect.test.ts";
  const other = "src/other.test.ts";
  const sources: Record<string, string> = {
    "package.json": '{"workspaces":["packages/*"]}',
    [manifest]: '{"name":"@minsky/domain","exports":{"./*":"./src/*.ts"}}',
    [changed]: "export const value = 1;",
    "packages/domain/src/facade.ts": 'export { value } from "./value";',
    "src/reader.ts":
      'import { value } from "@minsky/domain/facade"; export const read = () => value;',
    [direct]: 'import { value } from "@minsky/domain/value"; value;',
    [indirect]: 'import { read } from "./reader"; read();',
    [other]: "export const unaffected = true;",
  };
  function filesystem(inputs = sources, deleted?: string) {
    const files = Object.entries(inputs).filter(([name]) => name !== deleted);
    return createMockFilesystem(
      Object.fromEntries(files.map(([name, text]) => [join(root, name), text]))
    ) as unknown as FsLike;
  }
  function select(path: string, removed = false) {
    const fs = filesystem(sources, removed ? path : undefined);
    return folderTestsFor([path], [direct, indirect, other], (file) => sources[file] ?? "", {
      root,
      fs,
    });
  }

  test.each(["js", "mjs"])("follows a .%s package facade to TypeScript", (extension) => {
    const fs = filesystem(
      {
        ...sources,
        [manifest]: JSON.stringify({
          name: "@minsky/domain",
          exports: { "./facade": `./src/facade.${extension}` },
        }),
        [`packages/domain/src/facade.${extension}`]: 'export { value } from "./value.ts";',
      },
      "packages/domain/src/facade.ts"
    );
    expect(
      folderTestsFor([changed], [indirect], () => sources[indirect] ?? "", { root, fs })
    ).toEqual([indirect]);
  });

  test.each(["/reader.ts", "/other.test.ts", "/domain/package.json", "/repo/package.json"])(
    "runs the full main list if the graph cannot read %s",
    (missing) => {
      const memory = filesystem();
      const broken: FsLike = {
        ...memory,
        readFileSync(path) {
          if (path.endsWith(missing)) throw new Error("source disappeared");
          return memory.readFileSync(path);
        },
      };
      const result = selectGateTests(
        { base: "HEAD", reason: "scoped" },
        [changed],
        [direct, indirect, other],
        { root, fs: broken }
      );
      expect(result.plan.base).toBeNull();
      expect(result.folderTests).toEqual([]);
    }
  );

  const scoped: RunPlan = { base: "HEAD", reason: "scoped" };
  const mentionsValue = 'readFileSync("value.ts");';

  // mt#6708: the caller can supply different text for path checks than the checkout imports.
  test("keeps workspace imports alongside matches seen only by the path reader", () => {
    const paths = (file: string) => (file === other ? mentionsValue : "");
    const tests = [indirect, other, direct];

    const selected = folderTestsFor([changed], tests, paths, { root, fs: filesystem() });

    expect(selected).toEqual([indirect, other, direct]);
  });

  test("ignores imports found only by the path reader", () => {
    const paths = () => sources[direct] ?? "";

    const selected = folderTestsFor([changed], [other], paths, { root, fs: filesystem() });

    expect(selected).toEqual([]);
  });

  test("uses one read per test for import, path and directory checks in one plan", () => {
    const named = "src/mentions.test.ts";
    const scan = "src/scan.test.ts";
    const memory = filesystem({
      ...sources,
      [named]: mentionsValue,
      [scan]: "readdirSync(import.meta.dir);",
    });
    const tests = [direct, named, scan, other];
    const reads = new Map<string, number>();
    const fs: FsLike = {
      ...memory,
      readFileSync(path) {
        reads.set(path, (reads.get(path) ?? 0) + 1);
        return memory.readFileSync(path);
      },
    };

    const selection = selectGateTests(scoped, [changed], tests, { root, fs });

    expect(selection).toEqual({ plan: scoped, folderTests: [direct, named, scan] });
    expect(tests.map((file) => reads.get(join(root, file)))).toEqual([1, 1, 1, 1]);
  });

  test("sees a new reference on a later validation of the same workspace", () => {
    const memory = filesystem();
    let text = sources[other];
    const fs: FsLike = {
      ...memory,
      readFileSync(path) {
        if (path === join(root, other) && text !== undefined) return text;
        return memory.readFileSync(path);
      },
    };
    const selectAgain = () => selectGateTests(scoped, [changed], [other], { root, fs });

    expect(selectAgain()).toEqual({ plan: scoped, folderTests: [] });
    text = mentionsValue;
    expect(selectAgain()).toEqual({ plan: scoped, folderTests: [other] });
  });

  test("checks names in a supplied test outside the dependency graph", () => {
    const outside = "extra/consumer.test.ts";
    const fs = filesystem({ ...sources, [outside]: mentionsValue });

    const result = selectGateTests(scoped, [changed], [outside, indirect], { root, fs });

    expect(result).toEqual({ plan: scoped, folderTests: [outside, indirect] });
  });

  test("empty and full plans do not read test sources", () => {
    let reads = 0;
    const memory = filesystem();
    const fs: FsLike = {
      ...memory,
      readFileSync(path) {
        reads += 1;
        return memory.readFileSync(path);
      },
    };
    const full: RunPlan = { base: null, reason: "forced" };

    const empty = selectGateTests(scoped, [], [direct], { root, fs });
    const forced = selectGateTests(full, [changed], [direct], { root, fs });

    expect(empty).toEqual({ plan: scoped, folderTests: [] });
    expect(forced).toEqual({ plan: full, folderTests: [] });
    expect(reads).toBe(0);
  });

  test("includes direct and transitive consumers and leaves unrelated tests out", () => {
    expect(select(changed)).toEqual([direct, indirect]);
  });

  test("a missing package manifest forces the full suite even if the existence probe is false", () => {
    const fs = filesystem(sources, manifest);
    const { plan } = selectGateTests(
      { base: "HEAD", reason: "scoped" },
      [changed],
      [direct, indirect, other],
      { root, fs }
    );
    expect(plan.base).toBeNull();
  });

  test.each(["services/minsky-ops", "services/minsky-mcp"])(
    "local files in %s do not force a full run",
    (dir) => {
      const fs = filesystem({
        ...sources,
        "package.json": '{"workspaces":["packages/*","services/*"]}',
        [`${dir}/deploy.config.ts`]: "export default {};",
        [`${dir}/.DS_Store`]: "",
      });
      const { plan, folderTests } = selectGateTests(
        { base: "HEAD", reason: "scoped" },
        [changed],
        [direct, indirect, other],
        { root, fs }
      );
      expect(plan.base).toBe("HEAD");
      expect(folderTests).toEqual([direct, indirect]);
    }
  );

  test("a real manifest in a deployment directory must still be readable", () => {
    const fs = filesystem({
      ...sources,
      "package.json": '{"workspaces":["packages/*","services/*"]}',
      "services/minsky-ops/deploy.config.ts": "export default {};",
      "services/minsky-ops/package.json": "{",
    });
    const { plan } = selectGateTests({ base: "HEAD", reason: "scoped" }, [changed], [direct], {
      root,
      fs,
    });
    expect(plan.base).toBeNull();
  });

  test("retains consumers of a removed source behind a relative re-export", () => {
    expect(select(changed, true)).toEqual([direct, indirect]);
  });

  test("does not add consumers for a different workspace source", () => {
    expect(select("packages/domain/src/elsewhere.ts")).toEqual([]);
  });
});

describe("folderTestsFor (mt#6345)", () => {
  const LISTS = "tests/unit/names.test.ts";
  const NAMES_ONE_FILE = "tests/unit/one.test.ts";
  const TEXTS: Record<string, string> = {
    [LISTS]: 'readdirSync(join(import.meta.dir, "..", "..", "made-up", "folder"));',
    [NAMES_ONE_FILE]: 'readFileSync(join(import.meta.dir, "../../made-up/folder/a.yml"));',
  };
  const select = (changed: string[]) =>
    folderTestsFor(changed, Object.keys(TEXTS), (file) => TEXTS[file] ?? "");

  test("selects a test that lists a folder for a file it never heard of, and no other test", () => {
    expect(select(["made-up/folder/new.yml"])).toEqual([LISTS]);
  });

  test("includes a removed file named relative to the test without reading the file", () => {
    expect(select(["made-up/folder/a.yml"])).toEqual([LISTS, NAMES_ONE_FILE]);
  });

  test("selects quoted repo paths and constructed paths with a literal final name", () => {
    const texts: Record<string, string> = {
      "direct.test.ts": 'Bun.file("bin/check.sh")',
      "joined.test.ts": 'join(root, "bin", "check.sh")',
      "other.test.ts": 'join(root, "bin", "another.sh")',
    };
    const read = (file: string) => texts[file] ?? "";
    const matches = folderTestsFor(["bin/check.sh"], Object.keys(texts), read);
    expect(matches).toEqual(["direct.test.ts", "joined.test.ts"]);
  });

  test("keeps filenames after another quoted argument and accepts spaces", () => {
    const consumer = "bin/probe.test.ts";
    const read = () => 'spawn(["sh",join(import.meta.dir,"verify today")])';
    expect(folderTestsFor(["bin/verify today"], [consumer], read)).toEqual([consumer]);
  });

  test("accepts a different kind of quote inside a literal filename", () => {
    const file = "bin/quotes.test.ts";
    for (const [name, delimiter] of [
      ["author's.sh", '"'],
      ['say"hi.sh', "'"],
      ["tick`.sh", '"'],
    ] as const) {
      const read = () => `readFile(${delimiter}bin/${name}${delimiter})`;
      expect(folderTestsFor([`bin/${name}`], [file], read)).toEqual([file]);
    }
  });

  test("selects snapshot grouping for the watcher without starting it", () => {
    const directory = "scripts/tab-watcher";
    const testFile = `${directory}/snapshot-grouping.test.ts`;
    const selected = folderTestsFor([`${directory}/tab-watcher.sh`], discoverTestFiles(), (file) =>
      readTextFileSync(join(import.meta.dir, "../..", file))
    );
    expect(selected).toContain(testFile);
  });

  test("selects nothing when nothing changed", () => {
    expect(select([])).toEqual([]);
  });

  test("selects this repository's watched-workflows test for a new workflow file", () => {
    const root = join(import.meta.dir, "..", "..");
    const selected = folderTestsFor(
      [".github/workflows/made-up.yml"],
      discoverTestFiles(),
      (file) => readTextFileSync(join(root, file))
    );
    expect(selected).toContain("scripts/ci/main-watch-workflows.test.ts");
    expect(selected).not.toContain("tests/scripts/find-related-tests.test.ts");
  });
});

describe("runGate (mt#6345)", () => {
  const SCOPED = { base: "abc123def", reason: "" };
  const FULL = { base: null, reason: "" };
  const A = "a.test.ts";
  const FOLDER = "folder.test.ts";

  const ran = (files: string[], failures = 0): StepRun => ({
    output: ` ${files.length} pass\n ${failures} fail\nRan ${files.length} tests across ${files.length} files. [1.00ms]\n`,
    exitCode: failures === 0 ? 0 : 1,
    report: { tests: files.length, skipped: 0, failures, files },
  });
  const NOTHING_SELECTED: StepRun = {
    output:
      "bun test v1.5.0 (9749a871a)\n\n--changed: 1 changed file, but no test files are affected\n\n" +
      " 0 pass\n 0 fail\nRan 0 tests across 0 files. [1.00ms]\n",
    exitCode: 0,
    report: undefined,
  };

  const normal = { plan: SCOPED, allTests: [A, FOLDER], folderTests: [FOLDER], say: () => {} };
  const totalMs = 875_000;

  test("selection and a long main run share the push budget even with a raised override", async () => {
    let now = 0;
    const budget = startGateBudget({ MINSKY_TEST_WATCHDOG_MS: "1800000" }, () => now);
    now += 1500;
    const budgets: (number | undefined)[] = [];
    const failure = await runGate({
      ...normal,
      budget,
      runMain: async (limit, inner) => {
        budgets.push(limit, inner);
        now += 800_000;
        return ran([A]);
      },
      runFiles: async (files, limit) => {
        budgets.push(limit);
        return ran(files);
      },
    });
    expect(failure).toBeUndefined();
    expect(budgets).toEqual([873_500, 863_500, 73_500]);
  });

  test("an exhausted selection budget blocks main even on fallback to full", async () => {
    let now = 0;
    const budget = startGateBudget({}, () => now);
    now = totalMs - 0.1;
    const failure = await runGate({
      ...normal,
      plan: FULL,
      budget,
      runMain: async () => {
        throw new Error("main started");
      },
      runFiles: async () => {
        throw new Error("unexpected second run");
      },
    });
    expect(failure).toContain("main suite");
    expect(failure).toContain("budget");
  });

  test("a late main result cannot grant another step a fresh budget", async () => {
    let now = 0;
    const failure = await runGate({
      ...normal,
      budget: startGateBudget({}, () => now),
      runMain: async () => {
        now = totalMs;
        return ran([A]);
      },
      runFiles: async () => {
        throw new Error("second run started");
      },
    });
    expect(failure).toContain(ADDITIONAL_TESTS);
    expect(failure).toContain("budget");
  });

  test("a late final success still fails closed and names the additional tests", async () => {
    let now = 0;
    const failure = await runGate({
      ...normal,
      budget: startGateBudget({}, () => now),
      runMain: async () => ran([A]),
      runFiles: async (files) => {
        now = totalMs + 1;
        return ran(files);
      },
    });
    expect(failure).toContain(ADDITIONAL_TESTS);
    expect(failure).toContain("budget");
  });

  test("a lower watchdog stays binding with a fixed clock", async () => {
    const failure = await runGate({
      ...normal,
      budget: startGateBudget({ MINSKY_TEST_WATCHDOG_MS: "50000" }, () => 0),
      runMain: async (limit) => {
        expect(limit).toBe(50_000);
        return { ...ran([A]), timedOut: true };
      },
      runFiles: async () => {
        throw new Error("second run started");
      },
    });
    expect(failure).toContain("main suite");
    expect(failure).toContain("budget");
  });

  test("the main cap cannot change unrelated test budgets in child processes", () => {
    const caller = { MINSKY_TEST_WATCHDOG_MS: "1800000", DEBUG_TESTS: "1" };
    const main = mergeChildEnv(caller, gateChildEnv({}, 863_500));
    const additional = mergeChildEnv(caller, gateChildEnv({}));
    expect(resolveWatchdogBudgetMs(WATCHDOG_BUDGETS_MS.MAIN, main)).toBe(863_500);
    for (const env of [main, additional]) {
      expect(resolveWatchdogBudgetMs(WATCHDOG_BUDGETS_MS.RELATED_TESTS_PARTITION, env)).toBe(
        60_000
      );
      expect(env.DEBUG_TESTS).toBe("1");
    }
  });

  test("a small override never turns the nested watchdog off", async () => {
    const failure = await runGate({
      ...normal,
      budget: startGateBudget({ MINSKY_TEST_WATCHDOG_MS: "5000" }, () => 0),
      runMain: async (limit, inner) => {
        expect(limit).toBe(5000);
        expect(inner).toBe(5000);
        return ran([A, FOLDER]);
      },
      runFiles: async () => {
        throw new Error("already ran");
      },
    });
    expect(failure).toBeUndefined();
  });

  test("CI and explicitly full runs keep standalone watchdogs", () => {
    expect(startGateBudget({ CI: "true" })).toBeUndefined();
    expect(startGateBudget({ MINSKY_PREPUSH_FULL_SUITE: "1" })).toBeUndefined();
  });

  /** Runs the gate over canned results and says which files the second step was given. */
  async function gate(plan: RunPlan, main: StepRun, folder: (files: string[]) => StepRun = ran) {
    const given: string[][] = [];
    const said: string[] = [];
    const failure = await runGate({
      plan,
      allTests: [A, FOLDER],
      folderTests: [FOLDER],
      runMain: async () => main,
      runFiles: async (files) => {
        given.push(files);
        return folder(files);
      },
      say: (line) => said.push(line),
    });
    return { failure, given, said };
  }

  test("a broken or deleted script blocks a push until restored", async () => {
    // A child Bun process needs its own real input files and JUnit output.
    const fixture = createIsolatedServices();
    const place = fixture.place();
    const consumer = "consumer.test.ts";
    const script = "report.sh";
    const source = [
      'import { expect, test } from "bun:test";',
      'import { join } from "node:path";',
      'test("shell exit",()=>expect(Bun.spawnSync(["sh",join(import.meta.dir,"report.sh")])',
      ".exitCode).toBe(0));",
    ].join("\n");
    const prepare = (command: string) => {
      const result = Bun.spawnSync(["sh", "-ec", command, "prepare", source], {
        ...place,
        timeout: 15_000,
      });
      expect(result.exitCode).toBe(0);
    };
    const check = () =>
      runGate({
        plan: SCOPED,
        allTests: [consumer],
        folderTests: folderTestsFor([script], [consumer], () => source),
        runMain: async () => NOTHING_SELECTED,
        runFiles: async (files) => {
          const { result, report } = await runWithBunReport(async (args) =>
            Bun.spawnSync(["bun", "test", ...args, ...files.map((file) => `./${file}`)], {
              ...place,
              stderr: "pipe",
              timeout: 15_000,
            })
          );
          const output = `${result.stdout.toString()}\n${result.stderr.toString()}`;
          return { exitCode: result.exitCode, output, report };
        },
        say: () => {},
      });
    try {
      prepare(`printf '%s' "$1" > ${consumer}\nprintf 'exit 1' > ${script}`);
      expect(await check()).toContain(ONE_FAILING_REASON);
      prepare(`mv ${script} renamed.sh`);
      expect(await check()).toContain(ONE_FAILING_REASON);
      prepare(`printf 'exit 0' > ${script}`);
      expect(await check()).toBeUndefined();
    } finally {
      await fixture.stop();
    }
  });

  test("runs the folder tests when bun selected nothing, and fails when one of them fails", async () => {
    expect(await gate(SCOPED, NOTHING_SELECTED)).toMatchObject({
      failure: undefined,
      given: [[FOLDER]],
    });
    const { failure } = await gate(SCOPED, NOTHING_SELECTED, (files) => ran(files, 1));
    expect(failure).toContain(ONE_FAILING_REASON);
  });

  test("runs only the folder tests that bun did not already run", async () => {
    expect((await gate(SCOPED, ran([A]))).given).toEqual([[FOLDER]]);
    expect((await gate(SCOPED, ran([A, FOLDER]))).given).toEqual([]);
  });

  test("fails when the folder step leaves no report or leaves out a file", async () => {
    const noReport = await gate(SCOPED, ran([A]), (files) => ({
      ...ran(files),
      report: undefined,
    }));
    expect(noReport.failure).toContain(NO_SUMMARY_REASON);
    const other = await gate(SCOPED, ran([A]), () => ran([A]));
    expect(other.failure).toContain(`it was given: ${FOLDER}`);
  });

  test("a failing or cut-short main run fails the gate", async () => {
    expect((await gate(SCOPED, ran([A, "b.test.ts"], 2))).failure).toContain(TWO_FAILING_REASON);
    const cutShort = { output: "", exitCode: 0, report: undefined };
    expect((await gate(SCOPED, cutShort)).failure).toContain(NO_SUMMARY_REASON);
  });

  test("says that the folder tests were not run when the main step fails", async () => {
    const notRun = "were not run, because the main step failed";
    const failed = await gate(SCOPED, ran([A], 1));
    expect(failed.given).toEqual([]);
    expect(failed.said.join("\n")).toContain(notRun);
    // Nothing was left out: the main step ran the folder test itself, or the run is a full one.
    expect((await gate(SCOPED, ran([A, FOLDER], 1))).said).toEqual([]);
    expect((await gate(FULL, ran([A, FOLDER], 1))).said).toEqual([]);
  });

  describe("additional files in two groups (mt#6961)", () => {
    const FILES = ["g1.test.ts", "g2.test.ts", "g3.test.ts", "g4.test.ts"];
    const FIRST = FILES.slice(0, 2);
    const SECOND = FILES.slice(2);
    const inTwo = () => [FIRST, SECOND];
    const STEP_NAME = "the additional tests";
    const ADDITIONAL_CUT = "additional tests exceeded the test budget";

    /** Runs the gate with an explicit split. `run` gets each group and its position. */
    async function gateGroups(
      run: (files: string[], group: number) => StepRun | Promise<StepRun>,
      over: Partial<Parameters<typeof runGate>[0]> = {}
    ) {
      const given: string[][] = [];
      const limits: number[] = [];
      const names: string[] = [];
      const said: string[] = [];
      const failure = await runGate({
        plan: SCOPED,
        allTests: [A, ...FILES],
        folderTests: FILES,
        splitFiles: inTwo,
        runMain: async () => ran([A]),
        runFiles: async (files, limit, name) => {
          given.push(files);
          limits.push(limit);
          names.push(name);
          return run(files, given.length);
        },
        say: (line) => said.push(line),
        ...over,
      });
      return { failure, given, limits, names, said };
    }

    test("both groups are active at once and every file is run exactly once", async () => {
      let active = 0;
      let mostActive = 0;
      const bothStarted = Promise.withResolvers<void>();
      const { failure, given } = await gateGroups(async (files) => {
        active += 1;
        mostActive = Math.max(mostActive, active);
        // One call with the whole list has no partner to wait for.
        if (active === 2 || files.length === FILES.length) bothStarted.resolve();
        await bothStarted.promise;
        active -= 1;
        return ran(files);
      });
      expect(failure).toBeUndefined();
      expect(mostActive).toBe(2);
      expect(given.flat().sort()).toEqual(FILES);
    });

    const cutShort: StepRun = { output: "", exitCode: 0, report: undefined };
    test.each<[string, string, (files: string[]) => StepRun]>([
      ["has a failing test", ONE_FAILING_REASON, (files) => ran(files, 1)],
      ["leaves no report", NO_SUMMARY_REASON, () => cutShort],
      ["loads no test", NO_SUMMARY_REASON, () => NOTHING_SELECTED],
      ["reports no file", "no result for 2 file(s)", () => ran([])],
      ["leaves out a file", "no result for 1 file(s)", (files) => ran(files.slice(1))],
      ["exits non-zero after a clean report", "exited 143", (f) => ({ ...ran(f), exitCode: 143 })],
      ["times out", "budget", (files) => ({ ...ran(files), timedOut: true })],
    ])("a group that %s fails the gate beside a clean one", async (_what, reason, fault) => {
      for (const faulty of [1, 2]) {
        const { failure } = await gateGroups((files, group) =>
          group === faulty ? fault(files) : ran(files)
        );
        expect(failure).toContain(ADDITIONAL_TESTS);
        expect(failure).toContain(reason);
      }
    });

    // Each fault is the only one in its run, and the file named in the failure tells them apart.
    test.each<[string, (own: string[], other: string[]) => string | undefined]>([
      ["one file of the other group", (_own, other) => other[0]],
      ["one of its own files twice", (own) => own[0]],
    ])("a group that also ran %s fails the gate and names it", async (_what, pick) => {
      for (const [faulty, own, other] of [
        [1, FIRST, SECOND],
        [2, SECOND, FIRST],
      ] as const) {
        const extra = pick([...own], [...other]) ?? "";
        const { failure } = await gateGroups((files, group) =>
          ran(group === faulty ? [...files, extra] : files)
        );
        expect(failure).toBe(
          `additional tests FAILED (fail-closed): group ${faulty} of 2: ` +
            `bun ran other files than it was given: not assigned exactly once: ${extra}`
        );
      }
    });

    test("names every fault when both groups fail in different ways", async () => {
      const { failure } = await gateGroups((files, group) =>
        group === 1 ? ran(files, 1) : { ...ran(files), timedOut: true }
      );
      expect(failure).toContain(`group 1 of 2: bun test reported ${ONE_FAILING_REASON}`);
      expect(failure).toEndWith(`; ${ADDITIONAL_CUT}: group 2 of 2`);
    });

    test.each([
      [[1], "group 1 of 2"],
      [[2], "group 2 of 2"],
      [[1, 2], "group 1 of 2, group 2 of 2"],
    ])("names the groups that timed out: %j", async (slow, named) => {
      const { failure } = await gateGroups((files, group) => ({
        ...ran(files),
        timedOut: slow.includes(group),
      }));
      expect(failure).toBe(`${ADDITIONAL_CUT}: ${named}`);
    });

    test("gives each run the name that its watchdog message uses", async () => {
      const split = await gateGroups((files) => ran(files));
      expect(split.names).toEqual([`${STEP_NAME}, group 1 of 2`, `${STEP_NAME}, group 2 of 2`]);

      const serial = await gateGroups((files) => ({ ...ran(files), timedOut: true }), {
        splitFiles: undefined,
      });
      expect(serial.names).toEqual([STEP_NAME]);
      expect(serial.failure).toBe(ADDITIONAL_CUT);
    });

    test("waits for the other group when one cannot start", async () => {
      const release = Promise.withResolvers<void>();
      let finished = false;
      const { failure } = await gateGroups(async (files, group) => {
        if (group === 1) {
          // Released only after this rejection has been delivered.
          setTimeout(release.resolve, 0);
          throw new Error("spawn refused");
        }
        await release.promise;
        finished = true;
        return ran(files);
      });
      expect(finished).toBe(true);
      expect(failure).toContain("group 1 of 2: could not run: Error: spawn refused");
    });

    test("gives both groups the time that is left, not a new budget each", async () => {
      let now = 0;
      const { failure, limits } = await gateGroups(
        (files, group) => {
          if (group === 2) now = totalMs;
          return ran(files);
        },
        {
          budget: startGateBudget({}, () => now),
          runMain: async () => {
            now = 800_000;
            return ran([A]);
          },
        }
      );
      expect(limits).toEqual([75_000, 75_000]);
      expect(failure).toBe(ADDITIONAL_CUT);
    });

    test("deducts synchronous launch work from the second group deadline", async () => {
      let now = 0;
      const { failure, limits } = await gateGroups(
        (files) => {
          now += 5;
          return ran(files);
        },
        { budget: { main: 100, additional: 70, remaining: () => 100 - now } }
      );
      expect(limits).toEqual([70, 65]);
      expect(failure).toBeUndefined();
    });

    test("joins the first group without starting another past the shared deadline", async () => {
      let now = 0;
      const { failure, given } = await gateGroups(
        (files) => {
          now = 70;
          return ran(files);
        },
        { budget: { main: 100, additional: 70, remaining: () => 100 - now } }
      );
      expect(given).toEqual([FIRST]);
      expect(failure).toBe(`${ADDITIONAL_CUT}: group 2 of 2 not started`);
    });

    test.each([
      ["drops a file", [FIRST, ["g3.test.ts"]]],
      ["repeats a file", [FIRST, [...SECOND, "g1.test.ts"]]],
      ["adds a file", [FIRST, [...SECOND, "extra.test.ts"]]],
      ["has an empty group", [FILES, []]],
      ["has no group", []],
    ])("starts nothing when the split %s", async (_what, groups) => {
      const { failure, given } = await gateGroups((files) => ran(files), {
        splitFiles: () => groups,
      });
      expect(failure).toContain("additional tests FAILED");
      expect(given).toEqual([]);
    });

    test("splits only what the main run left, and nothing when it failed or ran all", async () => {
      const asked: string[][] = [];
      const splitFiles = (files: readonly string[]) => {
        asked.push([...files]);
        return [[...files]];
      };
      const over = (main: StepRun) =>
        gateGroups((files) => ran(files), { splitFiles, runMain: async () => main });
      expect((await over(ran([A, ...FIRST]))).failure).toBeUndefined();
      expect((await over(ran([A, ...FILES]))).failure).toBeUndefined();
      expect((await over(ran([A], 1))).failure).toContain("main suite FAILED");
      expect(asked).toEqual([SECOND]);
    });

    test("says how to repeat a failed group in the same order", async () => {
      const { said } = await gateGroups((files, group) => {
        const run = ran(files, group === 2 ? 1 : 0);
        return { ...run, output: ` --seed=5\nnested\n\n --seed=77\n${run.output}` };
      });
      const repeats = said.filter((line) => line.includes("--seed="));
      expect(repeats).toHaveLength(1);
      expect(repeats[0]).toContain("./g3.test.ts ./g4.test.ts --seed=77");
    });

    test("offers no seed of a nested run when the group left no report", async () => {
      const { failure, said } = await gateGroups((files, group) =>
        group === 2 ? { ...cutShort, output: " --seed=5\n 1 pass\n 0 fail\n" } : ran(files)
      );
      expect(failure).toContain(`group 2 of 2: ${NO_SUMMARY_REASON}`);
      expect(said.filter((line) => line.includes("--seed="))).toEqual([]);
    });
  });

  test("a full run has no second step and must have run every file", async () => {
    expect(await gate(FULL, ran([A, FOLDER]))).toMatchObject({ failure: undefined, given: [] });
    expect((await gate(FULL, ran([A]))).failure).toContain(`it was given: ${FOLDER}`);
    expect((await gate(FULL, NOTHING_SELECTED)).failure).toContain(NO_SUMMARY_REASON);
  });
});

describe("selectedNothing (mt#3562)", () => {
  // Captured from `bun test --changed` on bun 1.5.0, which loads no test file and writes no report.
  // The version line is stdout, the rest stderr; the runner joins the two. With `randomize = true`
  // (bunfig.toml) bun puts the seed line between the `--changed` line and the counts.
  const VERSION = "bun test v1.5.0 (9749a871a)\n";
  const SEED = " --seed=1650514524\n";
  const COUNTS = " 0 pass\n 0 fail\nRan 0 tests across 0 files. [434.00ms]\n";
  const emptySelection = (line: string, seed = SEED) => `${VERSION}\n${line}\n\n${seed}${COUNTS}`;
  const NOT_AFFECTED = "--changed: 1 changed file, but no test files are affected";
  const NO_CHANGES = "--changed: no changed files, nothing to run";
  const BANNER = "🔇 Global test setup: Logger and console mocked to prevent output during tests";

  test("recognizes bun's legitimate zero-selection output, seed line included (mt#6232)", () => {
    expect(selectedNothing(emptySelection(NOT_AFFECTED))).toBe(true);
    expect(selectedNothing(emptySelection(NO_CHANGES))).toBe(true);
  });

  test("recognizes it from a run that printed no seed line", () => {
    expect(selectedNothing(emptySelection(NOT_AFFECTED, ""))).toBe(true);
  });

  test("recognizes it through ANSI colouring", () => {
    const coloured = emptySelection(`\x1b[2m${NOT_AFFECTED}\x1b[0m`, "\x1b[0m --seed=5\x1b[0m\n");
    expect(selectedNothing(coloured)).toBe(true);
  });

  test("does NOT fire on a run that selected files", () => {
    const selected = "--changed: 179 changed files, running 161/887 test files";
    expect(selectedNothing(emptySelection(selected))).toBe(false);
  });

  test("does NOT fire on a run that ends early with no report", () => {
    expect(selectedNothing(VERSION)).toBe(false);
    expect(selectedNothing(`${VERSION}\n${NOT_AFFECTED}\n\n${SEED}`)).toBe(false);
  });

  test("does NOT fire when a loaded test file printed the same lines (mt#5639)", () => {
    // Loading any test file runs the preload, whose banner a test cannot take back.
    expect(selectedNothing(`${BANNER}\n${emptySelection(NOT_AFFECTED)}`)).toBe(false);
    expect(selectedNothing(`${emptySelection(NOT_AFFECTED)}${BANNER}\n`)).toBe(false);
  });

  test("allows the seed line only where bun prints it (mt#6232)", () => {
    const misplaced = [
      `${VERSION}\n${SEED}${NOT_AFFECTED}\n\n${COUNTS}`,
      `${emptySelection(NOT_AFFECTED, "")}${SEED}`,
      emptySelection(NOT_AFFECTED, `${SEED}${SEED}`),
      emptySelection(NOT_AFFECTED, " --seed=abc\n"),
      `${VERSION}\n${NOT_AFFECTED}\n\n 0 pass\n${SEED} 0 fail\nRan 0 tests across 0 files. [1.00ms]\n`,
    ];
    expect(misplaced.map((output) => selectedNothing(output))).toEqual(misplaced.map(() => false));
  });
});

// ---------------------------------------------------------------------------
// mt#5639: a run is judged by its own JUnit report, not by text a test can print
// ---------------------------------------------------------------------------

describe("evaluateReportedRun (mt#5639)", () => {
  const NESTED = " 1 pass\n 0 fail\nRan 1 test across 1 file. [3.00ms]\n";
  const DISAGREES_REASON = 'no completion summary and "0 fail" line that agree';
  const report = (over: Partial<BunRunReport> = {}): BunRunReport => ({
    tests: 5,
    skipped: 0,
    failures: 0,
    files: ["a.test.ts", "b.test.ts"],
    ...over,
  });
  const CLEAN = " 5 pass\n 0 fail\nRan 5 tests across 2 files. [9.00ms]\n";

  test("passes when the report and the run's own summary agree, whatever was printed around it", () => {
    for (const output of [CLEAN, NESTED + CLEAN, CLEAN + NESTED]) {
      const verdict = evaluateReportedRun({ output, exitCode: 0, report: report() });
      expect(verdict).toEqual({
        ok: true,
        reason: "",
        counts: { tests: 5, files: 2, failures: 0 },
      });
    }
  });

  test("fails without a report, however convincing the output is, and offers no counts", () => {
    const verdict = evaluateReportedRun({ output: CLEAN, exitCode: 0, report: undefined });
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain(NO_SUMMARY_REASON);
    expect(verdict.counts).toBeUndefined();
  });

  test("fails on the report's failures even when only a passing nested summary was printed", () => {
    const failed = report({ failures: 2 });
    const verdict = evaluateReportedRun({ output: NESTED, exitCode: 1, report: failed });
    expect(verdict.reason).toContain(TWO_FAILING_REASON);
    expect(verdict.counts).toEqual({ tests: 5, files: 2, failures: 2 });
  });

  test("fails when the report lacks a file the run was given, and names it", () => {
    const over = (files: string[]) =>
      evaluateReportedRun({ output: CLEAN, exitCode: 0, report: report(), files });
    expect(over(["a.test.ts", "b.test.ts"]).ok).toBe(true);
    const verdict = over(["a.test.ts", "b.test.ts", "c.test.ts"]);
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain("no result for 1 file(s) it was given: c.test.ts");
  });

  test("fails when the run's own summary never printed, though a nested one did", () => {
    const verdict = evaluateReportedRun({ output: NESTED, exitCode: 0, report: report() });
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain(DISAGREES_REASON);
  });

  test("takes the total from the report when a late nested summary has the same file count", () => {
    const oneFile = report({ tests: 2, skipped: 1, files: ["a.test.ts"] });
    const outer = " 1 pass\n 1 skip\n 0 fail\nRan 2 tests across 1 file. [9.00ms]\n";
    const verdict = evaluateReportedRun({ output: outer + NESTED, exitCode: 0, report: oneFile });
    expect(verdict.ok).toBe(true);
    expect(verdict.counts?.tests).toBe(2);
    // The nested summary alone does not count as this run's, although its file count matches.
    const alone = evaluateReportedRun({ output: NESTED, exitCode: 0, report: oneFile });
    expect(alone.reason).toContain(DISAGREES_REASON);
  });

  test("does not pair one run's 0 fail line with another run's summary line", () => {
    const outerWithoutFailLine =
      " 5 pass\n 9 expect() calls\nRan 5 tests across 2 files. [9.00ms]\n";
    // A complete nested block, a nested block cut off after its fail line, and a stray line.
    for (const before of [NESTED, " 1 pass\n 0 fail\n", " 0 fail\nsome other output\n"]) {
      const output = before + outerWithoutFailLine;
      const verdict = evaluateReportedRun({ output, exitCode: 0, report: report() });
      expect(verdict.reason).toContain(DISAGREES_REASON);
    }
  });

  test("accepts bun's own block with each detail line it can print between the two counts", () => {
    // Captured from bun 1.5.0.
    const details = [
      "",
      " 2 expect() calls\n",
      " 2 snapshots, 2 expect() calls\n",
      "snapshots: 1 passed, 1 added\n 2 expect() calls\n",
    ];
    for (const detail of details) {
      const output = ` 4 pass\n 1 skip\n 0 fail\n${detail}Ran 5 tests across 2 files. [9.00ms]\n`;
      expect(evaluateReportedRun({ output, exitCode: 0, report: report() }).ok).toBe(true);
    }
  });

  test("allows a -t filter's lower printed count only up to the number reported as skipped", () => {
    const output = " 1 pass\n 4 filtered out\n 0 fail\nRan 1 test across 2 files. [9.00ms]\n";
    const run = (skipped: number, filtered: boolean) =>
      evaluateReportedRun({ output, exitCode: 0, report: report({ skipped }), filtered });
    expect(run(4, true).counts?.tests).toBe(1);
    expect(run(4, true).ok).toBe(true);
    expect(run(3, true).ok).toBe(false);
    expect(run(4, false).ok).toBe(false);
  });
});

describe("evaluateReportedRun on a run with no nested summaries (mt#2716)", () => {
  const one: BunRunReport = { tests: 1, skipped: 0, failures: 0, files: ["a.test.ts"] };
  // Bun prints the singular "1 test" and "1 file" (mt#3014).
  const SINGLE = " 1 pass\n 0 fail\nRan 1 test across 1 file. [0.10s]\n";
  // As printed under FORCE_COLOR, which agent shells set (mt#3075).
  const COLORED =
    "\x1b[0m\x1b[32m 1 pass\x1b[0m\n\x1b[0m\x1b[2m 0 fail\x1b[0m\n" +
    "Ran 1 test across 1 file. \x1b[0m\x1b[2m[\x1b[1m140.00ms\x1b[0m\x1b[2m]\x1b[0m\n";

  test("passes a single-test single-file run, colored or not", () => {
    for (const output of [SINGLE, COLORED]) {
      expect(evaluateReportedRun({ output, exitCode: 0, report: one }).ok).toBe(true);
    }
  });

  test("fails a non-zero exit although the report and the summary are clean", () => {
    const verdict = evaluateReportedRun({ output: SINGLE, exitCode: 1, report: one });
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain("exited 1 although it reported 0 failures");
  });

  test("fails output that has no completion summary at all, although a report exists", () => {
    const verdict = evaluateReportedRun({ output: "stack trace\n", exitCode: 0, report: one });
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain("no completion summary in the output");
  });
});

describe("parseBunRunReport (mt#5639)", () => {
  // Captured from bun 1.5.0, with attributes this parser ignores left out.
  const XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="3" assertions="0" failures="1" skipped="1" time="0.008">
  <testsuite name="a.test.ts" file="a.test.ts" tests="3" failures="1" skipped="1" time="0.001">
    <testsuite name="&lt;testsuite file=&quot;evil.ts&quot;&gt;" file="a.test.ts" tests="1" failures="1">
      <testcase name="h1" file="a.test.ts">
        <failure type="Error" message="&lt;/testsuites&gt;">Error: &lt;/testsuites&gt;</failure>
      </testcase>
    </testsuite>
    <testcase name="own" file="a.test.ts" />
  </testsuite>
  <testsuite name="r&amp;d.test.ts" file="r&amp;d.test.ts" tests="0" failures="0" skipped="0">
  </testsuite>
</testsuites>`;

  test("counts loaded files, not describe blocks or test names that look like tags", () => {
    expect(parseBunRunReport(XML)).toEqual({
      tests: 3,
      skipped: 1,
      failures: 1,
      files: ["a.test.ts", "r&d.test.ts"],
    });
  });

  test("rejects a report that is cut short, unbalanced, empty, or not a report", () => {
    const cutShort = XML.slice(0, XML.lastIndexOf("</testsuites>"));
    const lastSuiteEnd = XML.lastIndexOf("  </testsuite>");
    const unclosedSuite = `${XML.slice(0, lastSuiteEnd)}</testsuites>`;
    const extraClose = `${XML.slice(0, lastSuiteEnd)}</testsuite></testsuite></testsuites>`;
    const malformed = [cutShort, unclosedSuite, extraClose, "", "not xml {{{"];
    for (const xml of [...malformed, "<testsuites></testsuites>"]) {
      expect(parseBunRunReport(xml)).toBeUndefined();
    }
  });
});
