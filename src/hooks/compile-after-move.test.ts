/**
 * The compile that runs at install and after git moves the checkout (mt#6299).
 */
/* eslint-disable custom/no-real-fs-in-tests -- the call under test starts a real process that writes real files, and the trigger decision reads a real git history; each test has its own mkdtemp folder. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "child_process";
import {
  chmodSync,
  existsSync,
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
import { COMPILE_HELD_FOR_STASH_ENV } from "@minsky/domain/compile/run-checkout-compile";
import {
  COMPILE_LIMIT_MS,
  INSTALL_BY_POST_MERGE,
  MANUAL_COMPILE_COMMAND,
  PREPARE_COMPILE_LIMIT_MS,
  afterMerge,
  changedBetween,
  compileOutputs,
  moveNeedsCompile,
  GENERATED_FILES_CURRENT,
  reportCompile,
  rewrittenRange,
  type CompileResult,
} from "./compile-after-move";

const REPO = join(import.meta.dir, "..", "..");
const SOURCES = [".minsky", "src", ".git"];
const SCOPED_RULE = ".minsky/rules/scoped.mdc";
const SCRIPT_FILES = ["compile-after-move.ts", "compile-check-inputs.ts"] as const;
const SCRIPT = join(REPO, "src", "hooks", SCRIPT_FILES[0]);
/** The compile call the script shares with the session operations, loaded by relative path. */
const SHARED_CALL = "packages/domain/src/compile/run-checkout-compile.ts";
const SERVICE_LOCKFILE = "services/made-up/bun.lock";
const COMPILE_ERROR = "made-up compile error";
const POST_MERGE = "post-merge";
const POST_CHECKOUT = "post-checkout";
const POST_REWRITE = "post-rewrite";
const HOOKS = [POST_MERGE, POST_CHECKOUT, POST_REWRITE];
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
const BROKEN_CLI = `console.error("${COMPILE_ERROR}");\nprocess.exit(3);\n`;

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
function trigger(name: string, ci: string | undefined, extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env, CI: ci, ...extra };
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
      calls.push([command, args, options.cwd, options.timeout]);
      return { status: 0, signal: null, stdout: "", stderr: "" };
    });
    expect(calls).toEqual([
      ["bun", ["run", "src/cli.ts", "compile"], "/made-up/checkout", COMPILE_LIMIT_MS],
    ]);
  });

  test("reports a failure with the end of the output", () => {
    write("src/cli.ts", BROKEN_CLI);
    const result = compileOutputs(root);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("exit code 3");
    expect(result.detail).toContain(COMPILE_ERROR);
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

  test("inside the install that post-merge starts, it leaves the compile to post-merge", () => {
    write("src/cli.ts", BROKEN_CLI);
    const run = trigger("prepare", "true", { [INSTALL_BY_POST_MERGE]: "1" });
    expect(run.status).toBe(0);
    expect(run.stderr).not.toContain("FAILED");
  });

  test("while a session update holds a stash, it leaves the compile to that update", () => {
    write("src/cli.ts", BROKEN_CLI);
    const run = trigger("prepare", "true", { [COMPILE_HELD_FOR_STASH_ENV]: "1" });
    expect(run.status).toBe(0);
    expect(run.stderr).toBe("");
  });

  test("a failed compile elsewhere names the manual command and lets the caller finish", () => {
    write("src/cli.ts", BROKEN_CLI);
    const run = trigger("prepare", undefined);
    expect(run.status).toBe(0);
    expect(run.stderr).toContain("FAILED");
    expect(run.stderr).toContain(MANUAL_COMPILE_COMMAND);
    expect(run.stderr).toContain(COMPILE_ERROR);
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

  test("a compile that left out a source names it, and exits 0 as the compile itself does", () => {
    const skipped = [{ kind: "rule" as const, name: "made-up-rule", reason: "made-up reason" }];
    const { code, text } = exitCode({ ...OK, skipped }, { CI: "true" });
    expect(code).toBe(0);
    expect(text).toContain("- rule made-up-rule: made-up reason");
    expect(text).toContain(MANUAL_COMPILE_COMMAND);
    expect(text).not.toContain("up to date");
  });

  test("packages that are not installed are a skip, in CI too", () => {
    const skipped = { ok: false, notInstalled: true, detail: "made-up: run bun install" };
    const { code, text } = exitCode(skipped, { CI: "true" });
    expect(code).toBe(0);
    expect(text).toBe("Minsky: made-up: run bun install");
  });

  test("only success says the sentence that a cloud machine's start hook looks for", () => {
    expect(exitCode(OK, {}).text).toBe(GENERATED_FILES_CURRENT);
    expect(exitCode(FAILED, {}).text).not.toContain(GENERATED_FILES_CURRENT);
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

  test("a rewrite compares the last commit git lists with the new HEAD", () => {
    expect(rewrittenRange("aaa bbb\n")).toEqual({ oldRef: "aaa", newRef: "HEAD" });
    expect(rewrittenRange("aaa bbb\nccc ddd extra\n\n")).toEqual({ oldRef: "ccc", newRef: "HEAD" });
    expect(rewrittenRange("")).toEqual({ oldRef: "", newRef: "HEAD" });
    expect(changedBetween(root, rewrittenRange("").oldRef, "HEAD")).toBeUndefined();
  });
});

describe("afterMerge", () => {
  function run(
    changed: string[] | undefined,
    results: CompileResult[],
    installWorks = true,
    held = false
  ) {
    const order: string[] = [];
    const outcome = afterMerge({
      changed,
      held,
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
    const { order, outcome } = run([SCOPED_RULE, "bun.lock"], [FAILED, OK]);
    expect(order).toEqual(["compile", "install", "compile"]);
    expect(outcome).toEqual({ compile: OK, installFailed: false });
  });

  // Expectation changed from ["compile", "install"]: the install that post-merge starts no longer
  // compiles in its `prepare` script, so post-merge compiles after it instead. Two is the most.
  test("a compile that works is repeated once after an install, as the install itself does not", () => {
    const { order, outcome } = run(["package.json", "bun.lock"], [OK, OK]);
    expect(order).toEqual(["compile", "install", "compile"]);
    expect(outcome.compile).toEqual(OK);
  });

  test("a compile that fails twice is reported as failed", () => {
    const { order, outcome } = run([SCOPED_RULE], [FAILED, FAILED]);
    expect(order).toEqual(["compile", "compile"]);
    expect(outcome.compile).toEqual(FAILED);
  });

  test("a merge that changes no input and no lockfile does nothing", () => {
    const { order, outcome } = run(["docs/made-up.md"], []);
    expect(order).toEqual([]);
    expect(outcome).toEqual({ compile: undefined, installFailed: false });
  });

  test("a held compile is left out, before and after an install that still runs", () => {
    const { order, outcome } = run([SCOPED_RULE, "bun.lock"], [], true, true);
    expect(order).toEqual(["install"]);
    expect(outcome).toEqual({ compile: undefined, installFailed: false });
    expect(run(undefined, [], true, true).order).toEqual([]);
  });

  test("an unreadable merge compiles and does not install", () => {
    expect(run(undefined, [OK]).order).toEqual(["compile"]);
  });

  test("a lockfile outside the compile inputs installs and compiles nothing", () => {
    expect(run([SERVICE_LOCKFILE], []).order).toEqual(["install"]);
  });

  test("after a failed install a compile that worked is not repeated", () => {
    expect(run(["bun.lock"], [OK], false).order).toEqual(["compile", "install"]);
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

  test.each(HOOKS)("%s runs its trigger", (name) => {
    const { text, executable } = hook(name);
    expect(executable).toBe(true);
    expect(text).toContain(`bun run src/hooks/compile-after-move.ts ${name}`);
  });

  test("post-merge still rebuilds the command line after the compile and install", () => {
    const { text } = hook("post-merge");
    expect(text.indexOf(SCRIPT_FILES[0])).toBeLessThan(text.indexOf("build-after-merge"));
    expect(text).not.toContain("\n  bun install");
  });
});

describe("what the script loads and how long it may run", () => {
  const source = (path: string) => String(readFileSync(join(REPO, path)));
  const imports = (path: string) =>
    [...source(path).matchAll(/from "([^"]+)"/g)].map((match) => match[1]).sort();

  // Expectation changed from ["./compile-check-inputs", "child_process", "fs"]: the compile call
  // moved to the domain package (mt#6301), which the script loads by relative path, and which
  // itself imports built-ins only.
  test("nothing but built-ins, the input list and the shared call, which import no package", () => {
    expect([...new Set(imports(`src/hooks/${SCRIPT_FILES[0]}`))]).toEqual([
      `../../${SHARED_CALL}`.replace(/\.ts$/, ""),
      "./compile-check-inputs",
      "child_process",
      "fs",
    ]);
    expect(imports(`src/hooks/${SCRIPT_FILES[1]}`)).toEqual([]);
    // Expectation changed from ["child_process", "crypto", "fs", "path"]: the call makes a file
    // for the compile's report in the temporary directory (mt#6315). "os" is a built-in too.
    expect(imports(SHARED_CALL)).toEqual(["child_process", "crypto", "fs", "os", "path"]);
  });

  test("the compile in prepare has a longer limit, below the limit of an install around it", () => {
    expect(source("packages/domain/src/utils/package-manager.ts")).toContain(
      "const INSTALL_TIMEOUT_MS = 10 * 60 * 1_000;"
    );
    expect(PREPARE_COMPILE_LIMIT_MS).toBeGreaterThan(COMPILE_LIMIT_MS);
    expect(PREPARE_COMPILE_LIMIT_MS).toBeLessThan(10 * 60 * 1_000);
  });

  test("two compile attempts fit below the limit of the pull that fires post-merge", () => {
    const declared = /const TIME_LIMIT_MS = ([\d_]+);/.exec(
      source(".minsky/hooks/post-merge-pull.ts")
    );
    const pullLimit = Number(declared?.[1]?.replaceAll("_", ""));
    expect(pullLimit).toBeGreaterThan(0);
    expect(2 * COMPILE_LIMIT_MS).toBeLessThan(pullLimit);
  });
});

/**
 * Real git operations in a made-up repository that has the three hook files, the script and its
 * two modules, a made-up command line, and no `node_modules`.
 */
describe("git firing the hooks", () => {
  const LOG = "compile.log";
  const MARKER = "installed.marker";
  /** Notes which hook started it, and then fails if asked to. */
  const cli = (fails: boolean) =>
    `import { appendFileSync } from "fs";\nappendFileSync("${LOG}", \`\${process.env.MADE_UP_HOOK}\\n\`);\n${fails ? BROKEN_CLI : ""}`;

  function run(...args: string[]) {
    const env: Record<string, string | undefined> = { ...process.env };
    for (const name of Object.keys(env)) {
      if (name.startsWith("GIT_") || name === "CI" || name === "HUSKY") delete env[name];
    }
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    const result = spawnSync("git", [...identity, "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      env,
      encoding: "utf-8",
    });
    return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
  }

  function commit(path: string, text: string): void {
    write(path, text);
    run("add", "--all");
    expect(run("commit", "--quiet", "-m", `change ${path}`).status).toBe(0);
  }

  /** The hooks that compiled since the log was last cleared. */
  function compiledBy(): string[] {
    const path = join(root, LOG);
    const lines = existsSync(path) ? String(readFileSync(path)).trim().split("\n") : [];
    rmSync(path, { force: true });
    return lines;
  }

  beforeEach(() => {
    for (const file of SCRIPT_FILES) {
      write(`src/hooks/${file}`, String(readFileSync(join(REPO, "src", "hooks", file))));
    }
    write(SHARED_CALL, String(readFileSync(join(REPO, SHARED_CALL))));
    for (const name of HOOKS) {
      const text = String(readFileSync(join(REPO, ".husky", name)));
      write(`.hooks/${name}`, `#!/bin/sh\nexport MADE_UP_HOOK=${name}\n${text}`);
      chmodSync(join(root, ".hooks", name), 0o755);
    }
    write("src/cli.ts", cli(false));
    write(".gitignore", `${LOG}\n${MARKER}\n.hooks/\nnode_modules/\n/bun.lock\n`);
    write(
      "package.json",
      JSON.stringify({
        name: "made-up",
        private: true,
        scripts: {
          postinstall: `bun -e "require('fs').writeFileSync('${MARKER}','')"`,
          prepare: `bun run src/hooks/${SCRIPT_FILES[0]} prepare`,
        },
      })
    );
    write("docs/made-up.md", "one\n");
    run("init", "--quiet", "--initial-branch=main");
    run("config", "core.hooksPath", join(root, ".hooks"));
    run("add", "--all");
    expect(run("commit", "--quiet", "-m", "base").status).toBe(0);
    compiledBy();
  });

  test("a branch checkout compiles when an input differs, and not otherwise", () => {
    expect(run("checkout", "--quiet", "-b", "rules").status).toBe(0);
    expect(compiledBy()).toEqual([]);
    commit(SCOPED_RULE, "changed\n");

    expect(run("checkout", "--quiet", "main").status).toBe(0);
    expect(compiledBy()).toEqual([POST_CHECKOUT]);

    run("checkout", "--quiet", "-b", "docs-only");
    commit("docs/made-up.md", "two\n");
    expect(run("checkout", "--quiet", "main").status).toBe(0);
    expect(compiledBy()).toEqual([]);

    expect(run("checkout", "rules", "--", SCOPED_RULE).status).toBe(0);
    expect(compiledBy()).toEqual([]);
  });

  test("a merge compiles when it brings an input, and not otherwise", () => {
    run("checkout", "--quiet", "-b", "rules");
    commit(SCOPED_RULE, "changed\n");
    run("checkout", "--quiet", "-b", "docs-only", "main");
    commit("docs/made-up.md", "two\n");
    run("checkout", "--quiet", "main");
    compiledBy();

    expect(run("merge", "--quiet", "--no-edit", "docs-only").status).toBe(0);
    expect(compiledBy()).toEqual([]);

    const merge = run("merge", "--no-edit", "rules");
    expect(merge.status).toBe(0);
    expect(compiledBy()).toEqual([POST_MERGE]);
    expect(merge.output).toContain("generated files are up to date");
  });

  test("a checkout with no packages installed succeeds, compiles nothing and says to install", () => {
    const manifest = JSON.parse(String(readFileSync(join(root, "package.json"))));
    commit(
      "package.json",
      JSON.stringify({ ...manifest, dependencies: { "made-up-package": "1.0.0" } })
    );
    run("checkout", "--quiet", "-b", "rules");
    commit(SCOPED_RULE, "changed\n");
    compiledBy();
    expect(existsSync(join(root, "node_modules"))).toBe(false);

    const checkout = run("checkout", "main");

    expect(checkout.status).toBe(0);
    expect(compiledBy()).toEqual([]);
    expect(checkout.output).toContain("Packages are not installed");
    expect(checkout.output).toContain("bun install");
    expect(checkout.output).not.toContain("FAILED");
  });

  test("without node_modules a failing compile still installs, retries and says so", () => {
    commit("src/cli.ts", cli(true));
    run("checkout", "--quiet", "-b", "dependencies");
    commit(SERVICE_LOCKFILE, "made-up\n");
    commit(SCOPED_RULE, "changed\n");
    run("checkout", "--quiet", "main");
    compiledBy();
    expect(existsSync(join(root, "node_modules"))).toBe(false);

    const merge = run("merge", "--no-edit", "dependencies");

    expect(merge.status).toBe(0);
    expect(compiledBy()).toEqual([POST_MERGE, POST_MERGE]);
    expect(merge.output).toContain("running bun install");
    expect(existsSync(join(root, MARKER))).toBe(true);
    expect(merge.output).toContain("FAILED");
    expect(merge.output).toContain(MANUAL_COMPILE_COMMAND);
    expect(merge.output).toContain(COMPILE_ERROR);
  });

  test("a merge that installs compiles twice and no more, although prepare runs", () => {
    run("checkout", "--quiet", "-b", "dependencies");
    commit(SERVICE_LOCKFILE, "made-up\n");
    commit(SCOPED_RULE, "changed\n");
    run("checkout", "--quiet", "main");
    compiledBy();

    const merge = run("merge", "--no-edit", "dependencies");

    expect(merge.status).toBe(0);
    expect(existsSync(join(root, MARKER))).toBe(true);
    expect(merge.output).toContain(`${SCRIPT_FILES[0]} prepare`);
    expect(compiledBy()).toEqual([POST_MERGE, POST_MERGE]);
  });

  test("a rebase compiles when the branch moved onto a changed input, and not otherwise", () => {
    run("checkout", "--quiet", "-b", "work");
    commit("docs/made-up.md", "local\n");
    run("checkout", "--quiet", "main");
    commit("docs/other.md", "upstream docs\n");
    run("checkout", "--quiet", "work");
    compiledBy();

    expect(run("rebase", "main").status).toBe(0);
    expect(compiledBy().filter((hook) => hook === POST_REWRITE)).toEqual([]);

    run("checkout", "--quiet", "main");
    commit(SCOPED_RULE, "upstream rule\n");
    run("checkout", "--quiet", "work");
    compiledBy();

    expect(run("rebase", "main").status).toBe(0);
    expect(compiledBy().filter((hook) => hook === POST_REWRITE)).toEqual([POST_REWRITE]);
  });

  test("an amended commit compiles when it changes an input, and not otherwise", () => {
    write("docs/made-up.md", "amended\n");
    run("add", "--all");
    expect(run("commit", "--quiet", "--amend", "--no-edit").status).toBe(0);
    expect(compiledBy()).toEqual([]);

    write(SCOPED_RULE, "amended\n");
    run("add", "--all");
    expect(run("commit", "--quiet", "--amend", "--no-edit").status).toBe(0);
    expect(compiledBy()).toEqual([POST_REWRITE]);
  });
});
