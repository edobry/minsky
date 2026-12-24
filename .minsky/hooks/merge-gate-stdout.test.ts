/**
 * What a check that refuses a call puts on stdout (mt#6007).
 *
 * Claude Code drops a PreToolUse hook's whole output when stdout holds anything besides one JSON
 * object, so an audit line written there takes the refusal after it with it. Each hook runs as its
 * own process against `tests/fixtures/merge-gate-forge.ts`, with its own state folder.
 */

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- real subprocesses need real repositories and state folders
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
// eslint-disable-next-line custom/no-real-fs-in-tests -- same justification: a real OS temp dir
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractMergeFromGhApiCommand } from "./block-out-of-band-merge";
import { makeStandInCli } from "./test-support/stand-in-cli";
import {
  privateHomeEnvironment,
  TRANSPILER_CACHE_OFF,
} from "../../src/utils/test-utils/private-home";

const FORGE = join(import.meta.dir, "../../tests/fixtures/merge-gate-forge.ts");
const REVIEW_GATE = "require-review-before-merge";
const DEPLOY_GATE = "require-deploy-verification-before-merge";
const OOB_GATE = "block-out-of-band-merge";
const BYPASS_CHECKS_GATE = "require-checks-on-bypass-merge";
const LOOP_GATE = "loop-preflight-pr-merge-check";
const PARALLEL_GATE = "parallel-work-guard";
const FRESHNESS_GATE = "check-branch-fresh";
const MERGE_TOOL = "mcp__minsky__session_pr_merge";
const SKIP_SMOKE_CHECK = "MINSKY_SKIP_SMOKE_CHECK";
const SKIP_REQUIRED_CHECKS = "MINSKY_SKIP_REQUIRED_CHECKS";
const REQUIRED_CHECK_REFUSAL = "fixture-required";

let repo: string;
let otherRepo: string;
// What a refusing check starts in place of the installed CLI: see `makeStandInCli`.
const standInCli = makeStandInCli();

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
}

function initRepo(origin: string): string {
  const dir = mkdtempSync(join(tmpdir(), "mt6007-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  git(dir, "remote", "add", "origin", origin);
  // Without this the default-branch lookup asks the remote over the network.
  git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return dir;
}

beforeAll(() => {
  repo = initRepo("https://github.com/example/fixture.git");
  otherRepo = initRepo("https://github.com/example/other.git");
});

afterAll(() => {
  // eslint-disable-next-line custom/no-real-fs-in-tests -- cleanup of the real dirs created above
  for (const d of [repo, otherRepo]) if (d) rmSync(d, { recursive: true, force: true });
  standInCli.remove();
});

function run(
  hook: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  env: Record<string, string> = {},
  cwd: string = repo
): { stdout: string; stderr: string; stateDir: string } {
  const stateDir = mkdtempSync(join(tmpdir(), "mt6007-state-"));
  try {
    const input = {
      session_id: "00000000-0000-4000-8000-00000000000a",
      tool_name: toolName,
      tool_input: toolInput,
      cwd,
    };
    const result = Bun.spawnSync(["bun", "--preload", FORGE, join(import.meta.dir, `${hook}.ts`)], {
      // Bun's types pin `stdin` to "ignore"; the runtime takes data (mt#2900).
      stdin: new TextEncoder().encode(JSON.stringify(input)) as unknown as "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: privateHomeEnvironment(stateDir, {
        PATH: standInCli.path(),
        GH_CONFIG_DIR: stateDir,
        MINSKY_STATE_DIR: stateDir,
        ...env,
      }),
    });
    return { stdout: result.stdout.toString(), stderr: result.stderr.toString(), stateDir };
  } finally {
    // eslint-disable-next-line custom/no-real-fs-in-tests -- cleanup of the isolated state dir
    rmSync(stateDir, { recursive: true, force: true });
  }
}

/** The whole of stdout must be the refusal, as Claude Code reads it. */
function expectRefusal(stdout: string, reason: string): void {
  const parsed = JSON.parse(stdout);
  expect(parsed.hookSpecificOutput.permissionDecision).toBe("deny");
  expect(parsed.hookSpecificOutput.permissionDecisionReason).toContain(reason);
}

describe("a refusal is the only thing on stdout", () => {
  test("review check: smoke override, then a failed required check", () => {
    const r = run(REVIEW_GATE, MERGE_TOOL, { task: "mt#4" }, { [SKIP_SMOKE_CHECK]: "1" });
    expectRefusal(r.stdout, REQUIRED_CHECK_REFUSAL);
    expect(r.stderr).toContain("smoke check skipped");
  });

  test("review check: bundle and typecheck overrides, then a failed required check", () => {
    const r = run(
      REVIEW_GATE,
      MERGE_TOOL,
      { task: "mt#4" },
      { MINSKY_SKIP_BUNDLE_SMOKE: "1", MINSKY_SKIP_TYPECHECK_INFRA: "1" }
    );
    expectRefusal(r.stdout, REQUIRED_CHECK_REFUSAL);
    expect(r.stderr).toContain("bundle-boot smoke skipped");
    expect(r.stderr).toContain("typecheck-infra gate skipped");
  });

  test("review check: gh cannot read the CI results, no override", () => {
    const r = run(REVIEW_GATE, MERGE_TOOL, { task: "mt#5" });
    expectRefusal(r.stdout, REQUIRED_CHECK_REFUSAL);
    expect(r.stderr).toContain("check_runs_list fallback");
  });

  test("deploy check: usability override, then a missing deploy verification", () => {
    const r = run(
      DEPLOY_GATE,
      MERGE_TOOL,
      { task: "mt#2" },
      { MINSKY_SKIP_USABILITY_CLAIM_CHECK: "1" }
    );
    expectRefusal(r.stdout, "Deploy verification");
    expect(r.stderr).toContain("usability-claim gate skipped");
  });

  test("bypass-merge CI check: gh cannot read the CI results", () => {
    const command = "gh api -X PUT repos/example/fixture/pulls/5/merge";
    const r = run(BYPASS_CHECKS_GATE, "Bash", { command });
    expectRefusal(r.stdout, REQUIRED_CHECK_REFUSAL);
    expect(r.stderr).toContain("check_runs_list fallback");
  });

  test("loop check: a lookup warning, then a merged pull request", () => {
    const r = run(LOOP_GATE, "Skill", { skill: "loop", args: "watch PR #7 and PR #9" });
    expectRefusal(r.stdout, "#7");
    expect(r.stderr).toContain("Could not check PR #9");
  });

  test("parallel-work check: an informational line, then an overlapping pull request", () => {
    const r = run(PARALLEL_GATE, "mcp__minsky__tasks_dispatch", {
      taskId: "mt#99",
      scope: "src/fixture.ts",
    });
    expectRefusal(r.stdout, "src/fixture.ts");
    expect(r.stderr).toContain("'scope' parameter");
  });
});

describe("the CLI call that a refusing check does not wait for", () => {
  test("reaches the stand-in, and inherits the setting that switches Bun's cache off", async () => {
    const r = run(REVIEW_GATE, MERGE_TOOL, { task: "mt#5" });
    expectRefusal(r.stdout, REQUIRED_CHECK_REFUSAL);

    const call = await standInCli.callFrom(r.stateDir);
    expect(call.args).toStartWith("events emit hook.fired");
    // The installed CLI, where a hook finds it before the stand-in, writes Bun's cache under HOME
    // after the state folder's removal and so makes the folder again. With the cache off it has
    // nothing to write. That a Bun child then leaves its home empty is shown with a real child in
    // src/utils/test-utils/private-home.test.ts.
    expect(call.cacheSetting).toBe(TRANSPILER_CACHE_OFF);
  });
});

describe("an override line without a refusal stays visible", () => {
  test("review check", () => {
    const r = run(
      REVIEW_GATE,
      MERGE_TOOL,
      { task: "mt#4" },
      { [SKIP_SMOKE_CHECK]: "1", [SKIP_REQUIRED_CHECKS]: "1" }
    );
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("smoke check skipped");
    expect(r.stderr).toContain("required-checks status check skipped");
  });

  test("deploy check", () => {
    const r = run(DEPLOY_GATE, MERGE_TOOL, { task: "mt#2" }, { MINSKY_SKIP_DEPLOY_VERIFY: "1" });
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("deploy-verification gate skipped");
  });
});

describe("out-of-band check on a gh api merge", () => {
  test("a command that names no repository leaves it to the folder", () => {
    const placeholder = "gh api -X PUT repos/{owner}/{repo}/pulls/2/merge";
    expect(extractMergeFromGhApiCommand(placeholder)).toEqual({ repo: null, prNumber: 2 });
    expect(extractMergeFromGhApiCommand('gh api -X PUT "repos/$REPO/pulls/2/merge"')).toEqual({
      repo: null,
      prNumber: 2,
    });
    const r = run(OOB_GATE, "Bash", { command: placeholder });
    expectRefusal(r.stdout, "PR #2");
  });

  test("a chained command: number and repository come from the same call", () => {
    const command =
      "gh api -X PUT repos/{owner}/{repo}/pulls/2/merge && gh api -X PUT repos/example/other/pulls/3/merge";
    const r = run(OOB_GATE, "Bash", { command });
    expectRefusal(r.stdout, "PR #2");
  });

  test("reads the repository the command names, not the folder's", () => {
    const command = "gh api PUT repos/example/fixture/pulls/2/merge";
    const r = run(OOB_GATE, "Bash", { command }, {}, otherRepo);
    expectRefusal(r.stdout, "PR #2");
  });
});

test("the freshness check's note about a running merge is the only thing on stdout", () => {
  const merging = initRepo("https://github.com/example/fixture.git");
  try {
    // eslint-disable-next-line custom/no-real-fs-in-tests -- git's own marker of a running merge
    writeFileSync(join(merging, ".git", "MERGE_HEAD"), `${"0".repeat(40)}\n`);
    const { stdout, stderr } = run(
      FRESHNESS_GATE,
      "mcp__minsky__session_commit",
      { message: "fix: a test commit" },
      {},
      merging
    );
    const answer = JSON.parse(stdout);
    expect(answer.hookSpecificOutput.additionalContext).toContain("merge-in-progress");
    expect(stderr).toContain("merge-in-progress");
  } finally {
    // eslint-disable-next-line custom/no-real-fs-in-tests -- cleanup of the real dir created above
    rmSync(merging, { recursive: true, force: true });
  }
});
