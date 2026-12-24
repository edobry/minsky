// What each caller of the shared file list does when GitHub does not give the list (mt#6342).
// The gates run as their own processes against the fixture forge, so their entry points are
// what is tested.

import { afterAll, describe, expect, test } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- the spawned gates read a real git repo and write a real fire log
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
// eslint-disable-next-line custom/no-real-fs-in-tests -- a real OS temp folder is needed for the spawned gates
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFireLogEntries } from "./fire-log";

const HOOKS_DIR = import.meta.dir;
const FORGE = join(HOOKS_DIR, "../../tests/fixtures/merge-gate-forge.ts");
const REMOTE = "https://github.com/example/fixture.git";

const EVIDENCE_GATE = "require-execution-evidence-before-merge";
const DEPLOY_GATE = "require-deploy-verification-before-merge";
const AFTER_MERGE = "deploy-verification-after-merge";

const repo = mkdtempSync(join(tmpdir(), "mt6342-repo-"));
Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: repo });
Bun.spawnSync(["git", "remote", "add", "origin", REMOTE], { cwd: repo });
/** A refusing gate starts `minsky events emit`; this stand-in keeps the installed CLI out. */
const stubBin = mkdtempSync(join(tmpdir(), "mt6342-bin-"));
// eslint-disable-next-line custom/no-real-fs-in-tests -- a real program for the spawned gates
writeFileSync(join(stubBin, "minsky"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

afterAll(() => {
  // eslint-disable-next-line custom/no-real-fs-in-tests -- cleanup of the folders made above
  for (const dir of [repo, stubBin]) rmSync(dir, { recursive: true, force: true });
});

function runHook(hook: string, input: Record<string, unknown>) {
  const stateDir = mkdtempSync(join(tmpdir(), "mt6342-state-"));
  try {
    const result = Bun.spawnSync(["bun", "--preload", FORGE, join(HOOKS_DIR, `${hook}.ts`)], {
      // Bun's types pin `stdin` to "ignore"; the runtime takes bytes.
      stdin: Buffer.from(
        JSON.stringify({ session_id: "fixture", cwd: repo, ...input })
      ) as unknown as "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: `${stubBin}:${process.env.PATH}`,
        HOME: stateDir,
        GH_CONFIG_DIR: stateDir,
        MINSKY_STATE_DIR: stateDir,
      },
    });
    const logPath = join(stateDir, "fire-log.jsonl");
    // eslint-disable-next-line custom/no-real-fs-in-tests -- the log the spawned gate wrote
    const entries = existsSync(logPath) ? readFireLogEntries({ logPath }) : [];
    const filesAsked = [...result.stderr.toString().matchAll(/^\[fixture-forge\] files=/gm)];
    return { stdout: result.stdout.toString(), entry: entries[0], asks: filesAsked.length };
  } finally {
    // eslint-disable-next-line custom/no-real-fs-in-tests -- cleanup of the folder made above
    rmSync(stateDir, { recursive: true, force: true });
  }
}

function merge(hook: string, task: string) {
  return runHook(hook, {
    hook_event_name: "PreToolUse",
    tool_name: "mcp__minsky__session_pr_merge",
    tool_input: { task },
  });
}

const GATES = [
  { gate: EVIDENCE_GATE, readListRefusal: "PR adds 1 new test file(s)" },
  { gate: DEPLOY_GATE, readListRefusal: "deploy-surface file(s)" },
];

describe.each(GATES)("$gate", ({ gate, readListRefusal }) => {
  test("refuses when the file list is not given twice, and does not report `decided`", () => {
    const { stdout, entry, asks } = merge(gate, "mt#10");

    expect(asks).toBe(2);
    expect(entry).toMatchObject({ decision: "deny", guardOutcome: "crashed" });
    expect(stdout).toContain("could not look at which files PR #10 changes");
    expect(stdout).toContain("Service Unavailable (HTTP 503)");
  });

  test("asks once more, then judges the list it got", () => {
    const { stdout, entry, asks } = merge(gate, "mt#11");

    expect(asks).toBe(2);
    expect(entry).toMatchObject({ decision: "deny", guardOutcome: "decided" });
    expect(stdout).toContain(readListRefusal);
    expect(stdout).not.toContain("could not look");
  });

  test("lets through what no file list could refuse, with a warning", () => {
    const { stdout, entry } = merge(gate, "mt#12");

    expect(entry).toMatchObject({ decision: "warn", guardOutcome: "crashed" });
    expect(stdout).toContain("could not be read");
    expect(stdout).not.toContain('"deny"');
  });
});

describe(AFTER_MERGE, () => {
  test("says it could not read the list", () => {
    const { stdout, entry } = runHook(AFTER_MERGE, {
      hook_event_name: "PostToolUse",
      tool_name: "mcp__minsky__session_pr_merge",
      tool_input: { task: "mt#10" },
      tool_result: {
        success: true,
        result: {
          mergeInfo: { metadata: { pr_url: "https://github.com/example/fixture/pull/10" } },
        },
      },
    });

    expect(stdout).toContain("could not read the file list of PR #10");
    expect(stdout).toContain("Service Unavailable (HTTP 503)");
    expect(entry).toMatchObject({ decision: "warn", guardOutcome: "crashed" });
  });
});
