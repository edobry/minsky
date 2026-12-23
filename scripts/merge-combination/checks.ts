/**
 * The programs that check a tree, and what their output says.
 *
 * A program that ends without a readable result has found nothing out. That is a `problem`, never
 * an empty list of findings.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { stripAnsi } from "../lib/strip-csi-ansi";
import { toBunTestPath } from "../run-related-tests";
import {
  bunReportArgs,
  evaluateReportedRun,
  parseBunRunReport,
  readXmlAttribute,
} from "../run-tests-gated";
import { FULL_SUITE_PER_TEST_TIMEOUT_MS } from "../spawn-with-watchdog";
import type { Detail, Exec, Finding, Outcome } from "./install";

const LAST_LINES = 8;

function noResult(name: string, exitCode: number, output: string): Outcome {
  const lines = stripAnsi(output).split("\n");
  const last = lines.filter((line) => line.trim() !== "").slice(-LAST_LINES);
  return { findings: [], problem: `${name} ended with exit code ${exitCode}: ${last.join("\n")}` };
}

function byFile(check: Finding["check"], found: Iterable<[string, Detail]>): Finding[] {
  const files = new Map<string, Detail[]>();
  for (const [file, detail] of found) files.set(file, [...(files.get(file) ?? []), detail]);
  return [...files].map(([file, details]) => ({ check, file, details }));
}

// ---------------------------------------------------------------------------
// Type check, lint, format
// ---------------------------------------------------------------------------

/**
 * `tsgo` is what CI runs. `bun` is Bun's own checker with saved results, which is faster and has
 * not been compared with `tsgo` on every error: see docs/push-check.md.
 */
export type TypeChecker = "tsgo" | "bun";

/**
 * `tsconfig` relative to the root; without one the root's own project.
 *
 * Takes none of the machine's places for type checks (`src/utils/machine-slots`), on purpose. All
 * merges of all chats wait for this check, so it must not stand behind commits. And it needs no
 * limit from there: one merge is checked at a time, and `MOST_PROCESSES` in `./run` bounds what
 * that one starts.
 */
export async function checkTypes(
  run: Exec,
  root: string,
  tsconfig?: string,
  checker: TypeChecker = "tsgo"
): Promise<Outcome> {
  const project = tsconfig ? ["-p", tsconfig] : [];
  const command =
    checker === "tsgo"
      ? ["node_modules/.bin/tsgo", "--noEmit", "--pretty", "false", ...project]
      : ["bun", "check", "--incremental", "--no-pretty", "--all", "--no-script", ...project];
  const { exitCode, stdout, stderr } = await run(command, root);
  if (exitCode === 0) return { findings: [] };
  const errors = stdout.matchAll(/^(\S.*?)\((\d+),\d+\): error (TS\d+: .*)$/gm);
  const findings = byFile(
    "types",
    [...errors].map(([, file = "", line, id = ""]) => [file, { id, text: `line ${line}: ${id}` }])
  );
  const name = `the type check of ${tsconfig ?? "the root project"}`;
  return findings.length > 0 ? { findings } : noResult(name, exitCode, stdout + stderr);
}

interface LintedFile {
  filePath: string;
  messages: { ruleId: string | null; line?: number; message: string }[];
}

/** For the whole repository. Eight took 14 s where four took 23 s, on a Mac with 16 cores. */
const LINT_PROCESSES = Math.max(2, Math.min(8, Math.floor(availableParallelism() / 2)));

/**
 * @param files Undefined: the whole repository.
 * @param processes How many the linter may start for the whole repository.
 */
export async function lint(
  run: Exec,
  root: string,
  files?: string[],
  processes = LINT_PROCESSES
): Promise<Outcome> {
  if (files?.length === 0) return { findings: [] };
  const { exitCode, stdout, stderr } = await run(
    [
      ...["node_modules/.bin/eslint", "--format", "json", "--no-warn-ignored"],
      // `checkFormat` does the same with a third of the work.
      ...["--rule", "prettier/prettier: off"],
      ...(files ?? [".", "--concurrency", String(processes)]),
    ],
    root
  );
  let results: LintedFile[];
  try {
    results = JSON.parse(stdout);
  } catch {
    // intentional-swallow: without a report the output itself says what went wrong.
    return noResult("lint", exitCode, stdout + stderr);
  }
  const found = results.flatMap(({ filePath, messages }) =>
    messages.map(({ ruleId, line, message }): [string, Detail] => {
      const id = `${message} (${ruleId ?? "no rule"})`;
      return [filePath.replace(`${root}/`, ""), { id, text: `line ${line ?? "?"}: ${id}` }];
    })
  );
  if (found.length === 0 && exitCode !== 0) return noResult("lint", exitCode, stderr);
  // Warnings count too: the lint job in CI allows none.
  return { findings: byFile("lint", found) };
}

export async function checkFormat(run: Exec, root: string, files?: string[]): Promise<Outcome> {
  if (files?.length === 0) return { findings: [] };
  const all = "**/*.{ts,tsx,js,json,md}";
  const { exitCode, stdout, stderr } = await run(
    ["node_modules/.bin/prettier", "--list-different", "--no-error-on-unmatched-pattern"].concat(
      files ?? [all]
    ),
    root
  );
  if (exitCode > 1) return noResult("the format check", exitCode, stderr);
  const detail = { id: "format", text: "not formatted, repair it with prettier --write" };
  const named = stdout.split("\n").filter((line) => line.trim() !== "");
  return {
    findings: byFile(
      "format",
      named.map((file) => [file, detail])
    ),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/** How a group of test files is run, as its own script or CI job runs it. */
interface TestSuite {
  owns(file: string): boolean;
  /** Relative to the root. */
  cwd: string;
  args: string[];
}

const WEB = "src/cockpit/web/";
const MAIN_SUITE: TestSuite = {
  owns: () => true,
  cwd: ".",
  args: ["--preload", "./tests/setup.ts"],
};

function suiteOf(file: string): TestSuite {
  const [service] = /^services\/[^/]+\//.exec(file) ?? [];
  if (service !== undefined) {
    return {
      owns: (other) => other.startsWith(service),
      cwd: service,
      args: ["--preload", "../../tests/setup.ts"],
    };
  }
  if (file.startsWith(WEB)) {
    const preloads = ["--preload", "./tests/dom-setup.ts", "--preload", "./tests/setup.ts"];
    return {
      owns: (other) => other.startsWith(WEB),
      cwd: ".",
      args: [...preloads, `--path-ignore-patterns=${WEB}dist/**`],
    };
  }
  return MAIN_SUITE;
}

/** Splits the files by the suite they belong to, and big suites into parts of similar duration. */
export function planTestRuns(
  files: readonly string[],
  weights: Record<string, number>,
  mostParts: number
): string[][] {
  const runs: string[][] = [];
  const left = new Set(files);
  // Last, because it would take every file.
  const [others, main] = [files.filter((f) => suiteOf(f) !== MAIN_SUITE), files];
  for (const file of [...others, ...main]) {
    if (!left.has(file)) continue;
    const suite = suiteOf(file);
    const own = [...left].filter((other) => suite.owns(other));
    for (const other of own) left.delete(other);
    runs.push(...split(own, weights, Math.min(mostParts, Math.ceil(own.length / 12))));
  }
  return runs;
}

/** What a file without a known duration counts for. Known are only the slow ones. */
const USUAL_MS = 150;

function split(files: string[], weights: Record<string, number>, parts: number): string[][] {
  const weigh = (file: string): number => weights[file] ?? USUAL_MS;
  const all = Array.from({ length: parts }, () => ({ files: [] as string[], ms: 0 }));
  for (const file of files.toSorted((a, b) => weigh(b) - weigh(a))) {
    const lightest = all.reduce((least, part) => (part.ms < least.ms ? part : least));
    lightest.files.push(file);
    lightest.ms += weigh(file);
  }
  return all.map((part) => part.files);
}

function readAttribute(attributes: string, name: string): string {
  return readXmlAttribute(attributes, name) ?? "";
}

/** Bun's name for a file that it could not load. The error says more. */
const NOT_LOADED = "(unhandled error)";

/** The failing tests in bun's JUnit report on a run in `root`, by the file they are in. */
export function readFailingTests(xml: string, root: string): [file: string, name: string][] {
  const failing = xml.matchAll(/<testcase\b([^>]*[^/])>\s*<failure\b([^>]*)>/g);
  return [...failing].map(([, test = "", failure = ""]) => {
    const name = readAttribute(test, "name");
    const named = [readAttribute(test, "classname"), name].filter(Boolean).join(" > ");
    // Without the folder, which is another one for the base.
    const error = readAttribute(failure, "message").replaceAll(`${root}/`, "");
    return [readAttribute(test, "file"), name === NOT_LOADED ? `${name} ${error}` : named];
  });
}

/**
 * The fault of a test file whose process ended before it could say how it went. It may be the test
 * and it may be this machine.
 */
export const NO_END = "no end";

export interface TestOutcome {
  /** Files with a failing test, and files that say nothing about how they went. */
  failed: Finding[];
}

/** Runs test files of one suite in one process. */
export async function runTests(
  run: Exec,
  root: string,
  files: readonly string[]
): Promise<TestOutcome> {
  const [first] = files;
  if (first === undefined) return { failed: [] };
  const suite = suiteOf(first);
  const own = files.map((file) => (suite.cwd === "." ? file : file.slice(suite.cwd.length)));
  const nameInRepository = (file: string): string => files[own.indexOf(file)] ?? file;

  const reportPath = join(tmpdir(), `merge-check-${randomUUID()}.xml`);
  const command = [
    ...["bun", "test", ...suite.args, `--timeout=${FULL_SUITE_PER_TEST_TIMEOUT_MS}`],
    ...bunReportArgs(reportPath),
    ...own.map(toBunTestPath),
  ];
  const { exitCode, stdout, stderr } = await run(command, join(root, suite.cwd));
  const xml = existsSync(reportPath) ? (readFileSync(reportPath, "utf8") as string) : "";
  rmSync(reportPath, { force: true });

  const report = parseBunRunReport(xml);
  const output = `${stdout}\n${stderr}`;
  const verdict = evaluateReportedRun({ output, exitCode, report, files: own });
  if (verdict.ok) return { failed: [] };

  const failing = readFailingTests(xml, root).map(([file, name]): [string, Detail] => [
    nameInRepository(file),
    { id: name, text: name },
  ]);
  const silent = own.filter((file) => !report?.files.includes(file)).map(nameInRepository);
  // Something failed that no file owns up to. Then every file of this run may have done it.
  const suspects = failing.length === 0 && silent.length === 0 ? files : silent;
  const reason = `does not run to its end: ${lastError(output) ?? verdict.reason}`;
  const unnamed = suspects.map((file): [string, Detail] => [file, { id: NO_END, text: reason }]);
  return { failed: byFile("tests", [...failing, ...unnamed]) };
}

function lastError(output: string): string | undefined {
  return stripAnsi(output)
    .split("\n")
    .findLast((line) => /^\s*error: /.test(line))
    ?.trim();
}
