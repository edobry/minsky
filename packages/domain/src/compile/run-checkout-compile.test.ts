/**
 * The compile call that the git hooks and the session operations share (mt#6301).
 */
/* eslint-disable custom/no-real-fs-in-tests -- two groups start a real process in a real folder, because what they show is that the caller is not blocked while it runs and that it is stopped at the limit; each test has its own mkdtemp folder. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  DEFAULT_COMMIT_PHASE_TIMEOUT_MS,
  DEFAULT_PUSH_PHASE_TIMEOUT_MS,
} from "../session/session-commands";
import {
  MANUAL_COMPILE_COMMAND,
  MINSKY_PACKAGE_NAME,
  CHANGED_FILES_UNKNOWN,
  NOT_A_MINSKY_CHECKOUT,
  SESSION_COMPILE_LIMIT_MS,
  COMPILE_REPORT_FILE_ENV,
  LEFT_OUT_CONSEQUENCE,
  addCompileOutcomeToError,
  compileCheckout,
  compileOutcomeOfError,
  compileOutputs,
  compileWithoutThrowing,
  describeCompileOutcome,
  describeCompileWarning,
  isMinskySourceCheckout,
  PACKAGES_NOT_INSTALLED,
  CODE_ROOT,
  codeCheckoutNotInstalled,
  UNCOMPILED_SOURCES_CHANGED,
  packagesNotInstalled,
  parseCompileReport,
  skippedSourcesWarning,
  withEarlierChanges,
  startCompileOutputs,
  writeCompileReport,
  type CheckoutFiles,
  type ProcessResult,
  type ReportFiles,
  type RunProcess,
  type SkippedSource,
  type StartProcess,
} from "./run-checkout-compile";
import { mergeSkippedSources } from "./targets/skip-recorder";

const REPO = join(import.meta.dir, "..", "..", "..", "..");
const ROOT = "/made-up/checkout";
const CONFIG_PATH = ".minsky/config.yaml";
const CONFIG = "compile:\n  targets:\n    - claude.md\n";
const COMPILE_ERROR = "made-up compile error";
const ENDED: ProcessResult = { status: 0, signal: null, stdout: "", stderr: "" };

/** In-memory files of a made-up checkout, by path below `ROOT`. */
function files(contents: Record<string, string>): CheckoutFiles {
  const at = (path: string) => contents[path.slice(ROOT.length + 1)];
  return {
    exists: (path) => at(path) !== undefined,
    read: (path) => {
      const text = at(path);
      if (text === undefined) throw new Error(`no such file: ${path}`);
      return text;
    },
  };
}

const MINSKY_CHECKOUT = {
  "src/cli.ts": "",
  "package.json": JSON.stringify({ name: MINSKY_PACKAGE_NAME }),
  [CONFIG_PATH]: CONFIG,
};

const REPORT_PATH = "/made-up/tmp/report.json";

/** A stand-in for the report's file: one path, the given text as what the compile wrote. */
function reportsWith(text: string | null): ReportFiles & { released: string[] } {
  const released: string[] = [];
  return {
    reserve: () => REPORT_PATH,
    read: () => text,
    release: (path) => void released.push(path),
    released,
  };
}

/** A stand-in for the process runner: answers git and the compile from a script, and notes calls. */
function scripted(compile: ProcessResult, statuses: string[] = []) {
  const calls: string[] = [];
  const start: StartProcess = async (command, args, options) => {
    calls.push(`${command} ${args.join(" ")} @${options.cwd} ${options.timeout}`);
    if (command === "git") return { ...ENDED, stdout: statuses.shift() ?? "" };
    return compile;
  };
  return { calls, start };
}

describe("the two forms of the compile call", () => {
  test("both run the checkout's own command line in the checkout, with the given limit", async () => {
    const seen: unknown[] = [];
    const run: RunProcess = (command, args, options) => {
      seen.push([command, args, options]);
      return ENDED;
    };
    compileOutputs(ROOT, 7_000, run, reportsWith(null));
    await startCompileOutputs(ROOT, 7_000, async (...call) => run(...call), reportsWith(null));
    // Updated expectation (mt#6315): the call now also names the file for the compile's report,
    // in the process's environment. Before: `{ cwd: ROOT, timeout: 7_000 }`.
    const expected = [
      "bun",
      ["run", "src/cli.ts", "compile"],
      { cwd: ROOT, timeout: 7_000, env: { [COMPILE_REPORT_FILE_ENV]: REPORT_PATH } },
    ];
    expect(seen).toEqual([expected, expected]);
    expect(MANUAL_COMPILE_COMMAND).toBe("bun run src/cli.ts compile");
  });

  test.each<[string, ProcessResult, string]>([
    [
      "an exit code",
      { ...ENDED, status: 3, stderr: COMPILE_ERROR },
      `exit code 3\n${COMPILE_ERROR}`,
    ],
    ["a signal", { ...ENDED, status: null, signal: "SIGTERM" }, "signal SIGTERM"],
    [
      "a limit that passed",
      {
        ...ENDED,
        status: null,
        signal: "SIGTERM",
        stdout: "half done",
        error: Object.assign(new Error("spawnSync bun ETIMEDOUT"), { code: "ETIMEDOUT" }),
      },
      "stopped after 7 seconds\nhalf done",
    ],
    [
      "a process that could not start",
      { ...ENDED, status: null, error: new Error("spawn bun ENOENT") },
      "could not start: spawn bun ENOENT",
    ],
  ])("both report %s the same way", async (_name, ended, detail) => {
    const waited = compileOutputs(ROOT, 7_000, () => ended);
    const started = await startCompileOutputs(ROOT, 7_000, async () => ended);
    expect(waited).toEqual({ ok: false, detail });
    expect(started).toEqual(waited);
  });
});

describe("the compile's report of the sources it left out", () => {
  const SKIPPED: SkippedSource[] = [
    { kind: "rule", name: "made-up-rule", reason: "made-up reason" },
  ];
  const REPORT = JSON.stringify({ skippedSources: SKIPPED });

  test("a skill and a rule of one name are two entries, and the warning says each kind", () => {
    const both: SkippedSource[] = [
      { kind: "rule", name: "made-up", reason: "made-up rule reason" },
      { kind: "skill", name: "made-up", reason: "made-up skill reason" },
    ];
    const [rule, skill] = both;
    if (!rule || !skill) throw new Error("unreachable");
    expect(mergeSkippedSources([rule], [skill, { ...rule, reason: "a second target" }])).toEqual(
      both
    );

    const warning = skippedSourcesWarning(both);
    expect(warning).toContain("left out 2 source(s)");
    expect(warning).toContain("- rule made-up: made-up rule reason");
    expect(warning).toContain("- skill made-up: made-up skill reason");
    expect(warning).toContain(LEFT_OUT_CONSEQUENCE.rule);
    expect(warning).toContain(LEFT_OUT_CONSEQUENCE.skill);
    expect(warning).not.toContain(LEFT_OUT_CONSEQUENCE.agent);
  });

  test("an entry of the report without a known kind is not a source", () => {
    const text = JSON.stringify({
      skippedSources: [...SKIPPED, { name: "made-up", reason: "no kind" }, { kind: "made-up" }],
    });
    expect(parseCompileReport(text)).toEqual({ skippedSources: SKIPPED });
  });

  test("both forms return the list of a compile that ended without an error", async () => {
    const waited = compileOutputs(ROOT, 7_000, () => ENDED, reportsWith(REPORT));
    const started = await startCompileOutputs(ROOT, 7_000, async () => ENDED, reportsWith(REPORT));
    expect(waited).toEqual({ ok: true, detail: "", skipped: SKIPPED });
    expect(started).toEqual(waited);
  });

  test.each<[string, string | null]>([
    ["no report, as from a command line that does not know the variable", null],
    ["an empty list", JSON.stringify({ skippedSources: [] })],
    ["text that is not a report", "made-up text"],
  ])("there is no list for %s", (_name, text) => {
    expect(compileOutputs(ROOT, 7_000, () => ENDED, reportsWith(text))).toEqual({
      ok: true,
      detail: "",
    });
  });

  test("a failed compile has no list, whatever the report says", () => {
    const failed = { ...ENDED, status: 1, stderr: COMPILE_ERROR };
    expect(compileOutputs(ROOT, 7_000, () => failed, reportsWith(REPORT)).skipped).toBeUndefined();
  });

  test("the report's file is removed after the compile, also when the process throws", () => {
    const reports = reportsWith(REPORT);
    compileOutputs(ROOT, 7_000, () => ENDED, reports);
    expect(() =>
      compileOutputs(
        ROOT,
        7_000,
        () => {
          throw new Error(COMPILE_ERROR);
        },
        reports
      )
    ).toThrow(COMPILE_ERROR);
    expect(reports.released).toEqual([REPORT_PATH, REPORT_PATH]);
  });

  test("without a place for the report the compile still runs, with no variable set", () => {
    const seen: unknown[] = [];
    const result = compileOutputs(
      ROOT,
      7_000,
      (_command, _args, options) => {
        seen.push(options);
        return ENDED;
      },
      { ...reportsWith(REPORT), reserve: () => null }
    );
    expect(seen).toEqual([{ cwd: ROOT, timeout: 7_000 }]);
    expect(result).toEqual({ ok: true, detail: "" });
  });

  test("the command line writes the report only where the variable names a file", () => {
    const written: string[] = [];
    const write = (path: string, text: string) => void written.push(`${path}=${text}`);
    writeCompileReport({ skippedSources: SKIPPED }, {}, write);
    writeCompileReport({ skippedSources: SKIPPED }, { [COMPILE_REPORT_FILE_ENV]: "/r" }, write);
    expect(written).toEqual([`/r=${REPORT}`]);
    expect(parseCompileReport(REPORT)).toEqual({ skippedSources: SKIPPED });
  });

  test("a report that cannot be written does not fail the compile", () => {
    const refuse = () => {
      throw new Error("made-up write error");
    };
    expect(() =>
      writeCompileReport({ skippedSources: [] }, { [COMPILE_REPORT_FILE_ENV]: "/r" }, refuse)
    ).not.toThrow();
  });

  test("a session operation's result lists the sources and warns, and stays compiled", async () => {
    const { start } = scripted(ENDED, ["", ""]);
    const outcome = await compileCheckout(ROOT, {
      start,
      files: files(MINSKY_CHECKOUT),
      reports: reportsWith(REPORT),
    });
    expect(outcome).toEqual({
      status: "compiled",
      changedFiles: [],
      skippedSources: SKIPPED,
      warning: skippedSourcesWarning(SKIPPED),
    });
    expect(outcome.warning).toContain("- rule made-up-rule: made-up reason");
    // Was "CLAUDE.md and AGENTS.md are written without it": since mt#6318 no rule file is
    // written while a rule source cannot be read, and the warning says that instead.
    expect(outcome.warning).toContain("No file generated from rules was written");
    expect(outcome.warning).not.toContain("The files generated from the other sources");
    expect(outcome.warning).toContain(MANUAL_COMPILE_COMMAND);
    expect(describeCompileOutcome(outcome)).toEqual([`Warning: ${outcome.warning}`]);
    expect(describeCompileWarning(outcome)).toEqual([`Warning: ${outcome.warning}`]);
    // The list and the warning stay when an earlier compile's changes could not be read.
    expect(withEarlierChanges(outcome, null)).toEqual({
      status: "compiled",
      changedFilesUnknown: CHANGED_FILES_UNKNOWN,
      skippedSources: SKIPPED,
      warning: outcome.warning,
    });
  });

  test("a compile that left nothing out has no warning line", () => {
    expect(describeCompileWarning({ status: "compiled", changedFiles: ["CLAUDE.md"] })).toEqual([]);
    expect(describeCompileWarning(undefined)).toEqual([]);
  });
});

describe("the form that does not block", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mt6301-call-"));
    mkdirSync(join(root, "src"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const cli = (text: string) => writeFileSync(join(root, "src", "cli.ts"), text);

  test("returns control before a slow compile ends", async () => {
    const go = join(root, "go");
    // The compile ends only when a timer of the caller has written the file.
    cli(
      `import { existsSync } from "fs";\n` +
        `while (!existsSync(${JSON.stringify(go)})) await Bun.sleep(5);\n` +
        `console.log("compiled");\n`
    );
    const order: string[] = [];

    const compile = startCompileOutputs(root, 10_000).then((result) => {
      order.push("the compile ended");
      return result;
    });
    order.push("the call returned");
    await new Promise((done) => setTimeout(done, 20));
    order.push("a timer of the caller fired");
    writeFileSync(go, "");

    expect(await compile).toEqual({ ok: true, detail: "" });
    expect(order).toEqual([
      "the call returned",
      "a timer of the caller fired",
      "the compile ended",
    ]);
  });

  test("stops a compile that exceeds the limit and says so", async () => {
    cli(`console.log("started");\nawait new Promise((done) => setTimeout(done, 60_000));\n`);
    const before = Date.now();

    const result = await startCompileOutputs(root, 500);

    expect(result.ok).toBe(false);
    expect(result.detail).toContain("stopped after 0.5 seconds");
    expect(Date.now() - before).toBeLessThan(10_000);
  });

  test("reports a failing compile with the end of its output", async () => {
    cli(`console.error("${COMPILE_ERROR}");\nprocess.exit(3);\n`);
    const result = await startCompileOutputs(root, 10_000);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("exit code 3");
    expect(result.detail).toContain(COMPILE_ERROR);
  });
});

describe("which checkout is compiled", () => {
  test("a checkout of Minsky's own source", () => {
    expect(isMinskySourceCheckout(ROOT, files(MINSKY_CHECKOUT))).toBe(true);
  });

  test.each<[string, Record<string, string>]>([
    ["no src/cli.ts", { ...MINSKY_CHECKOUT, "src/cli.ts": undefined as unknown as string }],
    [
      "another package",
      { ...MINSKY_CHECKOUT, "package.json": JSON.stringify({ name: "made-up" }) },
    ],
    ["a package.json that is not JSON", { ...MINSKY_CHECKOUT, "package.json": "{" }],
    ["no config", { "src/cli.ts": "", "package.json": MINSKY_CHECKOUT["package.json"] }],
    [
      "a config without compile.targets",
      { ...MINSKY_CHECKOUT, [CONFIG_PATH]: "compile:\n  other: 1\n" },
    ],
    [
      "targets under another key",
      {
        ...MINSKY_CHECKOUT,
        [CONFIG_PATH]: "compile:\n  other: 1\nrules:\n  targets:\n    - a\n",
      },
    ],
  ])("not a project with %s", (_name, contents) => {
    expect(isMinskySourceCheckout(ROOT, files(contents))).toBe(false);
  });

  test("another project starts no process, is skipped and gets no warning", async () => {
    const { calls, start } = scripted(ENDED);
    const outcome = await compileCheckout(ROOT, { start, files: files({ "go.mod": "" }) });
    expect(calls).toEqual([]);
    expect(outcome).toEqual({ status: "skipped", reason: NOT_A_MINSKY_CHECKOUT });
    expect(describeCompileOutcome(outcome)).toEqual([]);
  });
});

describe("the compile step of a session operation", () => {
  const deps = (compile: ProcessResult, statuses: string[] = []) => {
    const { calls, start } = scripted(compile, statuses);
    return { calls, deps: { start, files: files(MINSKY_CHECKOUT) } };
  };

  test("compiles with the session limit and names no file where nothing changed", async () => {
    const { calls, deps: given } = deps(ENDED, [" M mine.ts\0", " M mine.ts\0"]);
    const outcome = await compileCheckout(ROOT, given);
    expect(outcome).toEqual({ status: "compiled", changedFiles: [] });
    expect(calls[1]).toBe(`${MANUAL_COMPILE_COMMAND} @${ROOT} ${SESSION_COMPILE_LIMIT_MS}`);
    expect(describeCompileOutcome(outcome)).toEqual([]);
  });

  test("names the files the compile changed, and not the ones changed before it", async () => {
    const { deps: given } = deps(ENDED, [
      " M mine.ts\0",
      " M mine.ts\0 M CLAUDE.md\0?? .claude/rules/new.md\0",
    ]);
    const outcome = await compileCheckout(ROOT, given);
    expect(outcome).toEqual({
      status: "compiled",
      changedFiles: ["CLAUDE.md", ".claude/rules/new.md"],
    });
    expect(describeCompileOutcome(outcome).join("\n")).toContain("left uncommitted: CLAUDE.md");
  });

  test.each<[string, ProcessResult]>([
    ["fails", { ...ENDED, status: 3, stderr: COMPILE_ERROR }],
    [
      "exceeds the limit",
      { ...ENDED, status: null, error: Object.assign(new Error("late"), { code: "ETIMEDOUT" }) },
    ],
  ])("a compile that %s is a warning with the manual command", async (_name, ended) => {
    const { deps: given } = deps(ended);
    const outcome = await compileCheckout(ROOT, given);
    expect(outcome.status).toBe("failed");
    expect(outcome.warning).toContain("may be out of date");
    expect(outcome.warning).toContain(MANUAL_COMPILE_COMMAND);
    expect(describeCompileOutcome(outcome)).toEqual([`Warning: ${outcome.warning}`]);
  });

  test("a compile step that throws becomes the same warning", async () => {
    const outcome = await compileWithoutThrowing(ROOT, async () => {
      throw new Error(COMPILE_ERROR);
    });
    expect(outcome.status).toBe("failed");
    expect(outcome.warning).toContain(MANUAL_COMPILE_COMMAND);
    expect(outcome.warning).toContain(COMPILE_ERROR);
  });

  test("a hook compiled first: with the workspace from before it, the files are still named", async () => {
    // The explicit compile changes nothing any more, and git is read only once, afterwards.
    const { calls, deps: given } = deps(ENDED, [" M CLAUDE.md\0"]);
    const outcome = await compileCheckout(ROOT, { ...given, baseline: new Map() });
    expect(outcome).toEqual({ status: "compiled", changedFiles: ["CLAUDE.md"] });
    expect(calls.filter((call) => call.startsWith("git "))).toHaveLength(1);
  });

  test("a file that was modified before and is written differently by the compile is named", async () => {
    const contents: Record<string, string> = { ...MINSKY_CHECKOUT, "CLAUDE.md": "edited by hand" };
    const start: StartProcess = async (command) => {
      if (command === "git") return { ...ENDED, stdout: " M CLAUDE.md\0 M mine.ts\0" };
      contents["CLAUDE.md"] = "generated";
      return ENDED;
    };
    const outcome = await compileCheckout(ROOT, { start, files: files(contents) });
    expect(outcome).toEqual({ status: "compiled", changedFiles: ["CLAUDE.md"] });
  });

  test.each<[string, ProcessResult]>([
    ["fails", { ...ENDED, status: 128 }],
    ["lists more than is kept", { ...ENDED, stdout: " M a.md\0", outputTruncated: true }],
  ])("when git status %s, the changed files are unknown, not none", async (_name, status) => {
    const start: StartProcess = async (command) => (command === "git" ? status : ENDED);
    const outcome = await compileCheckout(ROOT, { start, files: files(MINSKY_CHECKOUT) });
    expect(outcome).toEqual({ status: "compiled", changedFilesUnknown: CHANGED_FILES_UNKNOWN });
    expect(describeCompileOutcome(outcome).join("\n")).toContain("unknown");
  });

  test("a baseline that could not be read makes the changed files unknown as well", async () => {
    const { deps: given } = deps(ENDED, [" M CLAUDE.md\0"]);
    const outcome = await compileCheckout(ROOT, { ...given, baseline: null });
    expect(outcome.changedFiles).toBeUndefined();
    expect(outcome.changedFilesUnknown).toBe(CHANGED_FILES_UNKNOWN);
  });

  test("files an earlier compile of the operation changed are added to the outcome", () => {
    const compiled = { status: "compiled" as const, changedFiles: ["b.md"] };
    expect(withEarlierChanges(compiled, ["a.md", "b.md"])).toEqual({
      status: "compiled",
      changedFiles: ["a.md", "b.md"],
    });
    expect(withEarlierChanges(compiled, null)).toEqual({
      status: "compiled",
      changedFilesUnknown: CHANGED_FILES_UNKNOWN,
    });
    const failed = { status: "failed" as const, warning: "w" };
    expect(withEarlierChanges(failed, ["a.md"])).toEqual(failed);
  });

  test("an error that replaces the result gets what needs saying, and stays the error", () => {
    const error = new Error("the push failed");
    addCompileOutcomeToError(error, { status: "compiled", changedFiles: [] });
    expect(error.message).toBe("the push failed");
    addCompileOutcomeToError(error, { status: "compiled", changedFiles: ["CLAUDE.md"] });
    expect(error.message).toStartWith("the push failed\n\n");
    expect(error.message).toContain("left uncommitted: CLAUDE.md");
  });

  test("the outcome can be read back from the error, also through an error made from it", () => {
    const nothingToSay = { status: "compiled" as const, changedFiles: [] };
    const error = new Error("the push failed");
    addCompileOutcomeToError(error, nothingToSay);
    expect(compileOutcomeOfError(error)).toEqual(nothingToSay);
    expect(compileOutcomeOfError(new Error("wrapped", { cause: error }))).toEqual(nothingToSay);
  });

  test("an error that was given no outcome has none, also when its causes form a circle", () => {
    const error = new Error("the push failed");
    addCompileOutcomeToError(error, undefined);
    error.cause = new Error("the reason", { cause: error });
    expect(compileOutcomeOfError(error)).toBeUndefined();
    expect(compileOutcomeOfError("not an error")).toBeUndefined();
  });
});

describe("the limit of a compile in a session operation", () => {
  const source = (path: string) => String(readFileSync(join(REPO, path)));
  const declared = (path: string, pattern: RegExp) =>
    Number(pattern.exec(source(path))?.[1]?.replaceAll("_", ""));

  test("is a fifth of what the tightest caller leaves of the transport's limit on silence", () => {
    const shim = "src/mcp/shim/client.ts";
    const longestWait = declared(shim, /export const MAX_TOOL_WAIT_SECONDS = ([\d_]+);/);
    const margin = declared(shim, /export const REQUEST_TIMEOUT_MARGIN_SECONDS = ([\d_]+);/);
    const silenceLimitMs = (longestWait + margin) * 1000;
    expect(silenceLimitMs).toBe(1_920_000);
    expect(source("packages/domain/src/utils/package-manager.ts")).toContain(
      "const INSTALL_TIMEOUT_MS = 10 * 60 * 1_000;"
    );
    const installMs = 10 * 60 * 1_000;

    const leftByCommit =
      silenceLimitMs - DEFAULT_COMMIT_PHASE_TIMEOUT_MS - DEFAULT_PUSH_PHASE_TIMEOUT_MS;
    const leftByUpdate = silenceLimitMs - DEFAULT_PUSH_PHASE_TIMEOUT_MS - installMs;
    const leftByStart = silenceLimitMs - installMs;

    expect(Math.min(leftByCommit, leftByUpdate, leftByStart)).toBe(leftByCommit);
    expect(SESSION_COMPILE_LIMIT_MS).toBe(leftByCommit / 5);
    expect(SESSION_COMPILE_LIMIT_MS).toBeLessThan(leftByUpdate);
  });
});

describe("a checkout whose packages are not installed", () => {
  const DECLARES = JSON.stringify({
    name: MINSKY_PACKAGE_NAME,
    dependencies: { "made-up-package": "1.0.0" },
  });
  const uninstalled = { ...MINSKY_CHECKOUT, "package.json": DECLARES };

  /** The same files, with a folder that exists at the absolute path `folder`. */
  const withFolder = (folder: string): CheckoutFiles => {
    const made = files(uninstalled);
    return { ...made, exists: (path) => path === folder || made.exists(path) };
  };

  test("is one that declares packages and has no node_modules, in itself or above", () => {
    expect(packagesNotInstalled(ROOT, files(uninstalled))).toBe(true);
    expect(packagesNotInstalled(ROOT, withFolder(join(ROOT, "node_modules")))).toBe(false);
    // A worktree inside an installed checkout resolves the packages of the folder above.
    expect(packagesNotInstalled(ROOT, withFolder("/made-up/node_modules"))).toBe(false);
  });

  test.each<[string, Record<string, string>]>([
    ["no package.json", {}],
    ["a package.json that is not JSON", { "package.json": "{" }],
    ["no declared package", MINSKY_CHECKOUT],
  ])("is not one with %s", (_name, contents) => {
    expect(packagesNotInstalled(ROOT, files(contents))).toBe(false);
  });

  test("starts no process in either form, and says to install", async () => {
    const started: string[] = [];
    const run: RunProcess = (command) => {
      started.push(command);
      return ENDED;
    };
    const expected = { ok: false, notInstalled: true, detail: PACKAGES_NOT_INSTALLED };

    expect(compileOutputs(ROOT, 7_000, run, reportsWith(null), files(uninstalled))).toEqual(
      expected
    );
    expect(
      await startCompileOutputs(
        ROOT,
        7_000,
        async (...call) => run(...call),
        reportsWith(null),
        files(uninstalled)
      )
    ).toEqual(expected);
    expect(started).toEqual([]);
    expect(PACKAGES_NOT_INSTALLED).toContain("bun install");
  });

  test("the native manifest is embedded, but an explicit checkout still needs packages", () => {
    // A compiled Bun executable has Minsky's package.json and no node_modules directory.
    const manifestOnly: CheckoutFiles = {
      read: (path) => {
        expect(path).toBe(join(CODE_ROOT, "package.json"));
        return DECLARES;
      },
      exists: () => false,
    };
    // The module is also used by hooks before install. Use Bun's built-in runtime fact.
    const hasEmbeddedFiles = true;
    expect(codeCheckoutNotInstalled(undefined, manifestOnly)).toBe(true);
    expect(codeCheckoutNotInstalled(undefined, manifestOnly, hasEmbeddedFiles)).toBe(false);
    expect(codeCheckoutNotInstalled(ROOT, files(uninstalled), hasEmbeddedFiles)).toBe(true);
    expect(packagesNotInstalled(ROOT, files(uninstalled))).toBe(true);
  });

  test("the running command line asks about the folder of Minsky's own package", async () => {
    const manifest = (await Bun.file(join(CODE_ROOT, "package.json")).json()) as { name: string };
    expect(manifest.name).toBe(MINSKY_PACKAGE_NAME);
    expect(codeCheckoutNotInstalled(ROOT, files(uninstalled))).toBe(true);
    // A bundled command line runs from a folder of some other package, or of none.
    const other = JSON.stringify({ name: "made-up", dependencies: { "made-up-package": "1.0.0" } });
    expect(codeCheckoutNotInstalled(ROOT, files({ "package.json": other }))).toBe(false);
    expect(codeCheckoutNotInstalled(ROOT, files({}))).toBe(false);
  });

  test.each<[string, string, boolean]>([
    ["a changed rule source", " M .minsky/rules/made-up.mdc\0", true],
    ["a new skill source", "?? .minsky/skills/made-up/skill.ts\0", true],
    ["only other changes", " M mine.ts\0 M .minsky/config.yaml\0", false],
  ])("a session operation with %s says whether the outputs match", async (_n, status, said) => {
    const { start } = scripted(ENDED, [status]);
    const outcome = await compileCheckout(ROOT, { start, files: files(uninstalled) });
    expect(outcome.warning?.includes(UNCOMPILED_SOURCES_CHANGED)).toBe(said);
    expect(outcome.warning).toContain("may be out of date");
    expect(outcome.status).toBe("skipped");
  });

  test("a session operation skips its compile and shows why", async () => {
    const { calls, start } = scripted(ENDED);
    const outcome = await compileCheckout(ROOT, { start, files: files(uninstalled) });

    expect(outcome).toEqual({
      status: "skipped",
      reason: PACKAGES_NOT_INSTALLED,
      warning: PACKAGES_NOT_INSTALLED,
    });
    expect(calls.filter((call) => call.startsWith("bun "))).toEqual([]);
    expect(describeCompileOutcome(outcome)).toEqual([`Warning: ${PACKAGES_NOT_INSTALLED}`]);
  });
});
