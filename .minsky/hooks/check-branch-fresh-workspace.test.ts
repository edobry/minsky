// Which folder the branch-freshness hook judges and may merge into (mt#6347): the workspace that the
// call names, never the folder the shell happens to stand in. Runs the hook as Claude Code does, one
// process per call, against throwaway repositories.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
/* eslint-disable custom/no-real-fs-in-tests -- the hook runs real git in real folders, and what
   must be shown is that a folder on disk did not change */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const HOOK = join(import.meta.dir, "check-branch-fresh.ts");
const COMMIT = "mcp__minsky__session_commit";
const PR_CREATE = "mcp__minsky__session_pr_create";
const PR_EDIT = "mcp__minsky__session_pr_edit";
const SHARED = "shared.txt";
const NOT_CHECKED = "Branch freshness was NOT checked";
const SHELL_WS = "shell-workspace";
const NAMED_WS = "named-workspace";
const TASK = "mt#4242";
const TIMEOUT = 30_000;
const MARKER = join(".git", ".minsky-freshness-sha");

const LINES = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
const withLine = (n: number, text: string): string =>
  `${LINES.map((line, i) => (i === n - 1 ? text : line)).join("\n")}\n`;

let base: string;
/** Holds `fresh` and `behind`; every test copies what it needs. */
let templates: string;
let root: string;
let sessions: string;
let bin: string;

/** The caller's environment without git's own variables, which a commit hook sets. */
function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("GIT_")) env[name] = value;
  }
  delete env["MINSKY_SKIP_FRESHNESS"];
  return {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
}

function git(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", ...args], {
    cwd,
    env: cleanEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

/** A workspace on a pushed branch. If `behind`, main has a newer commit on another line of the file. */
function buildTemplate(name: string, behind: boolean): void {
  const origin = join(templates, `${name}.git`);
  const dir = join(templates, name);
  mkdirSync(origin, { recursive: true });
  mkdirSync(dir);
  git(origin, "init", "--quiet", "--bare");
  git(dir, "init", "--quiet");
  git(dir, "remote", "add", "origin", origin);
  const commit = (text: string, message: string): void => {
    writeFileSync(join(dir, SHARED), text);
    git(dir, "add", SHARED);
    git(dir, "commit", "--quiet", "-m", message);
  };
  git(dir, "checkout", "--quiet", "-b", "main");
  commit(withLine(1, "line 1"), "base");
  git(dir, "push", "--quiet", "origin", "main");
  git(dir, "checkout", "--quiet", "-b", "task/mt-1");
  commit(withLine(1, "changed by the branch"), "branch work");
  git(dir, "push", "--quiet", "origin", "task/mt-1");
  if (!behind) return;
  git(dir, "checkout", "--quiet", "main");
  commit(withLine(20, "changed on main"), "newer on main");
  git(dir, "push", "--quiet", "origin", "main");
  git(dir, "checkout", "--quiet", "task/mt-1");
}

function workspace(name: string, state: "fresh" | "behind"): string {
  const dir = join(sessions, name);
  cpSync(join(templates, state), dir, { recursive: true });
  return dir;
}

/** A tree with changes is never merged into, so an overlap there is always held back. */
function leaveUncommittedEdit(dir: string): void {
  writeFileSync(join(dir, SHARED), withLine(2, "not committed yet"));
}

/** Every file under `dir`, the `.git` folder included, with its content. */
function everyFile(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true })) {
    const path = join(dir, String(entry));
    if (statSync(path).isFile()) {
      files[relative(dir, path)] = readFileSync(path).toString("base64");
    }
  }
  return files;
}

/** HEAD, index and working files, for a folder in which a `git fetch` is allowed. */
function headIndexFiles(dir: string): unknown {
  const files = Object.entries(everyFile(dir)).filter(([path]) => !path.startsWith(".git"));
  return { head: git(dir, "rev-parse", "HEAD"), index: git(dir, "ls-files", "--stage"), files };
}

/** Put a `minsky` first on the PATH that runs `body`. Its arguments go to `lookups`. */
function stubMinsky(body: string): void {
  const log = join(root, "lookups");
  writeFileSync(join(bin, "minsky"), `#!/bin/sh\necho "$*" >> '${log}'\n${body}\n`, {
    mode: 0o755,
  });
}

/** What `minsky session list --task` prints for these workspaces. */
function listAnswer(...sessionIds: string[]): string {
  return JSON.stringify({
    success: true,
    sessions: sessionIds.map((sessionId) => ({ sessionId })),
  });
}

function lookups(): string {
  const log = join(root, "lookups");
  return existsSync(log) ? readFileSync(log, "utf8") : "";
}

interface HookRun {
  exitCode: number;
  stdout: string;
  decision?: string;
  text: string;
}

function runHookRaw(stdin: string): HookRun {
  const run = Bun.spawnSync([process.execPath, HOOK], {
    // bun-types gives spawnSync no way to take bytes; bun does.
    stdin: new TextEncoder().encode(stdin) as unknown as "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...cleanEnv(),
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      MINSKY_STATE_DIR: root,
      CLAUDE_PROJECT_DIR: join(import.meta.dir, "../.."),
    },
  });
  const stdout = run.stdout.toString();
  const output = stdout ? JSON.parse(stdout).hookSpecificOutput : {};
  return {
    exitCode: run.exitCode,
    stdout,
    decision: output.permissionDecision,
    text: output.permissionDecisionReason ?? output.additionalContext ?? "",
  };
}

function runHook(cwd: string, toolInput: unknown, toolName = COMMIT): HookRun {
  return runHookRaw(
    JSON.stringify({ session_id: "chat", cwd, tool_name: toolName, tool_input: toolInput })
  );
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "minsky-fresh-workspace-"));
  templates = join(base, "templates");
  mkdirSync(templates);
  buildTemplate("fresh", false);
  buildTemplate("behind", true);
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

beforeEach(() => {
  root = mkdtempSync(join(base, "case-"));
  sessions = join(root, "sessions");
  bin = join(root, "bin");
  mkdirSync(sessions);
  mkdirSync(bin);
  stubMinsky("echo 'Not found' >&2; exit 1");
});

describe("AT1: the named workspace is behind, the shell's folder is fresh", () => {
  for (const tool of [COMMIT, PR_CREATE, PR_EDIT]) {
    test(
      `${tool} is held back`,
      () => {
        const shell = workspace(SHELL_WS, "fresh");
        const named = workspace(NAMED_WS, "behind");
        leaveUncommittedEdit(named);
        const before = everyFile(shell);

        const run = runHook(shell, { sessionId: NAMED_WS }, tool);

        expect(run.decision).toBe("deny");
        expect(run.text).toContain(SHARED);
        expect(run.text).toContain(named);
        expect(everyFile(shell)).toEqual(before);
      },
      TIMEOUT
    );
  }

  test(
    "also when the shell stands in a checkout of main",
    () => {
      const shell = workspace("main-checkout", "behind");
      git(shell, "checkout", "--quiet", "main");
      const named = workspace(NAMED_WS, "behind");
      leaveUncommittedEdit(named);
      const before = everyFile(shell);

      expect(runHook(shell, { sessionId: NAMED_WS }).decision).toBe("deny");
      expect(everyFile(shell)).toEqual(before);
    },
    TIMEOUT
  );
});

describe("AT2: the named workspace is fresh, the shell's folder is behind", () => {
  test(
    "the call passes and nothing in the shell's folder changes",
    () => {
      const shell = workspace(SHELL_WS, "behind");
      const named = workspace(NAMED_WS, "fresh");
      const before = everyFile(shell);

      const run = runHook(shell, { sessionId: NAMED_WS });

      expect(run).toMatchObject({ exitCode: 0, stdout: "" });
      expect(everyFile(shell)).toEqual(before);
      // session_commit reads this file in the workspace it commits.
      expect(existsSync(join(named, MARKER))).toBe(true);
    },
    TIMEOUT
  );

  test(
    "the automatic merge goes into the named workspace only",
    () => {
      const shell = workspace(SHELL_WS, "behind");
      const named = workspace(NAMED_WS, "behind");
      const before = everyFile(shell);

      const run = runHook(shell, { sessionId: NAMED_WS });

      expect(run.decision).toBeUndefined();
      expect(run.text).toContain("auto-merged 1 commit(s)");
      expect(readFileSync(join(named, SHARED), "utf8")).toContain("changed on main");
      expect(everyFile(shell)).toEqual(before);
    },
    TIMEOUT
  );
});

describe("AT3: the workspace cannot be found", () => {
  const cases: { name: string; input: unknown; stub?: string; detail: string }[] = [
    { name: "unknown id", input: { sessionId: "no-such" }, detail: '`sessionId` "no-such"' },
    { name: "unknown task", input: { task: TASK }, detail: `\`task\` "${TASK}"` },
    {
      name: "a path instead of an id",
      input: { sessionId: `../sessions/${SHELL_WS}` },
      detail: "not the form of an id",
    },
    {
      name: "text that reads as an option",
      input: { task: "--repo=/tmp" },
      detail: "not the form of an id",
    },
    { name: "an id that is not text", input: { sessionId: 7 }, detail: "`sessionId`" },
    {
      name: "a lookup that takes too long",
      input: { task: TASK },
      stub: "exec sleep 20",
      // The hook's 15 s cap: 9000 ms overall minus four git probes of 1530 ms.
      detail: "took longer than 2880 ms",
    },
    {
      name: "a lookup that answers with no folder",
      input: { task: TASK },
      stub: "echo '{}'",
      detail: "named no repository",
    },
    {
      name: "a lookup that answers with a folder that is gone",
      input: { task: TASK },
      stub: `echo '${listAnswer("gone")}'`,
      detail: "named no repository",
    },
    {
      name: "a task without a workspace",
      input: { task: TASK },
      stub: `echo '${listAnswer()}'`,
      detail: "no workspace was found",
    },
  ];
  for (const { name, input, stub, detail } of cases) {
    test(
      name,
      () => {
        const shell = workspace(SHELL_WS, "behind");
        const other = workspace("other-workspace", "behind");
        if (stub) stubMinsky(stub);
        const before = [everyFile(shell), everyFile(other)];

        const run = runHook(shell, input);

        expect(run.exitCode).toBe(0);
        expect(run.decision).toBeUndefined();
        expect(run.text).toContain(NOT_CHECKED);
        expect(run.text).toContain(detail);
        expect(run.text).toContain("Nothing was merged");
        expect([everyFile(shell), everyFile(other)]).toEqual(before);
      },
      TIMEOUT
    );
  }

  for (const tool of [COMMIT, PR_CREATE, PR_EDIT]) {
    test(
      `a task with two workspaces changes neither: ${tool}`,
      () => {
        const shell = workspace(SHELL_WS, "fresh");
        // Both are clean and behind with an overlap, so either would be merged into if picked.
        const first = workspace("first-of-two", "behind");
        const second = workspace("second-of-two", "behind");
        // `session dir` answers too, with one of them, as the real command does.
        stubMinsky(
          [
            `case "$2" in`,
            `  dir) echo '{"directory":"${first}"}' ;;`,
            `  list) echo '${listAnswer("first-of-two", "second-of-two")}' ;;`,
            `esac`,
          ].join("\n")
        );
        const before = [everyFile(first), everyFile(second), everyFile(shell)];

        const run = runHook(shell, { task: TASK }, tool);

        expect(run.exitCode).toBe(0);
        expect(run.decision).toBeUndefined();
        expect(run.text).toContain(NOT_CHECKED);
        expect(run.text).toContain("2 workspaces exist for this task");
        expect([everyFile(first), everyFile(second), everyFile(shell)]).toEqual(before);
      },
      TIMEOUT
    );
  }

  test(
    "a folder inside the sessions folder that is no repository does not lead to a parent one",
    () => {
      const shell = workspace(SHELL_WS, "behind");
      mkdirSync(join(sessions, "emptied"));
      git(root, "init", "--quiet");
      const before = everyFile(shell);

      expect(runHook(shell, { sessionId: "emptied" }).text).toContain(NOT_CHECKED);
      expect(everyFile(shell)).toEqual(before);
    },
    TIMEOUT
  );
});

describe("how a call names its workspace", () => {
  // A second of sleep: a slow lookup that succeeds still gets a real comparison.
  for (const [name, input, expected, pause] of [
    ["a task", { task: TASK }, `session list --json --task ${TASK}`, ""],
    ["a slow task", { task: TASK }, `session list --json --task ${TASK}`, "sleep 1\n"],
    ["a short id", { sessionId: "ws#12" }, "session dir --json ws#12", ""],
  ] as const) {
    test(
      `${name} is looked up`,
      () => {
        const shell = workspace(SHELL_WS, "fresh");
        const named = workspace(NAMED_WS, "behind");
        leaveUncommittedEdit(named);
        const answer =
          "task" in input ? listAnswer(NAMED_WS) : JSON.stringify({ directory: named });
        stubMinsky(`${pause}echo '${answer}'`);

        expect(runHook(shell, input).decision).toBe("deny");
        expect(lookups()).toContain(expected);
      },
      TIMEOUT
    );
  }

  test(
    "a full id needs no lookup, and goes before a task, as in the tools",
    () => {
      const shell = workspace(SHELL_WS, "behind");
      workspace(NAMED_WS, "fresh");

      expect(runHook(shell, { sessionId: NAMED_WS, task: TASK }).stdout).toBe("");
      expect(lookups()).toBe("");
    },
    TIMEOUT
  );
});

describe("a call that names no workspace", () => {
  for (const input of [{}, { sessionId: "" }, undefined]) {
    test(
      `the shell's folder is checked but never merged into: ${JSON.stringify(input)}`,
      () => {
        const shell = workspace(SHELL_WS, "behind");
        const before = headIndexFiles(shell);

        const run = runHook(shell, input);

        expect(run.decision).toBe("deny");
        expect(run.text).toContain("names no workspace");
        expect(headIndexFiles(shell)).toEqual(before);
      },
      TIMEOUT
    );
  }

  test(
    "a plain shell command is not this hook's business",
    () => {
      const shell = workspace(SHELL_WS, "behind");
      const before = everyFile(shell);

      const run = runHook(shell, { command: "ls" }, "Bash");

      expect(run).toMatchObject({ exitCode: 0, stdout: "" });
      expect(everyFile(shell)).toEqual(before);
    },
    TIMEOUT
  );
});

test(
  "input that is not JSON ends the hook with an error and no decision, so the call goes on",
  () => {
    const run = runHookRaw("{not json");
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
  },
  TIMEOUT
);
