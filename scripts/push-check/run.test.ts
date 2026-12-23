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
import type { Exec } from "../merge-combination/install";
import type { Programs } from "./environment";
import { checkPush, SUITES, TIME_ZONES, type PushCheckResult, type Suite } from "./run";

const CHANGED = "packages/domain/src/count.ts";
const DISTANT = "src/far/total.test.ts";
const UNRELATED = "src/unrelated.test.ts";
const SECOND_ZONE = TIME_ZONES[1] ?? "";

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

const nothing = (): Planted => ({ failing: {}, random: [], types: {}, lint: {}, unformatted: [] });

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "push-check-test-")));
  root = join(folder, "tree");
  [pushed, base, changed, commands, broken] = [nothing(), nothing(), [CHANGED], [], undefined];
  [atOnce, mostAtOnce] = [0, 0];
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
  const summary = ` ${failures} fail\nRan ${tests} tests across ${names.length} files\n`;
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

const programs: Programs = {
  exec: execIn("default"),
  with: ({ TZ = "default" }) => execIn(TZ),
  stopAll: () => {},
  running: () => atOnce,
  mostAtOnce: () => mostAtOnce,
};

function check(processes = 6, suites?: readonly Suite[]): Promise<PushCheckResult> {
  return checkPush({
    root,
    mergeBase: "base0000000",
    tree: { changed, removed: [], files: filesIn(root), contentOf: () => undefined },
    programs,
    processes,
    baseFolder: join(folder, "base"),
    suites,
  });
}

const ran = (what: string): string[] => commands.filter((line) => line.includes(what));

test("nothing fails: passes, with the time of every part, and does not look at the base", async () => {
  const result = await check();
  expect(result).toMatchObject({ verdict: "pass", failures: [], notes: [] });
  expect(result.parts.map(({ part }) => part)).toEqual([
    "selection",
    "tests UTC",
    `tests ${SECOND_ZONE}`,
    "lint",
    "format",
    "types",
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
    failures: [{ check: "tests", file: DISTANT, details: ["total > adds up"], steps: 2 }],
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
  await check(2);
  expect(mostAtOnce).toBe(2);
  expect(ran("bun test").length).toBeGreaterThan(1);
});

test("another suite takes part like the built-in ones", async () => {
  const python: Suite = {
    name: "python tests",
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
