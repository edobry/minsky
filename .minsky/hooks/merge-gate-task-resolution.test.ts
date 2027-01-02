#!/usr/bin/env bun
/**
 * Tests for `.minsky/hooks/merge-gate-task-resolution.ts` — mt#3355.
 *
 * Two layers, deliberately:
 *
 *   1. UNIT — the resolver and the fire-log context plumbing, using the in-memory fs +
 *      injected-exit fixtures established by `merge-gate-fire-log.test.ts` (mt#3630
 *      replaced this layer's `process.exit` spy with an injected impl).
 *   2. SUBPROCESS — each gate executed as its own process, fed a real `ToolHookInput` on
 *      stdin, against a real throwaway git repository. mt#3355's Acceptance Tests 1 and 2
 *      require this explicitly ("verified by executing the hook and observing output, not by
 *      reading the code"), and it is the only layer that can catch the defect this task
 *      fixes: the bug was never in a pure function, it was in which branch the top-level
 *      entrypoint took. Same rationale, and the same scratch-repo-with-no-origin trick, as
 *      the sibling `merge-gates-git-path-regression.test.ts` (mt#2810) — no `origin` remote
 *      means `deriveRepoFromGit` fails fast with no network call, while the code path under
 *      test still runs for real.
 *
 * **Captured, not authored (mem#705).** The `tool_input` shapes come from
 * `fixtures/session-pr-merge-payloads.json`, whose provenance block records that its
 * structure was copied from real `session_pr_merge` returns. mt#3066's verification script
 * authored its own payload shape to match the reader it was testing, and passed while
 * production skipped every merge; a hand-written fixture tests the reader against itself.
 *
 * **Fire-log hygiene (mt#3355 AT5).** Every subprocess runs with `MINSKY_STATE_DIR` pointed
 * at a temp directory, so nothing here appends to the real
 * `~/.local/state/minsky/fire-log.jsonl`. That log is the measurement corpus this task exists
 * to make trustworthy — it already carries one synthetic `sessionId: "probe"` record from
 * this task's own authoring-time control, and these tests must not add more.
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- real-subprocess integration test by design (see module comment): the spawned gate processes read a real git repo and write a real fire log, neither of which a mock fs can provide. Same justification as merge-gates-git-path-regression.test.ts.
import {
  cpSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  lstatSync,
  readdirSync,
  symlinkSync,
} from "node:fs";
// eslint-disable-next-line custom/no-real-fs-in-tests -- same justification: a real OS temp dir, not a mock path, is required for the real subprocess spawns below
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveMergeGateTaskId,
  taskIdForAdvice,
  unresolvedTaskWarning,
} from "./merge-gate-task-resolution";
import {
  makeMergeGateDecider,
  dispatchMergeGateDecision,
  type MergeGateDecider,
  type MergeGateFireLogContext,
} from "./merge-gate-fire-log";
import {
  readFireLogEntries,
  type FireLogDecision,
  type FireLogEntry,
  type FireLogFsDeps,
  type FireLogRecordOptions,
} from "./fire-log";
import type { ToolHookInput } from "./types";
import { makeStandInCli } from "./test-support/stand-in-cli";
import {
  privateHomeEnvironment,
  TRANSPILER_CACHE_OFF,
} from "../../src/utils/test-utils/private-home";

// ---------------------------------------------------------------------------
// Shared constants (custom/no-magic-string-duplication)
// ---------------------------------------------------------------------------

const HOOKS_DIR = import.meta.dir;
const SESSION_PR_MERGE_TOOL = "mcp__minsky__session_pr_merge";
const REVIEW_GATE = "require-review-before-merge";
const EVIDENCE_GATE = "require-execution-evidence-before-merge";
const OOB_GATE = "block-out-of-band-merge";
const GROWTH_GATE = "require-growth-justification-before-merge";
const LOG_PATH = "/fake/state/fire-log.jsonl";

/** The load-bearing phrase in `unresolvedTaskWarning` — a non-evaluation must not read as a pass. */
const DID_NOT_EVALUATE = "did NOT evaluate";

const WORKSPACE_SOURCE = "session-workspace-branch";
const CODEX_BRANCH = "codex/mt-5717-reviewer-polling";
const CODEX_TASK_ID = "mt#5717";
const TASK_BRANCH = "task/mt-9999";
const EXPECTED_BRANCH_TASK_ID = "mt#9999";
/** The task whose workspace the shell happens to stand in, when the call names another one. */
const SHELL_BRANCH = "task/mt-1";
const SHELL_TASK_ID = "mt#1";
const FIXTURE_REMOTE = "https://github.com/example/fixture.git";
const OTHER_REMOTE = "https://github.com/example/other.git";

/** The env var `sessionsRoot()` reads first — pinned per-test so the real state dir is never touched. */
const STATE_DIR_ENV = "MINSKY_STATE_DIR";
/** The remaining two sources `sessionsRoot()` falls through to, in order. */
const XDG_STATE_HOME_ENV = "XDG_STATE_HOME";
const HOME_ENV = "HOME";

// ---------------------------------------------------------------------------
// Captured payload fixture (provenance lives in the JSON itself)
// ---------------------------------------------------------------------------

interface CapturedPayloads {
  taskInvoked: { toolName: string; toolInput: Record<string, unknown> };
  sessionIdInvoked: { toolName: string; toolInput: Record<string, unknown> };
}

const CAPTURED: CapturedPayloads = JSON.parse(
  // eslint-disable-next-line custom/no-real-fs-in-tests -- the captured-payload fixture is a real checked-in file; reading a mock of it would defeat the entire point of capturing it (mem#705)
  readFileSync(join(HOOKS_DIR, "fixtures", "session-pr-merge-payloads.json"), "utf-8")
) as CapturedPayloads;

const CAPTURED_SESSION_ID = CAPTURED.sessionIdInvoked.toolInput["sessionId"] as string;

/** Build a `ToolHookInput` around a captured `tool_input`, varying only `cwd`. */
function hookInput(toolInput: Record<string, unknown>, cwd: string): ToolHookInput {
  return {
    session_id: "00000000-0000-4000-8000-00000000000a",
    tool_name: SESSION_PR_MERGE_TOOL,
    tool_input: toolInput,
    cwd,
  } as ToolHookInput;
}

// ---------------------------------------------------------------------------
// Throwaway git repositories — a real `git rev-parse`, not a stubbed branch name
// ---------------------------------------------------------------------------

let taskBranchRepo: string;
let shellRepo: string;
let templateRoot: string;
const workspaceTemplates = new Map<string, string>();
let mainBranchRepo: string;
let nonGitDir: string;
/** A fake `MINSKY_STATE_DIR` whose `sessions/<CAPTURED sessionId>` is a task-branch repo. */
let stateDirWithSession: string;
/** A fake `MINSKY_STATE_DIR` containing no session workspaces at all. */
let emptyStateDir: string;

/**
 * Bun's `spawnSync` TYPES pin `stdin` to `"ignore"` (bun.d.ts fixes the `In`
 * type parameter), even though the runtime accepts a data stdin — which is what
 * these gate subprocesses are fed. The cast is the narrowest way to say "the
 * runtime supports this and the types do not"; it is confined to this helper so
 * no call site repeats it. mt#2900.
 */
function stdinData(text: string): "ignore" {
  return new TextEncoder().encode(text) as unknown as "ignore";
}

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
  }
}

function gitOut(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe", stdout: "pipe" });
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
  }
  return r.stdout.toString().trim();
}

/** Create a throwaway repo on `branch` with one empty commit and no origin unless one is given. */
function initRepo(branch: string, origin?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "mt3355-"));
  git(dir, "init", "-q", "-b", branch);
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  if (origin) git(dir, "remote", "add", "origin", origin);
  return dir;
}

/**
 * A stand-in for `src/cli.ts compile --target claude.md --output <file>`, as the growth gate
 * starts it in a folder that holds one commit's rule sources: the written file is the rule text,
 * the report names no left-out source, and a rule text that says OVERSIZED is over the ceiling.
 */
const STAND_IN_COMPILER = [
  'import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";',
  'const out = process.argv[process.argv.indexOf("--output") + 1];',
  'const dir = ".minsky/rules";',
  "const names = existsSync(dir) ? readdirSync(dir).sort() : [];",
  'const text = names.map((name) => readFileSync(dir + "/" + name, "utf-8")).join("");',
  "writeFileSync(out, text);",
  "writeFileSync(process.env.COMPILE_REPORT_FILE, JSON.stringify({ skippedSources: [] }));",
  'const perRuleViolations = text.includes("OVERSIZED") ? [{ id: "fixture", size: 16000 }] : [];',
  "console.log(JSON.stringify({ perRuleViolations }));",
].join("\n");

const FIXTURE_RULE = join(".minsky", "rules", "fixture.mdc");
const BASE_RULE_TEXT = "x".repeat(1000);
const OVERSIZED_RULE_TEXT = `OVERSIZED${"x".repeat(991)}`;

function commitRule(dir: string, text: string, tag: string): void {
  // eslint-disable-next-line custom/no-real-fs-in-tests -- a real repository: the gate exports this commit with git
  mkdirSync(join(dir, ".minsky", "rules"), { recursive: true });
  // eslint-disable-next-line custom/no-real-fs-in-tests -- same justification
  writeFileSync(join(dir, FIXTURE_RULE), text);
  git(dir, "add", FIXTURE_RULE);
  git(dir, "commit", "-q", "-m", tag);
  git(dir, "tag", tag);
}

/**
 * Give `dir` the commits the forge fixture names, as tags, so the growth gate can measure them:
 * `base0000` (the merge-base, 1,000 bytes of rule), `cccc3333` (pull request 3, the same size)
 * and `bbbb2222` (pull request 2, 8,000 bytes more).
 */
function addMeasuredCommits(
  dir: string,
  options: { compiler?: boolean; rule3?: string } = {}
): void {
  if (options.compiler !== false) {
    // eslint-disable-next-line custom/no-real-fs-in-tests -- a real file: the gate runs it as a process
    mkdirSync(join(dir, "src"), { recursive: true });
    // eslint-disable-next-line custom/no-real-fs-in-tests -- same justification
    writeFileSync(join(dir, "src", "cli.ts"), STAND_IN_COMPILER);
    git(dir, "add", "src/cli.ts");
    git(dir, "commit", "-q", "-m", "compiler");
  }
  commitRule(dir, BASE_RULE_TEXT, "base0000");
  commitRule(dir, options.rule3 ?? "y".repeat(1000), "cccc3333");
  commitRule(dir, "x".repeat(9000), "bbbb2222");
}

beforeAll(() => {
  taskBranchRepo = initRepo(TASK_BRANCH);
  shellRepo = initRepo(SHELL_BRANCH, FIXTURE_REMOTE);
  addMeasuredCommits(shellRepo);
  templateRoot = mkdtempSync(join(tmpdir(), "mt3355-templates-"));
  mainBranchRepo = initRepo("main");

  nonGitDir = mkdtempSync(join(tmpdir(), "mt3355-nogit-"));

  // mt#3380: the `sessionId` channel resolves `<state>/sessions/<id>`, so the fixture must be
  // a REAL repo at exactly that path — the same `git rev-parse` the cwd fallback runs.
  stateDirWithSession = mkdtempSync(join(tmpdir(), "mt3380-state-"));
  const sessionWorkspace = join(stateDirWithSession, "sessions", CAPTURED_SESSION_ID);
  // eslint-disable-next-line custom/no-real-fs-in-tests -- a real dir is the point: the channel reads a real branch
  mkdirSync(sessionWorkspace, { recursive: true });
  git(sessionWorkspace, "init", "-q", "-b", TASK_BRANCH);
  git(sessionWorkspace, "config", "user.email", "test@example.com");
  git(sessionWorkspace, "config", "user.name", "Test");
  git(sessionWorkspace, "commit", "-q", "--allow-empty", "-m", "init");

  emptyStateDir = mkdtempSync(join(tmpdir(), "mt3380-empty-"));
});

afterAll(() => {
  for (const d of [
    taskBranchRepo,
    shellRepo,
    templateRoot,
    mainBranchRepo,
    nonGitDir,
    stateDirWithSession,
    emptyStateDir,
  ]) {
    // eslint-disable-next-line custom/no-real-fs-in-tests -- cleanup of the real dirs created above
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

/** Run `fn` with `MINSKY_STATE_DIR` pinned, restoring the ambient value afterwards. */
function withStateDir<T>(stateDir: string, fn: () => T): T {
  const previous = process.env[STATE_DIR_ENV];
  process.env[STATE_DIR_ENV] = stateDir;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env[STATE_DIR_ENV];
    else process.env[STATE_DIR_ENV] = previous;
  }
}

// ---------------------------------------------------------------------------
// Unit — resolveMergeGateTaskId
// ---------------------------------------------------------------------------

describe("resolveMergeGateTaskId", () => {
  test("prefers tool_input.task and reports source 'tool_input'", () => {
    const result = resolveMergeGateTaskId(
      hookInput(CAPTURED.taskInvoked.toolInput, mainBranchRepo)
    );
    expect(result.source).toBe("tool_input");
    expect(result.taskId).toBe("mt#0000");
  });

  test("reads a task in every spelling as the same task and branch", () => {
    for (const task of ["mt#2", "2", "#2", "MT#2", "mt-2", "mt2"]) {
      expect(resolveMergeGateTaskId(hookInput({ task }, shellRepo))).toMatchObject({
        taskId: "mt#2",
        source: "tool_input",
        headBranch: "task/mt-2",
      });
    }
  });

  test("falls back to the task/mt-<id> branch when the call names nothing", () => {
    const result = resolveMergeGateTaskId(hookInput({}, taskBranchRepo));
    expect(result).toMatchObject({
      taskId: EXPECTED_BRANCH_TASK_ID,
      source: "branch-fallback",
      headBranch: TASK_BRANCH,
    });
  });

  test("reports 'unresolved' when tool_input.task is absent, cwd is on main, and no session workspace exists", () => {
    const result = withStateDir(emptyStateDir, () =>
      resolveMergeGateTaskId(hookInput(CAPTURED.sessionIdInvoked.toolInput, mainBranchRepo))
    );
    expect(result.source).toBe("unresolved");
    expect(result.taskId).toBeNull();
  });

  test("reports 'unresolved' rather than throwing when cwd is not a git repository", () => {
    const result = resolveMergeGateTaskId(hookInput({}, nonGitDir));
    expect(result.source).toBe("unresolved");
    expect(result.taskId).toBeNull();
  });

  test("reports 'unresolved' rather than throwing when cwd does not exist", () => {
    const result = resolveMergeGateTaskId(hookInput({}, join(tmpdir(), "mt3355-does-not-exist")));
    expect(result.source).toBe("unresolved");
    expect(result.taskId).toBeNull();
  });

  test("ignores a whitespace-only tool_input.task and falls through to the branch", () => {
    const result = resolveMergeGateTaskId(hookInput({ task: "   " }, taskBranchRepo));
    expect(result.source).toBe("branch-fallback");
    expect(result.taskId).toBe(EXPECTED_BRANCH_TASK_ID);
  });

  // -------------------------------------------------------------------------
  // mt#3380 — the `sessionId` channel (AT1 / AT2 / AT3)
  // -------------------------------------------------------------------------

  test("uses the real Codex head of the named workspace, with and without its task", () => {
    const dir = join(stateDirWithSession, "sessions", CAPTURED_SESSION_ID);
    git(dir, "checkout", "-qb", CODEX_BRANCH);
    try {
      withStateDir(stateDirWithSession, () => {
        const byWorkspace = CAPTURED.sessionIdInvoked.toolInput;
        expect(resolveMergeGateTaskId(hookInput(byWorkspace, mainBranchRepo))).toMatchObject({
          taskId: CODEX_TASK_ID,
          source: WORKSPACE_SOURCE,
          headBranch: CODEX_BRANCH,
        });
        expect(
          resolveMergeGateTaskId(hookInput({ ...byWorkspace, task: CODEX_TASK_ID }, mainBranchRepo))
        ).toMatchObject({
          taskId: CODEX_TASK_ID,
          source: "tool_input",
          headBranch: CODEX_BRANCH,
        });
      });
    } finally {
      git(dir, "checkout", "-q", TASK_BRANCH);
    }
  });

  test("AT1: resolves from the sessionId's workspace branch when cwd is on main", () => {
    const result = withStateDir(stateDirWithSession, () =>
      resolveMergeGateTaskId(hookInput(CAPTURED.sessionIdInvoked.toolInput, mainBranchRepo))
    );
    expect(result.source).toBe(WORKSPACE_SOURCE);
    expect(result.taskId).toBe(EXPECTED_BRANCH_TASK_ID);
  });

  test("picks neither when task and sessionId name different tasks", () => {
    // This used to resolve to `task`. The merge itself goes by `sessionId` first, so the
    // checks judged one task's pull request while another one's was merged.
    const result = withStateDir(stateDirWithSession, () =>
      resolveMergeGateTaskId(
        hookInput({ task: SHELL_TASK_ID, sessionId: CAPTURED_SESSION_ID }, mainBranchRepo)
      )
    );
    expect(result).toMatchObject({
      taskId: null,
      source: "unresolved",
      conflict: { task: SHELL_TASK_ID, workspaceTask: EXPECTED_BRANCH_TASK_ID },
    });
  });

  test("does not pick task when the sessionId beside it cannot be read", () => {
    // The merge follows `sessionId` and accepts forms this module cannot map to a folder, so
    // nothing here shows that both mean the same task.
    const task = EXPECTED_BRANCH_TASK_ID;
    const resolve = (sessionId: string) =>
      withStateDir(stateDirWithSession, () =>
        resolveMergeGateTaskId(hookInput({ task, sessionId }, shellRepo))
      );
    const removed = "00000000-0000-4000-8000-00000000dead";
    for (const sessionId of ["ws#12", CAPTURED_SESSION_ID.slice(0, 8), removed]) {
      expect(resolve(sessionId)).toMatchObject({
        taskId: null,
        source: "unresolved",
        conflict: { task, sessionId, workspaceTask: null },
      });
    }

    const workspace = join(stateDirWithSession, "sessions", CAPTURED_SESSION_ID);
    git(workspace, "checkout", "-qb", "some-other-branch");
    try {
      expect(resolve(CAPTURED_SESSION_ID)).toMatchObject({
        taskId: null,
        reason: "unrecognized branch",
        conflict: { task, workspaceTask: null },
      });
    } finally {
      git(workspace, "checkout", "-q", TASK_BRANCH);
    }
  });

  test("AT3: stays 'unresolved' when the sessionId names no workspace, whatever the cwd branch", () => {
    for (const cwd of [mainBranchRepo, shellRepo]) {
      for (const sessionId of ["00000000-0000-4000-8000-00000000dead", "ws#12", "../elsewhere"]) {
        const result = withStateDir(stateDirWithSession, () =>
          resolveMergeGateTaskId(hookInput({ sessionId }, cwd))
        );
        expect(result.source).toBe("unresolved");
        expect(result.taskId).toBeNull();
      }
    }
  });

  test("the sessionId workspace takes precedence over the cwd branch", () => {
    // Replaces "the cwd branch still takes precedence over the sessionId workspace". That
    // order held the cwd branch for the better evidence, which is only true of a shell in the
    // main checkout or in the same workspace. The desktop app leaves a shell in the workspace
    // it last worked in, and the checks then judged that other task's pull request.
    const result = withStateDir(stateDirWithSession, () =>
      resolveMergeGateTaskId(hookInput(CAPTURED.sessionIdInvoked.toolInput, shellRepo))
    );
    expect(result).toMatchObject({
      taskId: EXPECTED_BRANCH_TASK_ID,
      source: WORKSPACE_SOURCE,
      headBranch: TASK_BRANCH,
    });
  });

  // -------------------------------------------------------------------------
  // mt#3380 / PR #2431 R1 — the sessionId segment must not escape the root
  // -------------------------------------------------------------------------

  test("rejects a traversal sessionId even when the traversal would resolve to a real workspace", () => {
    // Negative control: this path NORMALIZES to the very workspace AT1 resolves, so an
    // unguarded `join` would return mt#9999 here. The guard must decline instead.
    const traversal = join("..", "sessions", CAPTURED_SESSION_ID);
    const result = withStateDir(stateDirWithSession, () =>
      resolveMergeGateTaskId(hookInput({ sessionId: traversal }, mainBranchRepo))
    );
    expect(result.source).toBe("unresolved");
    expect(result.taskId).toBeNull();
  });

  test("rejects a sessionId containing a path separator", () => {
    const result = withStateDir(stateDirWithSession, () =>
      resolveMergeGateTaskId(
        hookInput({ sessionId: `subdir/${CAPTURED_SESSION_ID}` }, mainBranchRepo)
      )
    );
    expect(result.source).toBe("unresolved");
    expect(result.taskId).toBeNull();
  });

  test("rejects an absolute-path sessionId pointing at a real task-branch repo", () => {
    const result = withStateDir(stateDirWithSession, () =>
      resolveMergeGateTaskId(hookInput({ sessionId: taskBranchRepo }, mainBranchRepo))
    );
    expect(result.source).toBe("unresolved");
    expect(result.taskId).toBeNull();
  });

  test("declines the sessionId channel when no state dir and no HOME can be resolved", () => {
    const saved = {
      state: process.env[STATE_DIR_ENV],
      xdg: process.env[XDG_STATE_HOME_ENV],
      home: process.env[HOME_ENV],
    };
    delete process.env[STATE_DIR_ENV];
    delete process.env[XDG_STATE_HOME_ENV];
    delete process.env[HOME_ENV];
    try {
      const result = resolveMergeGateTaskId(
        hookInput(CAPTURED.sessionIdInvoked.toolInput, mainBranchRepo)
      );
      expect(result.source).toBe("unresolved");
      expect(result.taskId).toBeNull();
    } finally {
      if (saved.state !== undefined) process.env[STATE_DIR_ENV] = saved.state;
      if (saved.xdg !== undefined) process.env[XDG_STATE_HOME_ENV] = saved.xdg;
      if (saved.home !== undefined) process.env[HOME_ENV] = saved.home;
    }
  });
});

describe("a call that names a repository", () => {
  const byWorkspace = CAPTURED.sessionIdInvoked.toolInput;
  const resolve = (repo: string) => {
    const workspace = join(stateDirWithSession, "sessions", CAPTURED_SESSION_ID);
    git(workspace, "remote", "add", "origin", FIXTURE_REMOTE);
    try {
      return withStateDir(stateDirWithSession, () =>
        resolveMergeGateTaskId(hookInput({ ...byWorkspace, repo }, nonGitDir))
      );
    } finally {
      git(workspace, "remote", "remove", "origin");
    }
  };

  test("changes nothing when it is the repository that is judged, by URL or by folder", () => {
    for (const repo of [FIXTURE_REMOTE, "git@github.com:Example/Fixture.git", shellRepo]) {
      expect(resolve(repo)).toMatchObject({ taskId: EXPECTED_BRANCH_TASK_ID });
    }
  });

  test("resolves to nothing when it is another one, or cannot be read", () => {
    for (const repo of [OTHER_REMOTE, nonGitDir, "no-such-folder"]) {
      expect(resolve(repo)).toMatchObject({ taskId: null, conflict: { repo } });
    }
  });
});

describe("taskIdForAdvice", () => {
  test("keeps the named task when its workspace is gone, but picks neither of two tasks", () => {
    const task = SHELL_TASK_ID;
    const advise = (stateDir: string) =>
      withStateDir(stateDir, () =>
        taskIdForAdvice(
          resolveMergeGateTaskId(
            hookInput({ task, sessionId: CAPTURED_SESSION_ID }, mainBranchRepo)
          )
        )
      );
    expect(advise(emptyStateDir)).toBe(task);
    expect(advise(stateDirWithSession)).toBeNull();
  });
});

describe("unresolvedTaskWarning", () => {
  test("names the guard and states the gate did not evaluate the PR", () => {
    const warning = unresolvedTaskWarning(REVIEW_GATE);
    expect(warning).toContain(REVIEW_GATE);
    expect(warning).toContain(DID_NOT_EVALUATE);
    expect(warning).toContain("NOT a clean pass");
  });
});

// ---------------------------------------------------------------------------
// Unit — the mutable fire-log context is read at EXIT time, not construction time
// ---------------------------------------------------------------------------

function makeInMemoryFs(): FireLogFsDeps & { files: Record<string, string> } {
  const files: Record<string, string> = {};
  return {
    files,
    existsSync: (p: string) => p in files || Object.keys(files).some((k) => k.startsWith(p)),
    mkdirSync: () => {
      /* no-op — flat in-memory map */
    },
    appendFileSync: (p: string, data: string) => {
      files[p] = (files[p] ?? "") + data;
    },
    readFileSync: (p: string) => {
      if (!(p in files)) throw new Error(`ENOENT: ${p}`);
      return files[p] as string;
    },
  };
}

class ExitCalled extends Error {}

/**
 * Injected stand-in for `process.exit` (mt#3630) — records nothing, just unwinds so the
 * `never` contract holds without terminating the runner. Replaces the previous
 * spy patch on `process.exit`, which mutated the global for the whole process.
 */
function throwingExit(): never {
  throw new ExitCalled();
}

/** Run one gate exit point through the real decide → dispatch composition. */
function runExitPoint(
  decide: MergeGateDecider,
  decision: FireLogDecision,
  recordOptions: FireLogRecordOptions
): void {
  try {
    dispatchMergeGateDecision(decide(decision), recordOptions, throwingExit);
  } catch (err) {
    if (!(err instanceof ExitCalled)) throw err;
  }
}

describe("makeMergeGateDecider + MergeGateFireLogContext", () => {
  test("records a taskResolutionSource assigned AFTER the decider was built", () => {
    // The design property under test: a gate resolves the task id downstream of building
    // its decider, so a value captured at construction time would always be undefined.
    // Threading it per-exit-point instead would make "forgot to pass it at exit point N" a
    // live failure mode — the same shape as the bug this task fixes.
    const fs = makeInMemoryFs();
    const context: MergeGateFireLogContext = {};
    const decide = makeMergeGateDecider(
      EVIDENCE_GATE,
      Date.now(),
      { tool_name: SESSION_PR_MERGE_TOOL, session_id: "s1" },
      context
    );

    context.taskResolutionSource = "branch-fallback";
    // Asserted twice, deliberately: on the PURE return value (the field is read at
    // decide() time, not construction time) and on the RECORD the dispatch shell wrote.
    expect(decide("allow").record.taskResolutionSource).toBe("branch-fallback");

    runExitPoint(decide, "allow", { fs, logPath: LOG_PATH });

    const entries = readFireLogEntries({ fs, logPath: LOG_PATH });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.taskResolutionSource).toBe("branch-fallback");
  });

  test("omits taskResolutionSource entirely when the gate never assigned one", () => {
    // Guards that are not `session_pr_merge` gates must not gain a spurious field.
    const fs = makeInMemoryFs();
    const decide = makeMergeGateDecider(
      "check-branch-fresh",
      Date.now(),
      { tool_name: "mcp__minsky__session_commit", session_id: "s2" },
      {}
    );

    expect("taskResolutionSource" in decide("allow").record).toBe(false);

    runExitPoint(decide, "allow", { fs, logPath: LOG_PATH });

    expect(fs.files[LOG_PATH] ?? "").not.toContain("taskResolutionSource");
  });

  test("records 'unresolved' alongside a warn decision", () => {
    const fs = makeInMemoryFs();
    const context: MergeGateFireLogContext = {};
    const decide = makeMergeGateDecider(
      REVIEW_GATE,
      Date.now(),
      { tool_name: SESSION_PR_MERGE_TOOL, session_id: "s3" },
      context
    );

    context.taskResolutionSource = "unresolved";
    runExitPoint(decide, "warn", { fs, logPath: LOG_PATH });

    const entries = readFireLogEntries({ fs, logPath: LOG_PATH });
    expect(entries[0]?.decision).toBe("warn");
    expect(entries[0]?.taskResolutionSource).toBe("unresolved");
  });
});

// ---------------------------------------------------------------------------
// Subprocess — each gate executed for real (mt#3355 AT1 / AT2 / AT5)
// ---------------------------------------------------------------------------

/**
 * The four gates whose task resolution runs BEFORE any repo derivation or `gh` call, so a
 * subprocess run reaches the resolution branch with no network and no auth.
 *
 * `block-out-of-band-merge.ts` is covered separately below: it derives owner/repo FIRST and
 * only resolves the task id inside its `session_pr_merge` branch, so it needs a remote
 * configured before it reaches the code under test.
 */
const PRE_REPO_GATES = [
  EVIDENCE_GATE,
  REVIEW_GATE,
  "require-deploy-verification-before-merge",
  GROWTH_GATE,
] as const;

/**
 * A denying gate starts `minsky events emit` and does not wait for it. The installed CLI then ran
 * on after the state folder was removed and filled it again, so each run left folders behind
 * (mt#5859). The gates of these tests find this stand-in first, which only notes its arguments.
 */
const standInCli = makeStandInCli();
afterAll(() => standInCli.remove());

interface GateRun {
  stdout: string;
  entries: FireLogEntry[];
  /** Head branches the gate asked the fake forge about, i.e. whose pull request it judged. */
  heads: string[];
  /** The gate's state and home folder, removed by the time the run returns. */
  stateDir: string;
}

function cloneWorkspace(source: string, branch: string, workspace: string): void {
  git(source, "clone", "-q", source, workspace);
  git(workspace, "checkout", "-qb", branch);
  git(workspace, "remote", "set-url", "origin", FIXTURE_REMOTE);
}

// Only shellRepo is fixed after beforeAll. Other sources can have a different history or
// no compiler, even for the same branch. Always clone those from the caller's repository.
function prepareWorkspace(source: string, branch: string, workspace: string): void {
  if (source !== shellRepo) {
    cloneWorkspace(source, branch, workspace);
    return;
  }

  let template = workspaceTemplates.get(branch);
  if (!template) {
    template = mkdtempSync(join(templateRoot, "repo-"));
    git(source, "clone", "-q", "--no-hardlinks", source, template);
    git(template, "checkout", "-qb", branch);
    git(template, "remote", "set-url", "origin", FIXTURE_REMOTE);
    workspaceTemplates.set(branch, template);
  }
  // The gate only sees its own copy, including the Git refs, index and objects.
  cpSync(template, workspace, { recursive: true });
}

const ISOLATION_MARKER = "isolation-marker.txt";
const MUTATED_USER = "Mutated Copy";

function expectPrivateGitTree(dir: string): void {
  const gitDir = join(dir, ".git");
  // eslint-disable-next-line custom/no-real-fs-in-tests -- real Git metadata is the isolation contract
  expect(lstatSync(gitDir).isDirectory()).toBe(true);
  // eslint-disable-next-line custom/no-real-fs-in-tests -- same justification
  expect(existsSync(join(gitDir, "commondir"))).toBe(false);
  // eslint-disable-next-line custom/no-real-fs-in-tests -- same justification
  expect(existsSync(join(gitDir, "objects", "info", "alternates"))).toBe(false);
  // eslint-disable-next-line custom/no-real-fs-in-tests -- walk the real copy for shared inodes
  const shared = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((file) => {
    // eslint-disable-next-line custom/no-real-fs-in-tests -- same justification
    const entry = lstatSync(join(dir, file));
    return !entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1);
  });
  expect(shared).toEqual([]);
}

function pinLocalUser(dir: string): void {
  git(dir, "config", "--local", "user.name", "Test");
}

function snapshotWorkspace(dir: string): { head: string; user: string; rule: string } {
  return {
    head: gitOut(dir, "rev-parse", "HEAD"),
    user: gitOut(dir, "config", "--local", "--get", "user.name"),
    // eslint-disable-next-line custom/no-real-fs-in-tests -- reads the tracked fixture file
    rule: readFileSync(join(dir, FIXTURE_RULE), "utf-8"),
  };
}

function mutateWorkspace(dir: string): void {
  // eslint-disable-next-line custom/no-real-fs-in-tests -- mutates only this disposable copy
  writeFileSync(join(dir, FIXTURE_RULE), "mutated-by-isolation-check\n");
  // eslint-disable-next-line custom/no-real-fs-in-tests -- same justification
  writeFileSync(join(dir, ISOLATION_MARKER), "from-first-copy\n");
  git(dir, "add", FIXTURE_RULE, ISOLATION_MARKER);
  git(dir, "commit", "-q", "-m", "isolation mutation");
  git(dir, "config", "user.name", MUTATED_USER);
}

describe("prepared Git workspace isolation (mt#6686)", () => {
  test("a disposable shared worktree fails the isolation checks", () => {
    const root = mkdtempSync(join(tmpdir(), "mt6686-shared-"));
    try {
      const first = join(root, "first");
      const shared = join(root, "shared");
      prepareWorkspace(shellRepo, CODEX_BRANCH, first);
      pinLocalUser(first);
      symlinkSync(first, shared);
      const before = snapshotWorkspace(first);
      mutateWorkspace(first);
      expect(snapshotWorkspace(shared).head).not.toBe(before.head);
      expect(snapshotWorkspace(shared).user).toBe(MUTATED_USER);
      // eslint-disable-next-line custom/no-real-fs-in-tests -- the control is a symlink on purpose
      expect(lstatSync(shared).isSymbolicLink()).toBe(true);
    } finally {
      // eslint-disable-next-line custom/no-real-fs-in-tests -- removes the disposable control root
      rmSync(root, { recursive: true, force: true });
    }
    // eslint-disable-next-line custom/no-real-fs-in-tests -- confirms cleanup of the control root
    expect(existsSync(root)).toBe(false);
  });

  test("mutating one prepared copy leaves the other copy, the template and a later copy clean", () => {
    const root = mkdtempSync(join(tmpdir(), "mt6686-private-"));
    try {
      const first = join(root, "first");
      const second = join(root, "second");
      prepareWorkspace(shellRepo, CODEX_BRANCH, first);
      prepareWorkspace(shellRepo, CODEX_BRANCH, second);
      pinLocalUser(first);
      pinLocalUser(second);
      const template = workspaceTemplates.get(CODEX_BRANCH);
      expect(template).toBeDefined();
      pinLocalUser(template as string);
      const templateBefore = snapshotWorkspace(template as string);
      const secondBefore = snapshotWorkspace(second);
      expectPrivateGitTree(first);
      expectPrivateGitTree(second);
      expectPrivateGitTree(template as string);
      expect(gitOut(first, "rev-parse", "--abbrev-ref", "HEAD")).toBe(CODEX_BRANCH);
      expect(gitOut(second, "status", "--porcelain")).toBe("");

      mutateWorkspace(first);

      expect(snapshotWorkspace(first).user).toBe(MUTATED_USER);
      expect(snapshotWorkspace(second)).toEqual(secondBefore);
      expect(snapshotWorkspace(template as string)).toEqual(templateBefore);
      // eslint-disable-next-line custom/no-real-fs-in-tests -- marker must stay inside the mutated copy
      expect(existsSync(join(second, ISOLATION_MARKER))).toBe(false);
      // eslint-disable-next-line custom/no-real-fs-in-tests -- same justification
      expect(existsSync(join(template as string, ISOLATION_MARKER))).toBe(false);

      const later = join(root, "later");
      prepareWorkspace(shellRepo, CODEX_BRANCH, later);
      pinLocalUser(later);
      expectPrivateGitTree(later);
      expect(snapshotWorkspace(later)).toEqual(templateBefore);
      expect(gitOut(later, "status", "--porcelain")).toBe("");
    } finally {
      // eslint-disable-next-line custom/no-real-fs-in-tests -- removes the private isolation root
      rmSync(root, { recursive: true, force: true });
    }
    // eslint-disable-next-line custom/no-real-fs-in-tests -- confirms cleanup of the private root
    expect(existsSync(root)).toBe(false);
  });

  test("a failed preparation leaves no private artifacts", () => {
    const root = mkdtempSync(join(tmpdir(), "mt6686-fail-"));
    const blocker = join(root, "not-a-directory");
    try {
      // eslint-disable-next-line custom/no-real-fs-in-tests -- a file in the destination path forces copy failure
      writeFileSync(blocker, "block\n");
      expect(() => prepareWorkspace(shellRepo, CODEX_BRANCH, blocker)).toThrow();
    } finally {
      // eslint-disable-next-line custom/no-real-fs-in-tests -- removes the failed-preparation root
      rmSync(root, { recursive: true, force: true });
    }
    // eslint-disable-next-line custom/no-real-fs-in-tests -- confirms cleanup after the failed copy
    expect(existsSync(root)).toBe(false);
  });
});

/**
 * Run one gate as its own process against an isolated state dir. With `branch`, that state dir
 * holds a workspace for the captured `sessionId`, checked out on it and cloned from `source`.
 */
function runGate(
  gate: string,
  input: ToolHookInput,
  branch?: string,
  source: string = shellRepo
): GateRun {
  const stateDir = mkdtempSync(join(tmpdir(), "mt3355-state-"));
  try {
    if (branch) {
      const workspace = join(stateDir, "sessions", CAPTURED_SESSION_ID);
      prepareWorkspace(source, branch, workspace);
    }
    const result = Bun.spawnSync(
      [
        "bun",
        "--preload",
        join(HOOKS_DIR, "../../tests/fixtures/merge-gate-forge.ts"),
        join(HOOKS_DIR, `${gate}.ts`),
      ],
      {
        stdin: stdinData(JSON.stringify(input)),
        // Explicit "pipe" (mt#2900): without it the overload resolves to the
        // variant where stdout is not captured, so `result.stdout` types as
        // `never` and the stdin Buffer has nowhere to go. This matches the
        // runtime default — the option is stating what already happens.
        stdout: "pipe",
        stderr: "pipe",
        env: privateHomeEnvironment(stateDir, {
          PATH: standInCli.path(),
          GH_CONFIG_DIR: stateDir,
          MINSKY_STATE_DIR: stateDir,
        }),
      }
    );
    const logPath = join(stateDir, "fire-log.jsonl");
    // eslint-disable-next-line custom/no-real-fs-in-tests -- reads the real log the real subprocess just wrote
    const entries = existsSync(logPath) ? readFireLogEntries({ logPath }) : [];
    const heads = [...result.stderr.toString().matchAll(/^\[fixture-forge\] head=(.*)$/gm)];
    return {
      stdout: result.stdout.toString(),
      entries,
      heads: heads.map((m) => m[1] ?? ""),
      stateDir,
    };
  } finally {
    // eslint-disable-next-line custom/no-real-fs-in-tests -- cleanup of the isolated state dir
    rmSync(stateDir, { recursive: true, force: true });
  }
}

describe("gate subprocess behavior (AT1 / AT2 / AT5)", () => {
  test("a denying gate reaches the stand-in CLI, not the installed one (mt#5859)", async () => {
    const repo = initRepo("main");
    let stateDir: string;
    try {
      git(repo, "remote", "add", "origin", FIXTURE_REMOTE);
      const input = hookInput(CAPTURED.sessionIdInvoked.toolInput, repo);
      ({ stateDir } = runGate(REVIEW_GATE, input, CODEX_BRANCH));
    } finally {
      // eslint-disable-next-line custom/no-real-fs-in-tests -- removes the repository made above
      rmSync(repo, { recursive: true, force: true });
    }

    // The gate does not wait for the call, so this waits for the note of the call that this
    // gate's process made. A call that never comes fails below.
    const call = await standInCli.callFrom(stateDir);
    expect(call.args).toStartWith("events emit hook.fired");
    // Updating test expectation: the note now also holds the caller's cache setting. The installed
    // CLI, where a hook finds it before the stand-in, would write Bun's cache under HOME after the
    // folder's removal; with the cache off it has nothing to write.
    expect(call.cacheSetting).toBe(TRANSPILER_CACHE_OFF);
  });

  test.each([...PRE_REPO_GATES, OOB_GATE])("%s: uses the Codex workspace from main", (gate) => {
    const repo = initRepo("main");
    try {
      git(repo, "remote", "add", "origin", FIXTURE_REMOTE);
      const input = hookInput(CAPTURED.sessionIdInvoked.toolInput, repo);
      const { entries } = runGate(gate, input, CODEX_BRANCH);
      expect(entries[0]).toMatchObject({
        taskResolutionSource: WORKSPACE_SOURCE,
        guardOutcome: "decided",
        decision: gate === GROWTH_GATE ? "allow" : "deny",
      });
      const unknown = runGate(gate, input, "codex/mt-5717oops");
      expect(unknown.stdout).toContain("unrecognized branch");
      expect(runGate(gate, input).stdout).toContain("workspace unavailable");
    } finally {
      // eslint-disable-next-line custom/no-real-fs-in-tests -- isolated subprocess fixture
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test.each([...PRE_REPO_GATES])(
    "%s: a merge without task from a task branch resolves and does NOT exit silently",
    (gate) => {
      // AT1 negative control. Before mt#3355 a call without `task` produced a bare `allow`
      // with no output at all. The discriminating assertion is the recorded resolution source:
      // the gate got past the early exit and identified the PR it should evaluate.
      const { entries } = runGate(gate, hookInput({}, taskBranchRepo));
      expect(entries).toHaveLength(1);
      expect(entries[0]?.taskResolutionSource).toBe("branch-fallback");
      expect(entries[0]?.decision).not.toBe("allow");
    }
  );

  test.each([...PRE_REPO_GATES])(
    "%s: neither selector, cwd on main -> operator-visible warning and decision 'warn'",
    (gate) => {
      // AT2 unresolvable control. Asserts on the fire-log line, not just stdout — the whole
      // defect was that the LOG could not distinguish a non-evaluation from a clean pass.
      const { stdout, entries } = runGate(gate, hookInput({}, mainBranchRepo));
      expect(stdout).toContain(DID_NOT_EVALUATE);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.decision).toBe("warn");
      expect(entries[0]?.taskResolutionSource).toBe("unresolved");
    }
  );

  test.each([...PRE_REPO_GATES])(
    "%s: an explicit tool_input.task still records source 'tool_input' (regression floor)",
    (gate) => {
      // AT4 / AT5 positive control: the resolver is additive and must not change behavior
      // when `task` IS present, which is how ~88% of recorded merges are invoked.
      const { entries } = runGate(gate, hookInput(CAPTURED.taskInvoked.toolInput, mainBranchRepo));
      expect(entries).toHaveLength(1);
      expect(entries[0]?.taskResolutionSource).toBe("tool_input");
    }
  );

  test(`${OOB_GATE}: unresolvable id warns instead of allowing silently`, () => {
    // This gate derives owner/repo before resolving, so it needs a remote to reach the
    // branch under test. Its pre-mt#3355 defect was subtler than the other four: it passed
    // `""` to `resolvePrBodyFromTask`, which returns `null` on an empty task, and `null` was
    // treated as "no PR exists for this branch — legitimate, allow silently". The
    // non-evaluation was therefore indistinguishable from a genuine no-PR result.
    const repoWithRemote = initRepo("main");
    try {
      git(repoWithRemote, "remote", "add", "origin", "https://github.com/edobry/minsky.git");

      const { stdout, entries } = runGate(OOB_GATE, hookInput({}, repoWithRemote));
      expect(stdout).toContain(DID_NOT_EVALUATE);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.decision).toBe("warn");
      expect(entries[0]?.taskResolutionSource).toBe("unresolved");
    } finally {
      // eslint-disable-next-line custom/no-real-fs-in-tests -- cleanup of the real repo created above
      rmSync(repoWithRemote, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Subprocess — a shell in one task's workspace, a call that names another (mt#5999)
// ---------------------------------------------------------------------------

describe("what the call names decides which pull request is judged", () => {
  const ALL_GATES = [...PRE_REPO_GATES, OOB_GATE];
  const NAMED_BRANCH = "task/mt-2";
  const NAMED_TASK_ID = "mt#2";
  const byWorkspace = CAPTURED.sessionIdInvoked.toolInput;

  // The shell stands on task/mt-1, whose pull request passes every check. The call names
  // task/mt-2, whose pull request every check denies. So a deny proves the right one was read.

  test.each(ALL_GATES)("%s: by sessionId", (gate) => {
    const { entries, heads } = runGate(gate, hookInput(byWorkspace, shellRepo), NAMED_BRANCH);
    expect(heads).toEqual([NAMED_BRANCH]);
    expect(entries[0]).toMatchObject({ decision: "deny", taskResolutionSource: WORKSPACE_SOURCE });
  });

  test.each(ALL_GATES)("%s: by task", (gate) => {
    const { entries, heads } = runGate(gate, hookInput({ task: NAMED_TASK_ID }, shellRepo));
    expect(heads).toEqual([NAMED_BRANCH]);
    expect(entries[0]).toMatchObject({ decision: "deny", taskResolutionSource: "tool_input" });
  });

  test.each(ALL_GATES)("%s: by task in another spelling", (gate) => {
    for (const task of ["2", "MT#2", "mt-2"]) {
      const { entries, heads } = runGate(gate, hookInput({ task }, shellRepo));
      expect(heads).toEqual([NAMED_BRANCH]);
      expect(entries[0]).toMatchObject({ decision: "deny" });
    }
  });

  test.each(ALL_GATES)("%s: by both, on a Codex branch", (gate) => {
    const input = hookInput({ ...byWorkspace, task: CODEX_TASK_ID }, shellRepo);
    const { entries, heads } = runGate(gate, input, CODEX_BRANCH);
    expect(heads).toEqual([CODEX_BRANCH]);
    // This fixture touches no rules file, so the growth gate has nothing to refuse.
    expect(entries[0]).toMatchObject({
      guardOutcome: "decided",
      decision: gate === GROWTH_GATE ? "allow" : "deny",
    });
  });

  test.each(ALL_GATES)("%s: refuses when task and sessionId disagree", (gate) => {
    const input = hookInput({ ...byWorkspace, task: SHELL_TASK_ID }, shellRepo);
    const { stdout, entries, heads } = runGate(gate, input, NAMED_BRANCH);
    expect(heads).toEqual([]);
    expect(entries[0]).toMatchObject({ decision: "deny", taskResolutionSource: "unresolved" });
    const { hookSpecificOutput: output } = JSON.parse(stdout) as {
      hookSpecificOutput: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    expect(output.permissionDecision).toBe("deny");
    expect(output.permissionDecisionReason).toContain(SHELL_TASK_ID);
    expect(output.permissionDecisionReason).toContain(NAMED_TASK_ID);
  });

  test.each(ALL_GATES)("%s: refuses a task beside a sessionId it cannot read", (gate) => {
    const input = hookInput({ ...byWorkspace, task: NAMED_TASK_ID }, shellRepo);
    const { stdout, entries, heads } = runGate(gate, input);
    expect(heads).toEqual([]);
    expect(entries[0]).toMatchObject({ decision: "deny", taskResolutionSource: "unresolved" });
    const { hookSpecificOutput: output } = JSON.parse(stdout) as {
      hookSpecificOutput: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    expect(output.permissionDecision).toBe("deny");
    expect(output.permissionDecisionReason).toContain(CAPTURED_SESSION_ID);
    expect(output.permissionDecisionReason).toContain("again with only `task`");
  });

  test.each(ALL_GATES)("%s: warns on a sessionId without a workspace", (gate) => {
    const { stdout, entries, heads } = runGate(gate, hookInput(byWorkspace, shellRepo));
    expect(heads).toEqual([]);
    expect(stdout).toContain(DID_NOT_EVALUATE);
    expect(entries[0]).toMatchObject({ decision: "warn", taskResolutionSource: "unresolved" });
  });

  test.each(ALL_GATES)("%s: takes the repository from the named workspace too", (gate) => {
    const elsewhere = initRepo(SHELL_BRANCH, OTHER_REMOTE);
    try {
      const { entries, heads } = runGate(gate, hookInput(byWorkspace, elsewhere), NAMED_BRANCH);
      expect(heads).toEqual([NAMED_BRANCH]);
      expect(entries[0]).toMatchObject({ decision: "deny" });
    } finally {
      // eslint-disable-next-line custom/no-real-fs-in-tests -- cleanup of the real repo created above
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test.each(ALL_GATES)("%s: goes by the shell's folder when the call names nothing", (gate) => {
    // Also the control for the tests above: the shell's own pull request is clean.
    const { entries, heads } = runGate(gate, hookInput({}, shellRepo));
    expect(heads).toEqual([SHELL_BRANCH]);
    expect(entries[0]).toMatchObject({
      guardOutcome: "decided",
      taskResolutionSource: "branch-fallback",
    });
    expect(entries[0]?.decision).not.toBe("deny");
  });

  test.each(ALL_GATES)("%s: a shell in the main checkout reads the named task", (gate) => {
    const main = initRepo("main", FIXTURE_REMOTE);
    try {
      const byTask = runGate(gate, hookInput({ task: NAMED_TASK_ID }, main));
      const byId = runGate(gate, hookInput(byWorkspace, main), NAMED_BRANCH);
      for (const run of [byTask, byId]) {
        expect(run.heads).toEqual([NAMED_BRANCH]);
        expect(run.entries[0]).toMatchObject({ decision: "deny" });
      }
    } finally {
      // eslint-disable-next-line custom/no-real-fs-in-tests -- cleanup of the real repo created above
      rmSync(main, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // The shell's folder must not matter in any other way either
  // -------------------------------------------------------------------------

  test.each(ALL_GATES)("%s: answers the same from a folder that is no repository", (gate) => {
    const run = (toolInput: Record<string, unknown>, branch?: string) =>
      runGate(gate, hookInput(toolInput, nonGitDir), branch).entries[0];
    const refused = { decision: "deny", taskResolutionSource: "unresolved" };
    const warned = { decision: "warn", taskResolutionSource: "unresolved" };
    expect(run({ ...byWorkspace, task: SHELL_TASK_ID }, NAMED_BRANCH)).toMatchObject(refused);
    expect(run({ ...byWorkspace, task: NAMED_TASK_ID })).toMatchObject(refused);
    expect(run(byWorkspace)).toMatchObject(warned);
    expect(run({})).toMatchObject(warned);
  });

  test.each(ALL_GATES)("%s: judges the named workspace from a folder that is gone", (gate) => {
    const gone = join(tmpdir(), "mt5999-does-not-exist");
    const { entries, heads } = runGate(gate, hookInput(byWorkspace, gone), NAMED_BRANCH);
    expect(heads).toEqual([NAMED_BRANCH]);
    expect(entries[0]).toMatchObject({ decision: "deny", guardOutcome: "decided" });
  });

  test.each(ALL_GATES)("%s: refuses a call that names another repository", (gate) => {
    const input = hookInput({ ...byWorkspace, repo: OTHER_REMOTE }, shellRepo);
    const { stdout, entries, heads } = runGate(gate, input, NAMED_BRANCH);
    expect(heads).toEqual([]);
    expect(entries[0]).toMatchObject({ decision: "deny", taskResolutionSource: "unresolved" });
    expect(stdout).toContain(OTHER_REMOTE);
    expect(stdout).toContain("without `repo`");
  });
});

// ---------------------------------------------------------------------------
// Subprocess — whose rules the growth gate measures (mt#5999)
// ---------------------------------------------------------------------------

describe(`${GROWTH_GATE}: measures the commits of the named pull request`, () => {
  const RULE_BRANCH = "task/mt-3";
  const RULE_TASK_ID = "mt#3";
  const BREACH = "fixture (16000 chars)";
  const byWorkspace = CAPTURED.sessionIdInvoked.toolInput;

  /** A repo that holds the fixture's commits; pull request 3's head carries `rule3`. */
  function initRulesRepo(shellBranch: string, rule3?: string, compiler = true): string {
    const dir = initRepo(shellBranch, FIXTURE_REMOTE);
    addMeasuredCommits(dir, { rule3, compiler });
    return dir;
  }

  /** Run the gate with the shell in `dir`; the reason and context of its ONE JSON answer. */
  function measure(
    dir: string,
    toolInput: Record<string, unknown>,
    branch?: string,
    shellFolder: string = dir
  ) {
    try {
      const input = hookInput(toolInput, shellFolder);
      const { stdout, entries } = runGate(GROWTH_GATE, input, branch, dir);
      const answer = (stdout ? JSON.parse(stdout) : {}) as {
        hookSpecificOutput?: { permissionDecisionReason?: string; additionalContext?: string };
      };
      const { permissionDecisionReason = "", additionalContext = "" } =
        answer.hookSpecificOutput ?? {};
      return {
        decision: entries[0]?.decision,
        outcome: entries[0]?.guardOutcome,
        text: permissionDecisionReason + additionalContext,
      };
    } finally {
      // eslint-disable-next-line custom/no-real-fs-in-tests -- cleanup of the real repo created above
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("refuses an oversized rule in the head commit of the named pull request", () => {
    const dir = initRulesRepo(SHELL_BRANCH, OVERSIZED_RULE_TEXT);
    const { decision, text } = measure(dir, byWorkspace, RULE_BRANCH);
    expect(decision).toBe("deny");
    expect(text).toContain(BREACH);
  });

  test("does not blame the pull request for an oversized rule that is only in a folder", () => {
    const dir = initRulesRepo(SHELL_BRANCH);
    // eslint-disable-next-line custom/no-real-fs-in-tests -- an uncommitted change in the real repository
    writeFileSync(join(dir, FIXTURE_RULE), OVERSIZED_RULE_TEXT);
    expect(measure(dir, { task: RULE_TASK_ID }).decision).toBe("allow");
  });

  test("measures a task's pull request from a folder on another branch", () => {
    const dir = initRulesRepo(SHELL_BRANCH, OVERSIZED_RULE_TEXT);
    const { decision, text } = measure(dir, { task: RULE_TASK_ID });
    expect(decision).toBe("deny");
    expect(text).toContain(BREACH);
  });

  test("run from a subfolder of the repository, measures and decides as from the root", () => {
    const dir = initRulesRepo(SHELL_BRANCH, OVERSIZED_RULE_TEXT);
    const subfolder = join(dir, "src");
    const { decision, outcome, text } = measure(dir, { task: RULE_TASK_ID }, undefined, subfolder);
    expect(decision).toBe("deny");
    expect(outcome).toBe("decided");
    expect(text).toContain(BREACH);
  });

  test("refuses growth past the threshold, measured from the two commits", () => {
    const dir = initRulesRepo(SHELL_BRANCH);
    const { decision, outcome, text } = measure(dir, byWorkspace, "task/mt-2");
    expect(decision).toBe("deny");
    expect(outcome).toBe("decided");
    expect(text).toContain("grows CLAUDE.md by 8000 bytes");
  });

  test("refuses in one answer, saying it could not measure, when the compiler cannot run", () => {
    // Two JSON objects on stdout do not parse as one, and the refusal would be lost with them.
    const dir = initRulesRepo(SHELL_BRANCH, undefined, false);
    const { decision, outcome, text } = measure(dir, byWorkspace, "task/mt-2");
    expect(decision).toBe("deny");
    expect(outcome).toBe("crashed");
    expect(text).toContain("could not measure");
    expect(text).toContain("the compile of head");
    expect(text).toContain("MINSKY_SKIP_SIZE_JUSTIFICATION=1");
  });
});

// ---------------------------------------------------------------------------
// Subprocess — no pull request to check
// ---------------------------------------------------------------------------

describe(`${REVIEW_GATE}: refuses when it has no pull request to check`, () => {
  const byWorkspace = CAPTURED.sessionIdInvoked.toolInput;
  const CLEAN_CODEX_BRANCH = "codex/mt-8-clean";
  const CLEAN_CODEX_TASK = "mt#8";

  function review(toolInput: Record<string, unknown>, cwd: string, branch?: string) {
    const { stdout, entries } = runGate(REVIEW_GATE, hookInput(toolInput, cwd), branch);
    const answer = (stdout ? JSON.parse(stdout) : {}) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    return { entry: entries[0], ...answer.hookSpecificOutput };
  }

  test("GitHub says there is none: a verdict", () => {
    const { entry, permissionDecision, permissionDecisionReason } = review(
      byWorkspace,
      shellRepo,
      "task/mt-9"
    );
    expect(permissionDecision).toBe("deny");
    expect(entry).toMatchObject({ decision: "deny", guardOutcome: "decided" });
    for (const part of ["task/mt-9", "example/fixture", "gh auth status"])
      expect(permissionDecisionReason).toContain(part);
    // The workspace is named already, so there is no better selector to point to.
    expect(permissionDecisionReason).not.toContain("Codex");
  });

  test("GitHub could not be asked: a failure, with what gh said", () => {
    const { entry, permissionDecision, permissionDecisionReason } = review(
      { task: "mt#503" },
      shellRepo
    );
    expect(permissionDecision).toBe("deny");
    expect(entry).toMatchObject({ decision: "deny", guardOutcome: "crashed" });
    for (const part of ["task/mt-503", "example/fixture", "HTTP 503", "gh auth status"])
      expect(permissionDecisionReason).toContain(part);
  });

  test("only a task whose pull request is on a Codex branch: points to sessionId", () => {
    const { entry, permissionDecisionReason } = review({ task: CLEAN_CODEX_TASK }, shellRepo);
    expect(entry).toMatchObject({ decision: "deny", guardOutcome: "decided" });
    expect(permissionDecisionReason).toContain("task/mt-8");
    expect(permissionDecisionReason).toContain("Codex");
    expect(permissionDecisionReason).toContain("`sessionId`");
  });

  test("the same with the sessionId of its workspace: passes", () => {
    for (const toolInput of [byWorkspace, { ...byWorkspace, task: CLEAN_CODEX_TASK }]) {
      expect(review(toolInput, shellRepo, CLEAN_CODEX_BRANCH).entry).toMatchObject({
        decision: "allow",
        guardOutcome: "decided",
      });
    }
  });

  test("the repository cannot be read: a failure, and names the folder", () => {
    const { entry, permissionDecisionReason } = review({ task: "mt#2" }, mainBranchRepo);
    expect(entry).toMatchObject({ decision: "deny", guardOutcome: "crashed" });
    for (const part of [mainBranchRepo, "origin", "`sessionId`"])
      expect(permissionDecisionReason).toContain(part);
  });

  const OTHER_GATES = [EVIDENCE_GATE, "require-deploy-verification-before-merge", GROWTH_GATE];

  test.each([...OTHER_GATES, OOB_GATE])(
    "%s: does not refuse as well when there is none",
    (gate) => {
      const { entries } = runGate(gate, hookInput({ task: "mt#9" }, shellRepo));
      expect(entries[0]?.decision).not.toBe("deny");
    }
  );

  // mt#6355: three of them refuse what GitHub did not answer about. The out-of-band guard does not.
  test.each(OTHER_GATES)("%s: refuses when GitHub could not be asked", (gate) => {
    const { entries } = runGate(gate, hookInput({ task: "mt#503" }, shellRepo));
    expect(entries[0]).toMatchObject({ decision: "deny", guardOutcome: "crashed" });
  });

  test(`${OOB_GATE}: does not refuse when GitHub could not be asked`, () => {
    const { entries } = runGate(OOB_GATE, hookInput({ task: "mt#503" }, shellRepo));
    expect(entries[0]?.decision).not.toBe("deny");
  });
});
