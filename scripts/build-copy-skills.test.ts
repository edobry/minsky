/**
 * `generateCopySources`: the compile a build runs before it copies hooks and skills out of the
 * generated folders. The process and the report file are passed in, so nothing is started.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readTextFileSync } from "@minsky/shared/fs";
import {
  COMPILE_REPORT_FILE_ENV,
  type ProcessOptions,
  type ProcessResult,
  type ReportFiles,
  type RunProcess,
} from "../packages/domain/src/compile/run-checkout-compile";
import {
  COPY_SOURCE_TARGETS,
  GENERATE_LIMIT_MS,
  HOOK_SOURCE_DIR,
  SKILL_SOURCE_DIR,
  generateCopySources,
} from "./build-copy-skills";

const ROOT = "/fixture/checkout";
const BUN = "/fixture/bin/bun";
const ENDED_WELL: ProcessResult = { status: 0, signal: null, stdout: "", stderr: "" };
const NOTHING_LEFT_OUT = JSON.stringify({ skippedSources: [] });

interface Call {
  command: string;
  args: string[];
  options: ProcessOptions;
}

/** A compile that ends as `results` say, one per call, and writes the report of the same call. */
function fakeCompile(results: ProcessResult[], reportTexts: (string | null)[]) {
  const calls: Call[] = [];
  const written = new Map<string, string>();
  const released: string[] = [];
  let reserved = 0;
  const run: RunProcess = (command, args, options) => {
    const index = calls.length;
    calls.push({ command, args, options });
    const text = reportTexts[index];
    const path = options.env?.[COMPILE_REPORT_FILE_ENV];
    if (path && typeof text === "string") written.set(path, text);
    return results[index] ?? ENDED_WELL;
  };
  const reports: ReportFiles = {
    reserve: () => `/fixture/reports/${reserved++}/report.json`,
    read: (path) => written.get(path) ?? null,
    release: (path) => void released.push(path),
  };
  return { calls, released, deps: { run, reports, bunPath: BUN } };
}

describe("generateCopySources", () => {
  test("compiles the hooks and the skills, each with the checkout's own command line", () => {
    const compile = fakeCompile([], [NOTHING_LEFT_OUT, NOTHING_LEFT_OUT]);

    generateCopySources(ROOT, compile.deps);

    expect(compile.calls.map((call) => [call.command, ...call.args].join(" "))).toEqual([
      `${BUN} run src/cli.ts compile --target claude-hooks`,
      `${BUN} run src/cli.ts compile --target claude-skills`,
    ]);
    for (const call of compile.calls) {
      expect(call.options.cwd).toBe(ROOT);
      expect(call.options.timeout).toBe(GENERATE_LIMIT_MS);
    }
  });

  test("gives each compile a report file of its own and removes it afterwards", () => {
    const compile = fakeCompile([], [NOTHING_LEFT_OUT, NOTHING_LEFT_OUT]);

    generateCopySources(ROOT, compile.deps);

    const paths = compile.calls.map((call) => call.options.env?.[COMPILE_REPORT_FILE_ENV]);
    expect(paths).toEqual(["/fixture/reports/0/report.json", "/fixture/reports/1/report.json"]);
    expect(compile.released).toEqual(paths as string[]);
  });

  test("the targets write the two folders the builds copy from", () => {
    expect(COPY_SOURCE_TARGETS.map(({ output }) => output)).toEqual([
      HOOK_SOURCE_DIR,
      SKILL_SOURCE_DIR,
    ]);
  });

  test("a compile that fails stops the build with its exit code and its last output", () => {
    const failed: ProcessResult = {
      status: 1,
      signal: null,
      stdout: "",
      stderr: "error: made-up failure in the hook target",
    };
    const compile = fakeCompile([failed], [null]);

    expect(() => generateCopySources(ROOT, compile.deps)).toThrow(
      /compile target claude-hooks\) failed \(exit code 1\):\nerror: made-up failure in the hook target/
    );
    expect(compile.calls).toHaveLength(1);
    expect(compile.released).toHaveLength(1);
  });

  test("a compile that could not be started, or was stopped, stops the build", () => {
    const stopped: ProcessResult = {
      status: null,
      signal: "SIGTERM",
      error: new Error("spawnSync bun ETIMEDOUT"),
      stdout: "",
      stderr: "",
    };
    const compile = fakeCompile([stopped], [null]);

    expect(() => generateCopySources(ROOT, compile.deps)).toThrow(
      /failed \(spawnSync bun ETIMEDOUT\)/
    );
  });

  test("exit code 0 with a source left out stops the build and names the source", () => {
    const leftOut = JSON.stringify({
      skippedSources: [
        { kind: "skill", name: "made-up-skill", reason: "Unexpected token in skill.ts" },
        { kind: "skill", name: "other-made-up-skill", reason: "no default export" },
      ],
    });
    const compile = fakeCompile([], [NOTHING_LEFT_OUT, leftOut]);

    expect(() => generateCopySources(ROOT, compile.deps)).toThrow(
      "Generating .claude/skills from .minsky/skills (compile target claude-skills) left out " +
        "2 source(s) that cannot be read: skill made-up-skill: Unexpected token in skill.ts; " +
        "skill other-made-up-skill: no default export."
    );
    expect(compile.released).toHaveLength(2);
  });

  test("a hook source left out stops the build before the skills are compiled", () => {
    const leftOut = JSON.stringify({
      skippedSources: [{ kind: "hook", name: "made-up-hook.ts", reason: "EACCES" }],
    });
    const compile = fakeCompile([], [leftOut]);

    expect(() => generateCopySources(ROOT, compile.deps)).toThrow(
      /claude-hooks\) left out 1 source\(s\) that cannot be read: hook made-up-hook\.ts: EACCES/
    );
    expect(compile.calls).toHaveLength(1);
  });

  test("exit code 0 without a report stops the build: nothing says every source was read", () => {
    const compile = fakeCompile([], [null]);

    expect(() => generateCopySources(ROOT, compile.deps)).toThrow(
      /wrote no report, so whether a source was left out is unknown/
    );
  });

  test("a report file that is not a report counts as none", () => {
    const compile = fakeCompile([], ["not json"]);

    expect(() => generateCopySources(ROOT, compile.deps)).toThrow(/wrote no report/);
  });

  test("no place for the report stops the build before any compile", () => {
    const compile = fakeCompile([], []);
    const reports: ReportFiles = { ...compile.deps.reports, reserve: () => null };

    expect(() => generateCopySources(ROOT, { ...compile.deps, reports })).toThrow(
      /no place for the compile's report/
    );
    expect(compile.calls).toHaveLength(0);
  });
});

describe("bun run build", () => {
  test("generates before it copies the hooks and the skills", () => {
    const build = readTextFileSync(join(import.meta.dir, "build.ts"));
    const generates = build.indexOf(`${generateCopySources.name}(ROOT)`);
    expect(generates).toBeGreaterThan(-1);
    expect(generates).toBeLessThan(build.indexOf("copyHooks(ROOT"));
    expect(generates).toBeLessThan(build.indexOf("copySkills(ROOT"));
  });
});
