/**
 * The compile that runs at install and after git moves the checkout (mt#6299).
 */
/* eslint-disable custom/no-real-fs-in-tests -- the call under test starts a real process that writes real files, and the trigger decision reads a real git history; each test has its own mkdtemp folder. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, relative } from "path";
import { runMinskyCompile } from "@minsky/domain/compile/compile";
import {
  MANUAL_COMPILE_COMMAND,
  afterMerge,
  changedBetween,
  compileOutputs,
  moveNeedsCompile,
  reportCompile,
  rewrittenRange,
  type CompileResult,
} from "./compile-after-move";

const REPO = join(import.meta.dir, "..", "..");
const SCRIPT = join(REPO, "src", "hooks", "compile-after-move.ts");
const SOURCES = [".minsky", "src", ".git"];
const SCOPED_RULE = ".minsky/rules/scoped.mdc";
const OK: CompileResult = { ok: true, detail: "" };
const FAILED: CompileResult = { ok: false, detail: "exit code 1" };

const ruleText = (always: boolean, body: string) =>
  `---\ndescription: Demo\n${always ? "" : 'globs: ["**/*.ts"]\n'}alwaysApply: ${always}\n---\n\n# Demo\n\n${body}\n`;

/** A made-up command line for a made-up checkout: it compiles the folder it is started in. */
const WORKING_CLI =
  `import ${JSON.stringify(join(REPO, "src/reflect-polyfill.ts"))};\n` +
  `import { runMinskyCompile } from ${JSON.stringify(join(REPO, "packages/domain/src/compile/compile.ts"))};\n` +
  `if (process.argv[2] !== "compile") process.exit(64);\n` +
  `await runMinskyCompile({ workspacePath: process.cwd() });\n`;
const BROKEN_CLI = `console.error("made-up compile error");\nprocess.exit(3);\n`;

let root: string;

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** Every file outside the sources, with its text. */
function outputs(): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (dir === root && SOURCES.includes(entry.name)) continue;
      if (entry.isDirectory()) walk(path);
      else found[relative(root, path)] = String(readFileSync(path));
    }
  };
  walk(root);
  return found;
}

function deleteOutputs(): void {
  for (const entry of readdirSync(root)) {
    if (!SOURCES.includes(entry)) rmSync(join(root, entry), { recursive: true, force: true });
  }
}

function git(...args: string[]): string {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  return execFileSync("git", [...identity, "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    encoding: "utf-8",
  }).trim();
}

/** Runs one trigger of the real script in the made-up checkout. */
function trigger(name: string, ci: string | undefined) {
  const env: Record<string, string | undefined> = { ...process.env, CI: ci };
  if (ci === undefined) delete env.CI;
  return spawnSync("bun", ["run", SCRIPT, name], { cwd: root, env, encoding: "utf-8" });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mt6299-"));
  write(".minsky/rules/always.mdc", ruleText(true, "Applies everywhere."));
  write(SCOPED_RULE, ruleText(false, "Applies to TypeScript."));
  write(
    ".minsky/config.yaml",
    "compile:\n  targets:\n    - cursor-rules-ts\n    - claude.md\n    - agents.md\n    - claude-rules\n"
  );
  write("src/cli.ts", WORKING_CLI);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("compileOutputs", () => {
  test("writes every declared output of a checkout that has none", async () => {
    await runMinskyCompile({ workspacePath: root });
    const committed = outputs();
    expect(Object.keys(committed)).toContain("CLAUDE.md");
    expect(Object.keys(committed)).toContain(join(".claude", "rules", "scoped.md"));
    deleteOutputs();
    expect(outputs()).toEqual({});

    const result = compileOutputs(root);

    expect(result).toEqual(OK);
    expect(outputs()).toEqual(committed);
  });

  test("runs the checkout's own command line in the checkout, with a time limit", () => {
    const calls: unknown[] = [];
    compileOutputs("/made-up/checkout", (command, args, options) => {
      calls.push([command, args, options.cwd, options.timeout > 0]);
      return { status: 0, signal: null, stdout: "", stderr: "" };
    });
    expect(calls).toEqual([["bun", ["run", "src/cli.ts", "compile"], "/made-up/checkout", true]]);
  });

  test("reports a failure with the end of the output", () => {
    write("src/cli.ts", BROKEN_CLI);
    const result = compileOutputs(root);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("exit code 3");
    expect(result.detail).toContain("made-up compile error");
  });
});

describe("the prepare trigger", () => {
  test("package.json runs it after husky", () => {
    const scripts = JSON.parse(String(readFileSync(join(REPO, "package.json")))).scripts;
    expect(scripts.prepare).toBe("husky && bun run src/hooks/compile-after-move.ts prepare");
  });

  test("a fresh checkout gets every declared output, identical to the committed one", async () => {
    await runMinskyCompile({ workspacePath: root });
    const committed = outputs();
    deleteOutputs();

    const run = trigger("prepare", undefined);

    expect(run.status).toBe(0);
    expect(outputs()).toEqual(committed);
  });

  test("a failed compile fails the step when CI is set", () => {
    write("src/cli.ts", BROKEN_CLI);
    const run = trigger("prepare", "true");
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(MANUAL_COMPILE_COMMAND);
  });

  test("a failed compile elsewhere names the manual command and lets the caller finish", () => {
    write("src/cli.ts", BROKEN_CLI);
    const run = trigger("prepare", undefined);
    expect(run.status).toBe(0);
    expect(run.stderr).toContain("FAILED");
    expect(run.stderr).toContain(MANUAL_COMPILE_COMMAND);
    expect(run.stderr).toContain("made-up compile error");
  });
});

describe("reportCompile", () => {
  const exitCode = (result: CompileResult | undefined, env: Record<string, string>) => {
    const lines: string[] = [];
    return { code: reportCompile(result, env, (line) => lines.push(line)), text: lines.join("\n") };
  };

  test("a failure is never silent, and only CI turns it into a failing exit code", () => {
    expect(exitCode(FAILED, { CI: "true" }).code).toBe(1);
    expect(exitCode(FAILED, { CI: "1" }).text).toContain(MANUAL_COMPILE_COMMAND);
    expect(exitCode(FAILED, {}).code).toBe(0);
    expect(exitCode(FAILED, { CI: "false" }).code).toBe(0);
    expect(exitCode(FAILED, {}).text).toContain(MANUAL_COMPILE_COMMAND);
  });

  test("success and a skipped compile exit 0", () => {
    expect(exitCode(OK, { CI: "true" }).code).toBe(0);
    expect(exitCode(undefined, { CI: "true" })).toEqual({ code: 0, text: "" });
  });
});

describe("the trigger decision", () => {
  let first: string;

  beforeEach(() => {
    git("init", "--quiet");
    write("README.md", "one\n");
    git("add", "--all");
    git("commit", "--quiet", "--no-verify", "-m", "first");
    first = git("rev-parse", "HEAD");
  });

  function commit(path: string): string {
    write(path, "changed\n");
    git("add", "--all");
    git("commit", "--quiet", "--no-verify", "-m", `change ${path}`);
    return git("rev-parse", "HEAD");
  }

  test("a difference that touches a compile input compiles", () => {
    const next = commit(SCOPED_RULE);
    expect(changedBetween(root, first, next)).toEqual([SCOPED_RULE]);
    expect(moveNeedsCompile(changedBetween(root, first, next))).toBe(true);
  });

  test("the compiler's own code is an input too, not only .minsky/", () => {
    const next = commit("packages/domain/src/compile/made-up.ts");
    expect(moveNeedsCompile(changedBetween(root, first, next))).toBe(true);
  });

  test("a difference that touches none does not compile", () => {
    const next = commit("docs/made-up.md");
    expect(changedBetween(root, first, next)).toEqual(["docs/made-up.md"]);
    expect(moveNeedsCompile(changedBetween(root, first, next))).toBe(false);
  });

  test("an unreadable difference compiles", () => {
    const unknown = "1234567890123456789012345678901234567890";
    const zero = "0".repeat(40);
    expect(changedBetween(root, unknown, first)).toBeUndefined();
    expect(changedBetween(root, zero, first)).toBeUndefined();
    expect(changedBetween(root, "ORIG_HEAD", "HEAD")).toBeUndefined();
    expect(moveNeedsCompile(undefined)).toBe(true);
  });

  test("a rewrite compares the amended pair, or where the branch stood before a rebase", () => {
    expect(rewrittenRange("amend", "aaa bbb\n")).toEqual({ oldRef: "aaa", newRef: "bbb" });
    expect(rewrittenRange("amend", "")).toEqual({ oldRef: "", newRef: "" });
    expect(rewrittenRange("rebase", "aaa bbb\nccc ddd\n")).toEqual({
      oldRef: "ORIG_HEAD",
      newRef: "HEAD",
    });
  });
});

describe("afterMerge", () => {
  function run(changed: string[] | undefined, results: CompileResult[], installWorks = true) {
    const order: string[] = [];
    const outcome = afterMerge({
      changed,
      compile: () => {
        order.push("compile");
        return results.shift() ?? FAILED;
      },
      install: () => {
        order.push("install");
        return installWorks;
      },
      print: () => {},
    });
    return { order, outcome };
  }

  test("a compile that fails first and works after the install ends in success", () => {
    const { order, outcome } = run([".minsky/rules/a.mdc", "bun.lock"], [FAILED, OK]);
    expect(order).toEqual(["compile", "install", "compile"]);
    expect(outcome).toEqual({ compile: OK, installFailed: false });
  });

  test("a compile that works is not repeated, and comes before the install", () => {
    const { order, outcome } = run(["package.json", "bun.lock"], [OK]);
    expect(order).toEqual(["compile", "install"]);
    expect(outcome.compile).toEqual(OK);
  });

  test("a compile that fails twice is reported as failed", () => {
    const { order, outcome } = run([".minsky/rules/a.mdc"], [FAILED, FAILED]);
    expect(order).toEqual(["compile", "compile"]);
    expect(outcome.compile).toEqual(FAILED);
  });

  test("a merge that changes no input and no lockfile does nothing", () => {
    const { order, outcome } = run(["docs/made-up.md"], []);
    expect(order).toEqual([]);
    expect(outcome).toEqual({ compile: undefined, installFailed: false });
  });

  test("an unreadable merge compiles and does not install", () => {
    expect(run(undefined, [OK]).order).toEqual(["compile"]);
  });

  test("a failed install is passed on", () => {
    expect(run(["bun.lock"], [OK], false).outcome.installFailed).toBe(true);
  });
});

describe("the git hooks", () => {
  const hook = (name: string) => ({
    text: String(readFileSync(join(REPO, ".husky", name))),
    executable: (statSync(join(REPO, ".husky", name)).mode & 0o111) !== 0,
  });

  test.each(["post-merge", "post-checkout", "post-rewrite"])("%s runs its trigger", (name) => {
    const { text, executable } = hook(name);
    expect(executable).toBe(true);
    expect(text).toContain(`bun run src/hooks/compile-after-move.ts ${name}`);
  });

  test("post-merge still rebuilds the command line after the compile and install", () => {
    const { text } = hook("post-merge");
    expect(text.indexOf("compile-after-move.ts")).toBeLessThan(text.indexOf("build-after-merge"));
    expect(text).not.toContain("\n  bun install");
  });
});
