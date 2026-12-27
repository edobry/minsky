/**
 * What a build does with hooks and skills: generate the two folders, then copy out of them only
 * what that compile wrote.
 *
 * First `generateCopySources` alone, with the process and the report file passed in, so nothing
 * is started. Then `generateAndCopy` as both builds call it, in a made-up checkout with the real
 * compile.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the second half is about what a real compile process leaves on disk (which files it writes again, which it leaves) and what the copy then takes; each test has its own mkdtemp folder. */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BASELINE_INSTALL_FILES } from "../packages/domain/src/setup/hook-provisioning";
import { shippedSkillNames } from "../packages/domain/src/skills/shipped-skills";
import { fixtureCompiler } from "../src/utils/test-utils/compile-process";
import { generateAndCopy } from "./build-copy-hooks";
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
  return { calls, released, deps: { run, reports, bunPath: BUN, now: () => 0 } };
}

describe("generateCopySources", () => {
  test("compiles the hooks and the skills, each with the checkout's own command line", () => {
    const compile = fakeCompile([], [NOTHING_LEFT_OUT, NOTHING_LEFT_OUT]);

    const since = generateCopySources(ROOT, { ...compile.deps, now: () => 1234.5 });

    // The time from before the first compile, for the copies to compare with.
    expect(since).toBe(1234.5);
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

const REPO = join(import.meta.dir, "..");
const TEST_LIMIT_MS = 90_000;
const HOOK_FILES = [...BASELINE_INSTALL_FILES];
const SKILL_NAMES = shippedSkillNames();
const FIRST_HOOK = HOOK_FILES[0] as string;
const FIRST_SKILL = SKILL_NAMES[0] as string;
const REFERENCE = `${FIRST_SKILL}/references/made-up-reference.md`;

describe("generateAndCopy, in a made-up checkout with the real compile", () => {
  const run = fixtureCompiler();
  let root: string;
  let out: { hooks: string; skills: string };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mt6322-build-"));
    out = { hooks: join(root, "out/hooks"), skills: join(root, "out/skills") };
    // The folder's command line is this repository's, so the compile under test is this code.
    write("src/cli.ts", `import ${JSON.stringify(join(REPO, "src", "cli.ts"))};\n`);
    write(".minsky/config.yaml", "compile:\n  targets:\n    - claude-hooks\n    - claude-skills\n");
    // Made-up sources under the names the builds copy.
    for (const file of HOOK_FILES) write(`.minsky/hooks/${file}`, hookSource("V1"));
    for (const name of SKILL_NAMES) write(`.minsky/skills/${name}/SKILL.md`, skillSource(name));
    write(`.minsky/skills/${REFERENCE}`, "REFERENCE-V1\n");
  });

  afterEach(() => {
    // A folder a test made unreadable has to be readable again to be removed.
    if (existsSync(join(root, ".minsky/skills"))) chmodSync(join(root, ".minsky/skills"), 0o755);
    rmSync(root, { recursive: true, force: true });
  });

  function write(path: string, text: string): void {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }

  function hookSource(version: string): string {
    return `export const madeUpHook = ${JSON.stringify(version)};\n`;
  }

  function skillSource(name: string): string {
    return `---\nname: ${name}\ndescription: A made-up skill for a test of the build.\n---\n\nSKILL-BODY of ${name}\n`;
  }

  function copied(folder: string, path: string): string | null {
    return existsSync(join(folder, path)) ? readFileSync(join(folder, path), "utf-8") : null;
  }

  function destinations(name: string) {
    return { hooks: join(root, name, "hooks"), skills: join(root, name, "skills") };
  }

  /** The build step, into a folder of its own, so that one test can build more than once. */
  function build(name: string): { hooks: string; skills: string; files: string[] } {
    const to = destinations(name);
    const { hooks, skills } = generateAndCopy(root, to, { run });
    return { ...to, files: [...hooks, ...skills].sort() };
  }

  // All five rebuilds start with identical sources. Save the first real build before the
  // test changes anything. Every test still owns its entire checkout and runs its own rebuild.
  // Keep modification times because the build uses them to reject stale generated files.
  const copyOptions = { recursive: true, preserveTimestamps: true };
  let template: { dir: string; files: string[] } | undefined;

  afterAll(() => {
    if (template) rmSync(template.dir, { recursive: true, force: true });
  });

  function firstBuild() {
    const name = "first";
    if (template) {
      cpSync(template.dir, root, copyOptions);
      return { ...destinations(name), files: [...template.files] };
    }

    const first = build(name);
    const dir = mkdtempSync(join(tmpdir(), "build-template-"));
    try {
      cpSync(root, dir, copyOptions);
      template = { dir, files: [...first.files] };
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    return first;
  }

  test(
    "a checkout without the generated folders: the build generates them and copies every file",
    () => {
      expect(existsSync(join(root, ".claude"))).toBe(false);

      const { hooks, skills } = generateAndCopy(root, out, { run });

      expect(hooks).toEqual(HOOK_FILES);
      expect(skills.sort()).toEqual(
        [...SKILL_NAMES.map((name) => `${name}/SKILL.md`), REFERENCE].sort()
      );
      expect(readdirSync(out.hooks).sort()).toEqual([...HOOK_FILES].sort());
      expect(copied(out.hooks, FIRST_HOOK)).toContain(hookSource("V1"));
      expect(copied(out.hooks, FIRST_HOOK)).toContain(`// Source: .minsky/hooks/${FIRST_HOOK}`);
      expect(copied(out.skills, `${FIRST_SKILL}/SKILL.md`)).toContain(
        `SKILL-BODY of ${FIRST_SKILL}`
      );
      expect(copied(out.skills, REFERENCE)).toContain("REFERENCE-V1");
    },
    TEST_LIMIT_MS
  );

  test(
    "the same checkout with a compile that writes nothing: the build fails, nothing is copied",
    () => {
      // Ends well and reports no source left out, as the real one does, but generates nothing.
      const nothing = fakeCompile([], [NOTHING_LEFT_OUT, NOTHING_LEFT_OUT]);

      expect(() => generateAndCopy(root, out, { ...nothing.deps, now: undefined })).toThrow(
        `Baseline hook source missing: ${join(root, ".claude/hooks", FIRST_HOOK)}. ` +
          `Its source is .minsky/hooks/${FIRST_HOOK}`
      );
      expect(nothing.calls).toHaveLength(2);
      expect(existsSync(join(out.hooks, FIRST_HOOK))).toBe(false);
      expect(existsSync(out.skills)).toBe(false);
    },
    TEST_LIMIT_MS
  );

  test(
    "a second build of unchanged sources succeeds, and a changed source reaches the copy",
    () => {
      const first = firstBuild();
      write(`.minsky/hooks/${FIRST_HOOK}`, hookSource("V2"));

      const second = build("second");

      expect(copied(root, `.claude/hooks/${FIRST_HOOK}`)).toContain(hookSource("V2"));
      expect(second.files).toEqual(first.files);
      expect(copied(first.hooks, FIRST_HOOK)).toContain(hookSource("V1"));
      expect(copied(second.hooks, FIRST_HOOK)).toContain(hookSource("V2"));
    },
    TEST_LIMIT_MS
  );

  test(
    "a shipped skill whose source was removed: its earlier file is there, the build fails and names the source",
    () => {
      firstBuild();
      rmSync(join(root, ".minsky/skills", FIRST_SKILL), { recursive: true });
      const stale = join(root, ".claude/skills", FIRST_SKILL, "SKILL.md");
      expect(existsSync(stale)).toBe(true);

      expect(() => generateAndCopy(root, out, { run })).toThrow(
        `Shipped skill "${FIRST_SKILL}" was not generated by this build: ${stale} is from an ` +
          `earlier compile. Its source .minsky/skills/${FIRST_SKILL}/ (skill.ts or SKILL.md) is ` +
          `missing or cannot be read`
      );
      expect(existsSync(join(out.skills, FIRST_SKILL))).toBe(false);
    },
    TEST_LIMIT_MS
  );

  test(
    "a baseline hook whose source was removed: its earlier file is there, the build fails and names the source",
    () => {
      firstBuild();
      rmSync(join(root, ".minsky/hooks", FIRST_HOOK));
      const stale = join(root, ".claude/hooks", FIRST_HOOK);
      expect(existsSync(stale)).toBe(true);

      expect(() => generateAndCopy(root, out, { run })).toThrow(
        `Baseline hook ${FIRST_HOOK} was not generated by this build: ${stale} is from an ` +
          `earlier compile. Its source .minsky/hooks/${FIRST_HOOK} is missing or cannot be read`
      );
      expect(existsSync(join(out.hooks, FIRST_HOOK))).toBe(false);
    },
    TEST_LIMIT_MS
  );

  test(
    "a skill source folder that cannot be listed: the earlier files are there, the build fails and names the source",
    () => {
      firstBuild();
      const folder = join(root, ".minsky/skills");
      chmodSync(folder, 0o000);
      // Where permissions do not stop a listing (a superuser, Windows), a file in the folder's
      // place does: the compile then cannot list its sources either.
      let listable = true;
      try {
        readdirSync(folder);
      } catch {
        listable = false;
      }
      if (listable) {
        chmodSync(folder, 0o755);
        rmSync(folder, { recursive: true });
        writeFileSync(folder, "not a folder\n");
      }
      expect(existsSync(join(root, ".claude/skills", FIRST_SKILL, "SKILL.md"))).toBe(true);

      expect(() => generateAndCopy(root, out, { run })).toThrow(
        `Its source .minsky/skills/${FIRST_SKILL}/ (skill.ts or SKILL.md) is missing or cannot be read`
      );
      expect(existsSync(out.skills)).toBe(false);
    },
    TEST_LIMIT_MS
  );

  test(
    "a reference file whose source was removed is left out of the copy, and the build succeeds",
    () => {
      const first = firstBuild();
      rmSync(join(root, ".minsky/skills", REFERENCE));
      expect(existsSync(join(root, ".claude/skills", REFERENCE))).toBe(true);

      const second = build("second");

      expect(first.files).toContain(REFERENCE);
      expect(copied(first.skills, REFERENCE)).toContain("REFERENCE-V1");
      expect(second.files).toEqual(first.files.filter((file) => file !== REFERENCE));
      expect(existsSync(join(second.skills, REFERENCE))).toBe(false);
    },
    TEST_LIMIT_MS
  );
});
