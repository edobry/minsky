#!/usr/bin/env bun
// Tests for measuring the always-loaded text from rule sources, and for what the growth gate
// answers from a measurement.
//
// The repositories are made up and live in temporary folders. The compiler is the real one of
// this checkout, started as a subprocess the way the gate starts it, so these tests take a few
// seconds each.

import { describe, test, expect, afterAll } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- the measurement runs real `git` and the real compiler as subprocesses; both need a real repository on disk
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
// eslint-disable-next-line custom/no-real-fs-in-tests -- same reason: a real OS temporary folder for the real subprocesses
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALWAYS_LOADED_FILE,
  measureGrowth,
  parsePerRuleViolations,
  realMeasureDeps,
} from "./always-loaded-size";
import type { GrowthMeasurement, MeasureDeps } from "./always-loaded-size";
import {
  GROWTH_THRESHOLD_BYTES,
  OVERRIDE_ENV_VAR,
  judgeMeasuredGrowth,
} from "./require-growth-justification-before-merge";
import type { PrFile } from "./pr-context";

/** The checkout these tests run in: its `src/cli.ts` is the compiler. */
const COMPILER_DIR = join(import.meta.dir, "..", "..");
const SUBPROCESS_TEST_LIMIT_MS = 60_000;
const RULE_PATH = ".minsky/rules/sample-rule.mdc";
const JUSTIFIED_BODY = "## Summary\n\nx\n\nSize-budget justification: made-up reason.";
const PLAIN_BODY = "## Summary\n\nNo marker here.";
const COULD_NOT_MEASURE = "could not measure";
const TEMP_PARENT_PREFIX = "growth-gate-temp-";
const MADE_UP_ROOT = "/made/up";
const SECOND_RULE_PATH = ".minsky/rules/second-rule.mdc";

const madeFolders: string[] = [];
afterAll(() => {
  for (const folder of madeFolders) {
    // eslint-disable-next-line custom/no-real-fs-in-tests -- removes the temporary folders made below
    rmSync(folder, { recursive: true, force: true });
  }
});

function tempFolder(prefix: string): string {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  madeFolders.push(folder);
  return folder;
}

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Test Author",
      "-c",
      "user.email=author@example.test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, stdout: "pipe", stderr: "pipe", timeout: 20_000 }
  );
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

function ruleSource(body: string): string {
  return `---\nname: Sample Rule\ndescription: A made-up rule.\nalwaysApply: true\n---\n\n# Sample\n\n${body}\n`;
}

/** Write the files, commit them, and return the commit. */
function commitFiles(repo: string, files: Record<string, string>, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    const full = join(repo, path);
    // eslint-disable-next-line custom/no-real-fs-in-tests -- fixture files of the made-up repository
    mkdirSync(join(full, ".."), { recursive: true });
    // eslint-disable-next-line custom/no-real-fs-in-tests -- fixture files of the made-up repository
    writeFileSync(full, text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

function makeRepo(): string {
  const repo = tempFolder("growth-gate-repo-");
  git(repo, "init", "--quiet", "-b", "main");
  return repo;
}

function measure(repo: string, headSha: string, baseSha: string, deps?: MeasureDeps) {
  return measureGrowth({ repoDir: repo, compilerDir: COMPILER_DIR, headSha, baseSha }, deps);
}

const ruleFiles: PrFile[] = [{ filename: RULE_PATH, status: "modified", previous_filename: null }];

/** 1,000 em dashes: 1,000 characters, 3,000 bytes. Over the threshold only when bytes are counted. */
const GROWN_BODY = `Base text.\n${"—".repeat(1000)}`;
const GROWN_BYTES = 3001;

describe("measureGrowth: generated file absent on both sides", () => {
  test(
    "a rule grown past the threshold is denied without a justification and allowed with one",
    () => {
      const repo = makeRepo();
      const base = commitFiles(repo, { [RULE_PATH]: ruleSource("Base text.") }, "base");
      const head = commitFiles(repo, { [RULE_PATH]: ruleSource(GROWN_BODY) }, "grow");
      const tempParent = tempFolder(TEMP_PARENT_PREFIX);

      const measurement = measure(repo, head, base, { ...realMeasureDeps, tempParent });

      expect(measurement.ok).toBe(true);
      if (!measurement.ok) return;
      expect(measurement.head.bytes - measurement.base.bytes).toBe(GROWN_BYTES);
      expect(GROWN_BYTES).toBeGreaterThan(GROWTH_THRESHOLD_BYTES);

      const denied = judgeMeasuredGrowth(ruleFiles, PLAIN_BODY, measurement);
      expect(denied.blocked).toBe(true);
      expect(denied.reason).toContain(`grows ${ALWAYS_LOADED_FILE} by ${GROWN_BYTES} bytes`);

      const allowed = judgeMeasuredGrowth(ruleFiles, JUSTIFIED_BODY, measurement);
      expect(allowed.blocked).toBe(false);

      // Nothing is left behind: not in the repository, not in the temporary folder.
      expect(git(repo, "status", "--porcelain")).toBe("");
      // eslint-disable-next-line custom/no-real-fs-in-tests -- reads the real temporary folder the measurement used
      expect(readdirSync(tempParent)).toEqual([]);
    },
    SUBPROCESS_TEST_LIMIT_MS
  );

  test(
    "growth under the threshold is allowed",
    () => {
      const repo = makeRepo();
      const base = commitFiles(repo, { [RULE_PATH]: ruleSource("Base text.") }, "base");
      const head = commitFiles(repo, { [RULE_PATH]: ruleSource("Base text. More.") }, "grow");

      const measurement = measure(repo, head, base);

      expect(measurement.ok).toBe(true);
      if (!measurement.ok) return;
      expect(measurement.head.bytes - measurement.base.bytes).toBe(" More.".length);
      expect(judgeMeasuredGrowth(ruleFiles, PLAIN_BODY, measurement).blocked).toBe(false);
    },
    SUBPROCESS_TEST_LIMIT_MS
  );
});

describe("measureGrowth: generated file committed on both sides", () => {
  test(
    "gives the sizes of the compiled sources, whatever the committed file holds",
    () => {
      const absent = makeRepo();
      const absentBase = commitFiles(absent, { [RULE_PATH]: ruleSource("Base text.") }, "base");
      const absentHead = commitFiles(absent, { [RULE_PATH]: ruleSource(GROWN_BODY) }, "grow");

      const committed = makeRepo();
      const committedBase = commitFiles(
        committed,
        { [RULE_PATH]: ruleSource("Base text."), [ALWAYS_LOADED_FILE]: "an old copy\n" },
        "base"
      );
      const committedHead = commitFiles(
        committed,
        { [RULE_PATH]: ruleSource(GROWN_BODY), [ALWAYS_LOADED_FILE]: "another old copy\n" },
        "grow"
      );

      const fromAbsent = measure(absent, absentHead, absentBase);
      const fromCommitted = measure(committed, committedHead, committedBase);

      expect(fromAbsent.ok).toBe(true);
      expect(fromCommitted.ok).toBe(true);
      if (!fromAbsent.ok || !fromCommitted.ok) return;
      expect(fromCommitted.head.bytes).toBe(fromAbsent.head.bytes);
      expect(fromCommitted.base.bytes).toBe(fromAbsent.base.bytes);
      expect(git(committed, "status", "--porcelain")).toBe("");
    },
    SUBPROCESS_TEST_LIMIT_MS
  );
});

describe("measureGrowth: where it is called from, and what it exports", () => {
  test(
    "from a subfolder of the repository it measures as from the root",
    () => {
      const repo = makeRepo();
      const base = commitFiles(
        repo,
        { [RULE_PATH]: ruleSource("Base text."), "docs/guide/note.md": "a note\n" },
        "base"
      );
      const head = commitFiles(repo, { [RULE_PATH]: ruleSource(GROWN_BODY) }, "grow");

      const fromRoot = measure(repo, head, base);
      const fromSubfolder = measure(join(repo, "docs", "guide"), head, base);

      expect(fromRoot.ok).toBe(true);
      expect(fromSubfolder.ok).toBe(true);
      if (!fromRoot.ok || !fromSubfolder.ok) return;
      expect(fromSubfolder.head.bytes).toBe(fromRoot.head.bytes);
      expect(fromSubfolder.base.bytes).toBe(fromRoot.base.bytes);
      expect(fromSubfolder.head.bytes - fromSubfolder.base.bytes).toBe(GROWN_BYTES);
    },
    SUBPROCESS_TEST_LIMIT_MS
  );

  test(
    "the commit's rule selection in the project config decides which rules are counted",
    () => {
      const repo = makeRepo();
      const rules = {
        [RULE_PATH]: ruleSource("Base text."),
        [SECOND_RULE_PATH]: ruleSource(GROWN_BODY),
      };
      const both = commitFiles(repo, rules, "two rules");
      const oneDisabled = commitFiles(
        repo,
        { ".minsky/config.yaml": "rules:\n  disabled:\n    - second-rule\n" },
        "disable one"
      );
      const single = makeRepo();
      const onlyFirst = commitFiles(single, { [RULE_PATH]: ruleSource("Base text.") }, "one rule");

      const selection = measure(repo, oneDisabled, both);
      const reference = measure(single, onlyFirst, onlyFirst);

      expect(selection.ok).toBe(true);
      expect(reference.ok).toBe(true);
      if (!selection.ok || !reference.ok) return;
      expect(selection.head.bytes).toBe(reference.head.bytes);
      expect(selection.base.bytes).toBeGreaterThan(selection.head.bytes + GROWTH_THRESHOLD_BYTES);
    },
    SUBPROCESS_TEST_LIMIT_MS
  );
});

describe("a measurement that fails is a denial that says so", () => {
  function expectCouldNotMeasure(measurement: GrowthMeasurement, why: string): void {
    expect(measurement.ok).toBe(false);
    if (measurement.ok) return;
    expect(measurement.reason).toContain(why);
    const verdict = judgeMeasuredGrowth(ruleFiles, PLAIN_BODY, measurement);
    expect(verdict.blocked).toBe(true);
    expect(verdict.reason).toContain(COULD_NOT_MEASURE);
    expect(verdict.reason).toContain(`Reason: ${measurement.reason}`);
    expect(verdict.reason).toContain(`${OVERRIDE_ENV_VAR}=1`);
    expect(verdict.reason).toContain(RULE_PATH);
  }

  test(
    "a rule source that cannot be read on the branch",
    () => {
      const repo = makeRepo();
      const base = commitFiles(repo, { [RULE_PATH]: ruleSource("Base text.") }, "base");
      const broken = "---\nname: [never closed\nalwaysApply: true\n---\n\n# Sample\n\nBase text.\n";
      const head = commitFiles(repo, { [RULE_PATH]: broken }, "break");

      const measurement = measure(repo, head, base);

      expectCouldNotMeasure(measurement, 'rule source "sample-rule" (');
      // The refusal says what is wrong with the source, not only which one it is.
      expectCouldNotMeasure(measurement, "Failed to parse markdown frontmatter");
      expectCouldNotMeasure(measurement, "cannot be read at head");
    },
    SUBPROCESS_TEST_LIMIT_MS
  );

  test(
    "the compile fails",
    () => {
      const repo = makeRepo();
      const base = commitFiles(repo, { [RULE_PATH]: ruleSource("Base text.") }, "base");
      const head = commitFiles(repo, { [RULE_PATH]: ruleSource("Base text. More.") }, "grow");
      const noCompiler = tempFolder("growth-gate-no-compiler-");

      const measurement = measureGrowth({
        repoDir: repo,
        compilerDir: noCompiler,
        headSha: head,
        baseSha: base,
      });

      expectCouldNotMeasure(measurement, "the compile of head");
    },
    SUBPROCESS_TEST_LIMIT_MS
  );

  test("the time limit runs out", () => {
    let nowMs = 0;
    const calls: string[][] = [];
    const neverReached: MeasureDeps["git"] = (cmd) => {
      calls.push(cmd);
      return { exitCode: 0, stdout: MADE_UP_ROOT, stderr: "" };
    };
    const deps: MeasureDeps = {
      git: neverReached,
      run: neverReached,
      nowMs: () => (nowMs += 8_000),
      tempParent: tempFolder(TEMP_PARENT_PREFIX),
    };

    const measurement = measureGrowth(
      {
        repoDir: MADE_UP_ROOT,
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
      },
      deps
    );

    expectCouldNotMeasure(measurement, "the time limit of 20000 ms ran out");
    expect(calls.length).toBeLessThan(3);
  });

  test("a step that runs into its own time limit", () => {
    const deps: MeasureDeps = {
      git: (cmd) =>
        cmd.includes("ls-tree")
          ? { exitCode: 1, stdout: "", stderr: "", timedOut: true }
          : { exitCode: 0, stdout: MADE_UP_ROOT, stderr: "" },
      run: () => ({ exitCode: 0, stdout: "", stderr: "" }),
      nowMs: () => 0,
      tempParent: tempFolder(TEMP_PARENT_PREFIX),
    };

    const measurement = measureGrowth(
      {
        repoDir: MADE_UP_ROOT,
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
      },
      deps
    );

    expectCouldNotMeasure(measurement, "ran into its time limit");
  });

  test("a commit that is not in the repository and cannot be fetched", () => {
    const repo = makeRepo();
    const base = commitFiles(repo, { [RULE_PATH]: ruleSource("Base text.") }, "base");

    expectCouldNotMeasure(measure(repo, "c".repeat(40), base), "could not be fetched from origin");
  });

  test("with a justification the merge is allowed although nothing was measured", () => {
    const failed: GrowthMeasurement = { ok: false, reason: "made-up failure", elapsedMs: 1 };

    expect(judgeMeasuredGrowth(ruleFiles, JUSTIFIED_BODY, failed).blocked).toBe(false);
  });
});

describe("the per-rule ceiling, from the head commit's compile", () => {
  const measured = (violations: { id: string; size: number }[]): GrowthMeasurement => ({
    ok: true,
    head: { bytes: 1000, perRuleViolations: violations },
    base: { bytes: 1000, perRuleViolations: [] },
    elapsedMs: 1,
  });

  test("denies a pull request that touched the rule over the ceiling", () => {
    const verdict = judgeMeasuredGrowth(
      ruleFiles,
      PLAIN_BODY,
      measured([{ id: "sample-rule", size: 15_500 }])
    );

    expect(verdict.blocked).toBe(true);
    expect(verdict.reason).toContain("sample-rule (15500 chars)");
  });

  test("does not bill a pull request for a rule it did not touch", () => {
    const verdict = judgeMeasuredGrowth(
      ruleFiles,
      PLAIN_BODY,
      measured([{ id: "another-rule", size: 15_500 }])
    );

    expect(verdict.blocked).toBe(false);
  });

  test("reads the violations out of the compile's printed result", () => {
    const stdout =
      '[compile] Target "claude.md" output size: 10 chars\n' +
      '{\n  "target": "claude.md",\n  "perRuleViolations": [{ "id": "sample-rule", "size": 15500 }]\n}\n';

    expect(parsePerRuleViolations(stdout)).toEqual([{ id: "sample-rule", size: 15_500 }]);
    expect(parsePerRuleViolations("no result here")).toBeNull();
    expect(parsePerRuleViolations('{ "target": "claude.md" }')).toBeNull();
  });
});
