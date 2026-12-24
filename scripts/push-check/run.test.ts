/**
 * What the quick check makes of the results of its programs. The programs are fakes that find what
 * the test has planted in one of two trees: the pushed one, and the base it started from.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the check reads the files of a checked-out tree */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, relative } from "path";
import type { Exec, Finding } from "../merge-combination/install";
import { startPrograms, STOPPED, type Programs } from "./environment";
import { HOOK_SUITE, discoverTests } from "../run-tests-hooks";
import { discoverTestFiles } from "../run-tests-main";
import {
  checkPush,
  inSecondZone,
  SUITES,
  TIME_ZONES,
  type CheckEvent,
  type PushCheckInput,
  type PushCheckResult,
  type Suite,
} from "./run";

const CHANGED = "packages/domain/src/count.ts";
const DISTANT = "src/far/total.test.ts";
const UNRELATED = "src/unrelated.test.ts";
/** Reaches the changed file through an `import()` alone: it loads it only when its line runs. */
const LAZY = "src/far/lazy.test.ts";
const SECOND_ZONE = TIME_ZONES[1] ?? "";
const LOADS_LATE = "lazy > loads it late";

/** What the programs find in a tree, by file. */
interface Planted {
  /** Failing tests, as `describe > name`. With a zone in front, only there: `Zone|describe > name`. */
  failing: Record<string, string[]>;
  /** Test files that pass from the second time on. */
  random: string[];
  types: Record<string, string>;
  lint: Record<string, string[]>;
  unformatted: string[];
}

let folder: string;
let root: string;
let pushed: Planted;
let base: Planted;
let changed: string[];
let commands: string[];
let broken: string | undefined;
let atOnce: number;
let mostAtOnce: number;
let events: CheckEvent[];
/** How many programs had been started when each thing was told. */
let startedWhen: number[];

const nothing = (): Planted => ({ failing: {}, random: [], types: {}, lint: {}, unformatted: [] });

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "push-check-test-")));
  root = join(folder, "tree");
  [pushed, base, changed, commands, broken] = [nothing(), nothing(), [CHANGED], [], undefined];
  [atOnce, mostAtOnce, events, startedWhen] = [0, 0, [], []];
  write({
    "package.json": '{ "workspaces": ["packages/*"], "scripts": {} }',
    "packages/domain/package.json":
      '{ "name": "@minsky/domain", "exports": { "./*": "./src/*.ts" } }',
    "scripts/ci/test-shard-weights.json": "{}",
    "eslint.config.js": "",
    [CHANGED]: "export const count = 1;\n",
    "src/far/total.ts":
      'import { count } from "@minsky/domain/count";\nexport const total = count;\n',
    [DISTANT]: 'import { total } from "./total";\ntest("adds up", () => total);\n',
    [UNRELATED]: 'test("nothing to do with it", () => {});\n',
  });
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

function write(files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

function filesIn(tree: string): string[] {
  return readdirSync(tree, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(tree, join(entry.parentPath, entry.name)));
}

const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });

function runBunTest(command: string[], tree: Planted, zone: string) {
  const names = command.filter((arg) => arg.includes(".test.")).map((file) => file.slice(2));
  const suites = names.map((file) => {
    const failing = (tree.failing[file] ?? [])
      .filter((name) => !name.includes("|") || name.startsWith(`${zone}|`))
      .map((name) => name.split("|").at(-1) ?? "");
    if (tree.random.includes(file)) delete tree.failing[file];
    const cases = failing.map((name) => {
      const [describe, title] = name.split(" > ");
      return `<testcase name="${title}" classname="${describe}" file="${file}"><failure type="x" /></testcase>`;
    });
    return {
      failures: cases.length,
      xml: `<testsuite file="${file}">${cases.join("")}</testsuite>`,
      // As `bun test` writes it while it runs: the file, then a line for each failing test.
      lines: [`${file}:`, ...failing.map((name) => `(fail) ${name} [0.10ms]`)].join("\n"),
    };
  });
  const failures = suites.reduce((sum, suite) => sum + suite.failures, 0);
  const tests = names.length + failures;
  const reportPath = command.find((arg) => arg.startsWith("--reporter-outfile="))?.split("=")[1];
  const xml = suites.map((suite) => suite.xml).join("");
  writeFileSync(
    reportPath ?? "",
    `<testsuites tests="${tests}" skipped="0" failures="${failures}">${xml}</testsuites>`
  );
  const lines = suites.map((suite) => suite.lines).join("\n");
  const summary = `${lines}\n ${failures} fail\nRan ${tests} tests across ${names.length} files\n`;
  return { exitCode: failures > 0 ? 1 : 0, stdout: "", stderr: summary };
}

const execIn =
  (zone: string): Exec =>
  async (command, cwd) => {
    atOnce += 1;
    mostAtOnce = Math.max(mostAtOnce, atOnce);
    // Lets the other programs start before this one ends, as real ones would.
    await new Promise((resolve) => setImmediate(resolve));
    atOnce -= 1;

    const line = command.join(" ");
    const inBase = cwd.startsWith(join(folder, "base"));
    const tree = inBase ? base : pushed;
    commands.push(`${inBase ? "base" : "pushed"} ${zone}: ${line}`);
    if (broken !== undefined && line.includes(broken)) {
      return { exitCode: 134, stdout: "", stderr: "out of memory" };
    }
    if (line.startsWith("git worktree add")) {
      cpSync(cwd, join(folder, "base"), { recursive: true });
      return ok();
    }
    if (line.startsWith("git worktree remove")) return ok();
    if (line.startsWith("git ls-files")) return ok(filesIn(cwd).join("\n"));
    if (line.startsWith("bun install")) return ok();
    // The look at the base writes its generated files after the installation there.
    // It writes no report here, which reads as no source left out.
    if (line.endsWith(" bun run src/cli.ts compile")) return ok();
    if (line.startsWith("bun test")) return runBunTest(command, tree, zone);
    if (line.includes("tsgo")) {
      const errors = Object.entries(tree.types).map(
        ([file, text]) => `${file}(3,1): error ${text}`
      );
      return { ...ok(errors.join("\n")), exitCode: errors.length > 0 ? 2 : 0 };
    }
    if (command[0]?.endsWith("/eslint")) {
      const results = Object.entries(tree.lint).map(([file, found]) => ({
        filePath: join(cwd, file),
        messages: found.map((message, i) => ({ ruleId: "custom/new-rule", line: 7 + i, message })),
      }));
      return { ...ok(JSON.stringify(results)), exitCode: results.length > 0 ? 1 : 0 };
    }
    if (command[0]?.endsWith("/prettier")) {
      return { ...ok(tree.unformatted.join("\n")), exitCode: tree.unformatted.length > 0 ? 1 : 0 };
    }
    throw new Error(`the test does not know: ${line}`);
  };

/** The real limit and the real stop, over programs that are fakes. */
let programs: Programs;
beforeEach(() => {
  programs = startPrograms({}, [], (command, cwd, { TZ = "default" }, onErrors) => ({
    stop: () => {},
    result: execIn(TZ)(command, cwd).then((result) => {
      onErrors?.(result.stderr);
      return result;
    }),
  }));
});

function check(
  processes = 6,
  suites?: readonly Suite[],
  installed?: Finding[],
  more: Partial<PushCheckInput> = {}
): Promise<PushCheckResult> {
  programs.atMost(processes);
  return checkPush({
    root,
    mergeBase: "base0000000",
    tree: { changed, removed: [], files: filesIn(root), contentOf: () => undefined },
    programs,
    processes,
    baseFolder: join(folder, "base"),
    suites,
    installed,
    onEvent: (event) => {
      events.push(event);
      startedWhen.push(commands.length);
    },
    // Step 1 with nothing beside the tests that load a changed file, unless a test asks for more.
    firstStep: { folderTests: false, secondZone: false },
    ...more,
  });
}

const ran = (what: string): string[] => commands.filter((line) => line.includes(what));

test("nothing fails: passes, with the time of every part, and does not look at the base", async () => {
  const result = await check();
  expect(result).toMatchObject({ verdict: "pass", failures: [], notes: [] });
  // What the first verdict waits for comes first. No test waits for step 2 in the first zone
  // here, so that part is not there.
  expect(result.parts.map(({ part }) => part)).toEqual([
    "selection",
    "first tests UTC",
    "lint",
    "format",
    "types",
    `other tests ${SECOND_ZONE}`,
  ]);
  expect(ran("base ")).toEqual([]);
});

test("the tests that reach the change run in both time zones, and no others", async () => {
  const result = await check();
  expect(result.selection).toMatchObject({ everything: [], tests: [DISTANT], reached: 1 });
  expect(ran("bun test").map((line) => line.split(":")[0])).toEqual([
    "pushed UTC",
    `pushed ${SECOND_ZONE}`,
  ]);
  expect(ran("unrelated")).toEqual([]);
});

test("a broken function with a distant test is found", async () => {
  pushed.failing[DISTANT] = ["total > adds up"];
  expect(await check()).toMatchObject({
    verdict: "fail",
    failures: [
      {
        ...{ check: "tests", file: DISTANT, details: ["total > adds up"], steps: 2, atLoad: true },
        ...{ step: 1, edge: "load" },
      },
    ],
  });
  expect(ran("git worktree remove")).toHaveLength(1);
});

test("a type error in a project that the push did not touch is found", async () => {
  pushed.types["services/reviewer/src/uses-count.ts"] = "TS2322: Type 'string' is not 'number'.";
  expect(await check()).toMatchObject({
    verdict: "fail",
    failures: [{ check: "types", file: "services/reviewer/src/uses-count.ts" }],
  });
});

test("a new lint rule is tried on every file, and what it refuses is found", async () => {
  changed = ["eslint.config.js"];
  pushed.lint[UNRELATED] = ["Do not do this"];
  const result = await check();
  expect(result.selection.lint).toBe("all");
  expect(ran("eslint")[0]).toContain(" . --concurrency 6");
  expect(result).toMatchObject({ verdict: "fail", failures: [{ check: "lint", file: UNRELATED }] });
});

test("a file that is not formatted is found", async () => {
  pushed.unformatted = [CHANGED];
  expect((await check()).failures).toEqual([
    { check: "format", file: CHANGED, details: ["not formatted, repair it with prettier --write"] },
  ]);
});

test("the second zone has exactly the test files that CI runs in its second zone", () => {
  // CI's own lists, read as its scripts read them: from the root of the repository, which is
  // where this suite runs.
  const inCi = [
    ...discoverTestFiles().map((file) => file.replace(/^\.\//, "")),
    ...discoverTests(HOOK_SUITE),
  ];
  expect(inCi.length).toBeGreaterThan(1000);
  expect(inCi.filter((file) => !inSecondZone(file))).toEqual([]);
  // And nothing else of the folders with tests that CI runs in the first zone only.
  const others = ["eslint-rules", "tests", "src/cockpit/web", "services/reviewer/src"].flatMap(
    (folder) => [...new Bun.Glob(`${folder}/**/*.test.{ts,tsx,js}`).scanSync({ cwd: "." })]
  );
  const known = new Set(inCi);
  const more = others.filter((file) => !file.includes("node_modules/") && !known.has(file));
  expect(more.length).toBeGreaterThan(100);
  expect(more.filter(inSecondZone)).toEqual([]);
});

test("the web app and the services run in the first zone only, as in CI", async () => {
  const web = "src/cockpit/web/widgets/Total.test.tsx";
  const service = "services/reviewer/src/total.test.ts";
  write({
    [web]: 'import { total } from "../../../far/total";\ntotal;\n',
    [service]: 'import { total } from "../../../src/far/total";\ntotal;\n',
  });
  await check();
  const inZone = (zone: string): string =>
    ran("bun test")
      .filter((line) => line.startsWith(`pushed ${zone}`))
      .join("\n");
  expect(inZone("UTC")).toContain("Total.test.tsx");
  expect(inZone("UTC")).toContain(" ./src/total.test.ts");
  expect(inZone(SECOND_ZONE)).toContain(DISTANT);
  expect(inZone(SECOND_ZONE)).not.toContain("Total.test.tsx");
  expect(inZone(SECOND_ZONE)).not.toContain("services/");
  expect(inZone(SECOND_ZONE)).not.toContain(" ./src/total.test.ts");
});

test("a test that fails in the second time zone only is run again there, and found", async () => {
  pushed.failing[DISTANT] = [`${SECOND_ZONE}|total > adds up`];
  const result = await check();
  expect(result.verdict).toBe("fail");
  expect(ran("bun test").filter((line) => line.startsWith(`pushed ${SECOND_ZONE}`))).toHaveLength(
    2
  );
  expect(ran("bun test").filter((line) => line.startsWith("pushed UTC"))).toHaveLength(1);
});

test("a test that fails once and passes alone does not fail the push", async () => {
  pushed.failing[DISTANT] = ["total > adds up"];
  pushed.random = [DISTANT];
  const result = await check();
  expect(result.verdict).toBe("pass");
  expect(result.notes).toEqual([`${DISTANT} failed once and passed alone (UTC)`]);
});

test("what fails on the base already is a note, not a failure of the push", async () => {
  pushed.types[CHANGED] = "TS2322: Wrong.";
  base.types[CHANGED] = "TS2322: Wrong.";
  const result = await check();
  expect(result.verdict).toBe("pass");
  expect(result.notes).toEqual([`types of ${CHANGED} fails on the base already (base00000)`]);
});

test("a test that the base breaks in one zone does not excuse what the push breaks in the other", async () => {
  pushed.failing[DISTANT] = ["UTC|total > adds up"];
  base.failing[DISTANT] = [`${SECOND_ZONE}|total > adds up`];
  const result = await check();
  expect(result.verdict).toBe("fail");
  expect(result.failures).toEqual([
    {
      ...{ check: "tests", file: DISTANT, details: ["total > adds up (UTC)"] },
      ...{ steps: 2, atLoad: true, step: 1, edge: "load" },
    },
  ]);
  // On the base it ran where it failed here, and nowhere else.
  expect(ran("base ").filter((line) => line.includes("bun test"))).toEqual([
    expect.stringMatching(/^base UTC: /),
  ]);
});

test("a test that the base breaks in the second zone already is not blamed on the push", async () => {
  pushed.failing[DISTANT] = [`${SECOND_ZONE}|total > adds up`];
  base.failing[DISTANT] = [`${SECOND_ZONE}|total > adds up`];
  const result = await check();
  expect(result.verdict).toBe("pass");
  expect(result.notes).toEqual([
    `tests of ${DISTANT} (${SECOND_ZONE}) fails on the base already (base00000)`,
  ]);
});

test("a test that fails in both zones is one failure, and the base is asked in both", async () => {
  pushed.failing[DISTANT] = ["total > adds up"];
  base.failing[DISTANT] = ["UTC|total > adds up"];
  const result = await check();
  expect(result.failures).toEqual([
    {
      check: "tests",
      file: DISTANT,
      details: [`total > adds up (${SECOND_ZONE})`],
      steps: 2,
      atLoad: true,
      // The first zone's failure is the base's own, so what is left was found in step 2 alone.
      step: 2,
      edge: "load",
    },
  ]);
  expect(result.notes).toEqual([`tests of ${DISTANT} (UTC) fails on the base already (base00000)`]);
});

const LOCKFILE: Finding = {
  check: "dependencies",
  file: "bun.lock",
  details: [{ id: "does not fit", text: "does not fit the package.json files, run bun install" }],
};

test("a bun.lock that does not fit the package.json files fails the push", async () => {
  const result = await check(6, undefined, [LOCKFILE]);
  expect(result.verdict).toBe("fail");
  expect(result.failures).toEqual([
    {
      check: "dependencies",
      file: "bun.lock",
      details: ["does not fit the package.json files, run bun install"],
    },
  ]);
});

test("after a stop no further program starts, and there is no verdict", async () => {
  const many = Object.fromEntries(
    Array.from({ length: 40 }, (_, i) => [
      `src/far/more-${i}.test.ts`,
      'import { total } from "./total";\ntotal;\n',
    ])
  );
  write(many);
  const stopAtFirst: Suite = {
    name: "stops",
    step: 1,
    jobs: () => [
      async () => {
        programs.stopAll();
        return { findings: [] };
      },
    ],
  };
  // One at a time, and the stop first: everything else is still waiting for its turn.
  await expect(check(1, [stopAtFirst, ...SUITES])).rejects.toThrow(STOPPED);
  expect(commands).toEqual([]);
});

test("a program that ends without a result means no result, never a pass", async () => {
  broken = "tsgo";
  const result = await check();
  expect(result.verdict).toBe("no-result");
  expect(result.problem).toContain("out of memory");
});

test("every test runs when the packages changed, and the result says why", async () => {
  changed = ["package.json"];
  const result = await check();
  expect(result.selection.everything).toHaveLength(1);
  expect(result.selection.tests.toSorted()).toEqual([DISTANT, UNRELATED].toSorted());
  expect(ran("bun test")[0]).toContain("unrelated");
});

test("never more programs at once than it was allowed", async () => {
  const many = Object.fromEntries(
    Array.from({ length: 40 }, (_, i) => [
      `src/far/more-${i}.test.ts`,
      'import { total } from "./total";\ntotal;\n',
    ])
  );
  write(many);
  // Failing tests too: they run again alone, and once more on the base.
  for (const file of Object.keys(many)) pushed.failing[file] = ["total > adds up"];
  pushed.types[CHANGED] = "TS2322: Wrong.";
  const result = await check(2);
  expect(result.failures.length).toBe(41);
  expect(ran("base ").filter((line) => line.includes("bun test")).length).toBe(80);
  expect(mostAtOnce).toBe(2);
});

test("another suite takes part like the built-in ones", async () => {
  const python: Suite = {
    name: "python tests",
    step: 2,
    jobs: () => [
      async () => ({
        findings: [
          { check: "tests", file: "evals/agent/test_one.py", details: [{ id: "x", text: "x" }] },
        ],
      }),
    ],
  };
  const result = await check(6, [...SUITES, python]);
  expect(result.parts.at(-2)).toMatchObject({ part: "python tests", programs: 1 });
  expect(result.failures).toEqual([
    { check: "tests", file: "evals/agent/test_one.py", details: ["x"] },
  ]);
});

// ---------------------------------------------------------------------------
// The two steps
// ---------------------------------------------------------------------------

function withLazyTest(): void {
  write({
    "src/far/lazy.ts": 'export const lazy = () => import("@minsky/domain/count");\n',
    [LAZY]: 'import { lazy } from "./lazy";\ntest("loads it late", () => lazy());\n',
  });
}

const firstOf = (): Extract<CheckEvent, { kind: "first" }> | undefined =>
  events.find((event) => event.kind === "first");

test("the first verdict comes before any test of step 2 starts, and the final one covers both", async () => {
  withLazyTest();
  // One program at a time, so the order of the programs is the order of the work.
  const result = await check(1);
  const first = firstOf();
  expect(first).toMatchObject({ first: { verdict: "pass", testFiles: 1, failed: [] }, left: 3 });
  const toldAt = startedWhen[events.indexOf(first as CheckEvent)] ?? 0;
  const before = commands.slice(0, toldAt);
  // By then: the one test that loads the changed file, lint, format and every type check.
  expect(before.filter((line) => line.includes("bun test"))).toEqual([
    expect.stringContaining(DISTANT),
  ]);
  expect(before.some((line) => line.includes(LAZY))).toBe(false);
  expect(before.filter((line) => line.includes("tsgo")).length).toBeGreaterThan(0);
  expect(commands.slice(toldAt).filter((line) => line.includes("tsgo"))).toEqual([]);
  // After it: the lazy test in the first zone, and both tests in the second.
  const after = commands.slice(toldAt).filter((line) => line.includes("bun test"));
  expect(after).toEqual([
    expect.stringMatching(new RegExp(`^pushed UTC: .*${LAZY}`)),
    expect.stringMatching(new RegExp(`^pushed ${SECOND_ZONE}: `)),
  ]);
  expect(result).toMatchObject({ verdict: "pass", first: { verdict: "pass" } });
  expect(result.firstOnly).toBeUndefined();
});

test("a test that only step 2 runs fails: the first verdict passed, the final one fails and says why it was late", async () => {
  withLazyTest();
  pushed.failing[LAZY] = [LOADS_LATE];
  const result = await check();
  expect(result.first).toMatchObject({ verdict: "pass", failed: [] });
  expect(result.verdict).toBe("fail");
  expect(result.failures).toEqual([
    {
      ...{ check: "tests", file: LAZY, details: [LOADS_LATE] },
      ...{ steps: 2, atLoad: false, step: 2, edge: "lazy" },
    },
  ]);
});

test("a failing test is told when it fails, with its step, zone, file and name", async () => {
  withLazyTest();
  pushed.failing[DISTANT] = ["total > adds up"];
  pushed.failing[LAZY] = [`UTC|${LOADS_LATE}`];
  await check(1);
  const told = events.flatMap((event) =>
    event.kind === "failure" ? [`${event.step} ${event.zone} ${event.file}: ${event.test}`] : []
  );
  expect(told).toEqual([
    `1 UTC ${DISTANT}: total > adds up`,
    `2 UTC ${LAZY}: ${LOADS_LATE}`,
    `2 ${SECOND_ZONE} ${DISTANT}: total > adds up`,
  ]);
  // The failure of step 1 was told before the first verdict, which has it.
  expect(events[0]).toMatchObject({ kind: "failure", step: 1 });
  expect(firstOf()?.first).toMatchObject({
    verdict: "fail",
    failed: [{ check: "tests", file: DISTANT, details: ["total > adds up"] }],
  });
});

test("the first verdict has the type checks, lint, format and the packages too", async () => {
  pushed.types[CHANGED] = "TS2322: Wrong.";
  pushed.unformatted = [CHANGED];
  await check(6, undefined, [LOCKFILE]);
  expect(
    firstOf()
      ?.first.failed.map(({ check: name }) => name)
      .toSorted()
  ).toEqual(["dependencies", "format", "types"]);
});

test("a first verdict can be a fail where the final one is a pass: it has not run a test again", async () => {
  pushed.failing[DISTANT] = ["total > adds up"];
  pushed.random = [DISTANT];
  const result = await check();
  expect(result.first?.verdict).toBe("fail");
  expect(result.verdict).toBe("pass");
});

test("a program of step 1 without a result: the first verdict is no result, never a pass", async () => {
  broken = "tsgo";
  await check();
  expect(firstOf()?.first).toMatchObject({ verdict: "no-result" });
  expect(firstOf()?.first.problem).toContain("out of memory");
});

test("first only: step 2 does not run, and there is no final verdict", async () => {
  withLazyTest();
  pushed.failing[LAZY] = [LOADS_LATE];
  const result = await check(6, undefined, undefined, { firstOnly: true });
  expect(result).toMatchObject({
    verdict: "no-result",
    firstOnly: true,
    first: { verdict: "pass", testFiles: 1 },
  });
  expect(firstOf()?.left).toBe(0);
  expect(ran("bun test")).toEqual([expect.stringContaining(DISTANT)]);
  expect(ran(LAZY)).toEqual([]);
  expect(ran(SECOND_ZONE)).toEqual([]);
  expect(result.parts.map(({ part }) => part)).toEqual([
    "selection",
    "first tests UTC",
    "lint",
    "format",
    "types",
  ]);
});

test("first only, with a failure in step 1: it is told as found, and nothing runs again", async () => {
  pushed.failing[DISTANT] = ["total > adds up"];
  const result = await check(6, undefined, undefined, { firstOnly: true });
  expect(result.first).toMatchObject({ verdict: "fail", failed: [{ file: DISTANT }] });
  expect(ran("bun test")).toHaveLength(1);
  expect(ran("base ")).toEqual([]);
});

test("when every test runs, the first verdict says why, and step 2 has every other test", async () => {
  withLazyTest();
  changed = ["package.json", CHANGED];
  const result = await check(1);
  const first = firstOf();
  expect(first?.everything).toHaveLength(1);
  expect(first).toMatchObject({ first: { testFiles: 1 }, left: 5 });
  expect(result.selection.tests.toSorted()).toEqual([DISTANT, LAZY, UNRELATED].toSorted());
  const inUtc = ran("bun test").filter((line) => line.startsWith("pushed UTC"));
  expect(inUtc).toHaveLength(2);
  expect(inUtc[0]).toContain(DISTANT);
  expect(inUtc[1]).toContain(UNRELATED);
  expect(inUtc[1]).toContain(LAZY);
});

test("step 1 with the tests of whole folders and the second zone, when that is asked for", async () => {
  const folders = "tests/architecture/everything.test.ts";
  write({ [folders]: 'readdirSync("src");\n' });
  await check(1, undefined, undefined, {
    firstOnly: true,
    firstStep: { folderTests: true, secondZone: true },
  });
  expect(ran("bun test")).toEqual([
    expect.stringMatching(new RegExp(`^pushed UTC: .*${DISTANT}.*${folders}`)),
    expect.stringMatching(new RegExp(`^pushed ${SECOND_ZONE}: .*${DISTANT}`)),
  ]);
});
