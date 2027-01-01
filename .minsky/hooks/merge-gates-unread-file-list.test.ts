// What each caller of the shared PR lookup does when GitHub does not give the file list
// (mt#6342), or does not answer about the pull request itself (mt#6355).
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
/** What the fixture forge says when it does not answer. */
const FORGE_REASON = "Service Unavailable (HTTP 503)";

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
    const stderr = result.stderr.toString();
    const filesAsked = [...stderr.matchAll(/^\[fixture-forge\] files=\d+ limit=(\d+)/gm)];
    return {
      stdout: result.stdout.toString(),
      entry: entries[0],
      asks: filesAsked.length,
      listLimits: filesAsked.map((match) => Number(match[1])),
      lookups: [...stderr.matchAll(/^\[fixture-forge\] head=/gm)].length,
    };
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

// An unanswered lookup still refuses the original merge. Recovery uses the
// unchanged checks, so it does not require a new grant merely to try them.
function expectLookupGuidance(stdout: string) {
  expect(stdout).toContain("Merge again once GitHub answers");
  expect(stdout).toContain("nothing was written");
  expect(stdout).toContain("unchanged scope");
  expect(stdout).toContain("every original check");
  expect(stdout).not.toContain("permission for the refused step");
  expect(stdout).not.toContain("MERGE_EVIDENCE");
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
    if (gate === EVIDENCE_GATE) expectLookupGuidance(stdout);
    expect(stdout).toContain(FORGE_REASON);
  });

  test("asks once more, then judges the list it got", () => {
    const { stdout, entry, asks } = merge(gate, "mt#11");

    expect(asks).toBe(2);
    expect(entry).toMatchObject({ decision: "deny", guardOutcome: "decided" });
    expect(stdout).toContain(readListRefusal);
    expect(stdout).not.toContain("could not look");
  });

  test("gives the second ask for the list no more time than the first", () => {
    const { listLimits } = merge(gate, "mt#10");

    expect(listLimits).toEqual([15000, 15000]);
  });

  test("lets through what no file list could refuse, with a warning", () => {
    const { stdout, entry } = merge(gate, "mt#12");

    expect(entry).toMatchObject({ decision: "warn", guardOutcome: "crashed" });
    expect(stdout).toContain("could not be read");
    expect(stdout).not.toContain('"deny"');
  });
});

/** `mt#503` is never answered for, `mt#999` has no pull request, `mt#13` answers at the second ask. */
describe.each([
  {
    gate: "require-growth-justification-before-merge",
    wayThrough: "MINSKY_SKIP_SIZE_JUSTIFICATION=1",
  },
  { gate: EVIDENCE_GATE, wayThrough: "Merge again once GitHub answers" },
  { gate: DEPLOY_GATE, wayThrough: "MINSKY_SKIP_DEPLOY_VERIFY=1" },
])("$gate, the pull request lookup", ({ gate, wayThrough }) => {
  test("refuses when GitHub does not answer twice, and says the way through", () => {
    const { stdout, entry, lookups } = merge(gate, "mt#503");

    expect(lookups).toBe(2);
    expect(entry).toMatchObject({ decision: "deny", guardOutcome: "crashed" });
    expect(stdout).toContain("could not look up the pull request of mt#503");
    expect(stdout).toContain(FORGE_REASON);
    expect(stdout).toContain(wayThrough);
    if (gate === EVIDENCE_GATE) expectLookupGuidance(stdout);
  });

  test("warns, and does not ask again, when GitHub answers there is none", () => {
    const { stdout, entry, lookups } = merge(gate, "mt#999");

    expect(lookups).toBe(1);
    expect(entry).toMatchObject({ decision: "warn", guardOutcome: "crashed" });
    expect(stdout).not.toContain('"deny"');
    expect(stdout).not.toContain("could not look");
  });
});

describe.each(GATES)("$gate, a lookup answered at the second ask", ({ gate, readListRefusal }) => {
  test("judges the pull request as usual", () => {
    const { stdout, entry, lookups } = merge(gate, "mt#13");

    expect(lookups).toBe(2);
    expect(entry).toMatchObject({ decision: "deny", guardOutcome: "decided" });
    expect(stdout).toContain(readListRefusal);
    expect(stdout).not.toContain("could not look");
  });
});

// The forge moves the gate's clock 25s on at each lookup of `mt#14` to `mt#16`.
describe(`${EVIDENCE_GATE}, the warn-only checks`, () => {
  const SKIPPED = "The warn-only checks were skipped";

  test.each([
    { after: "a second lookup", task: "mt#14" },
    { after: "a second ask for the file list", task: "mt#16" },
  ])("are skipped when the time is used up after $after, and the refusal stays", ({ task }) => {
    const { stdout, entry } = merge(EVIDENCE_GATE, task);

    expect(stdout).toContain(SKIPPED);
    expect(entry).toMatchObject({ decision: "deny", guardOutcome: "decided" });
  });

  test.each([
    { when: "after a second ask with time left", task: "mt#13" },
    { when: "when the time is used up with everything answered at once", task: "mt#15" },
  ])("run $when", ({ task }) => {
    const { stdout, entry } = merge(EVIDENCE_GATE, task);

    expect(stdout).not.toContain(SKIPPED);
    expect(entry).toMatchObject({ decision: "deny", guardOutcome: "decided" });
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
    expect(stdout).toContain(FORGE_REASON);
    expect(entry).toMatchObject({ decision: "warn", guardOutcome: "crashed" });
  });
});
