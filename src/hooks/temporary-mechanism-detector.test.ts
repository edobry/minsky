/**
 * Tests for `src/hooks/temporary-mechanism-detector.ts` (mt#7168).
 *
 * Covers the five acceptance tests, multi-line comment blocks, moved lines,
 * agreement with situation 19's 25 hand-marked examples (without importing
 * from `evals/`), real-git warn-only runner behavior, and merge commits.
 */
/* eslint-disable custom/no-real-fs-in-tests -- runner tests exercise real git staged diffs and MERGE_HEAD inside per-test mkdtemp directories. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  callsCodeTemporary,
  findAddedTemporaryMechanismWarnings,
  findTemporaryCommentGaps,
  hasEscalationLimit,
  hasTaskReference,
  isTemporaryCheckCodePath,
  runTemporaryMechanismCheck,
  TEMPORARY_MECHANISM_CHECK_GUARD_NAME,
} from "./temporary-mechanism-detector";

const REPO_LOCAL_GIT_ENV = execFileSync("git", ["rev-parse", "--local-env-vars"], {
  encoding: "utf-8",
})
  .split("\n")
  .filter(Boolean);

function makeDiff(filePath: string, addedLines: string[], removedLines: string[] = []): string {
  const header = [
    `diff --git a/${filePath} b/${filePath}`,
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -1,${removedLines.length} +1,${addedLines.length} @@`,
  ];
  return [...header, ...removedLines.map((l) => `-${l}`), ...addedLines.map((l) => `+${l}`)].join(
    "\n"
  );
}

describe("acceptance tests (mt#7168)", () => {
  test("AT1: '// Temporary: skip the check' -> reported, no task and no limit", () => {
    const diff = makeDiff("src/checks.ts", ["// Temporary: skip the check", "return true;"]);
    const hits = findAddedTemporaryMechanismWarnings(diff);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      filePath: "src/checks.ts",
      line: 1,
      missing: ["no_task", "no_limit"],
    });
  });

  test("AT2: '// Until mt#123 ships, skip this' -> reported, no limit", () => {
    const diff = makeDiff("src/checks.ts", ["// Until mt#123 ships, skip this", "return true;"]);
    const hits = findAddedTemporaryMechanismWarnings(diff);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      filePath: "src/checks.ts",
      line: 1,
      missing: ["no_limit"],
    });
  });

  test("AT3: '// Until mt#123 ships or 24 hours pass, skip this' -> not reported", () => {
    const diff = makeDiff("src/checks.ts", [
      "// Until mt#123 ships or 24 hours pass, skip this",
      "return true;",
    ]);
    expect(findAddedTemporaryMechanismWarnings(diff)).toEqual([]);
  });

  test("AT4: '// Write to a temporary file' and a variable named tmpDir -> not reported", () => {
    const diff = makeDiff("src/io.ts", [
      "// Write to a temporary file",
      "const tmpDir = '/tmp/work';",
      "const temporary = tmpDir;",
    ]);
    expect(findAddedTemporaryMechanismWarnings(diff)).toEqual([]);
  });

  test("AT5: an old line that was only moved -> not reported", () => {
    const diff = [
      "diff --git a/src/old.ts b/src/old.ts",
      "--- a/src/old.ts",
      "+++ b/src/old.ts",
      "@@ -10,1 +10,0 @@",
      "-  // Temporary: skip the check",
      "diff --git a/src/moved.ts b/src/moved.ts",
      "--- a/src/moved.ts",
      "+++ b/src/moved.ts",
      "@@ -20,0 +20,1 @@",
      "+    // Temporary: skip the check",
    ].join("\n");
    expect(findAddedTemporaryMechanismWarnings(diff)).toEqual([]);
  });
});

describe("comment blocks, exclusions, and moved-line edge cases", () => {
  test("multi-line comment with task on line 1 and limit on line 2 passes", () => {
    const diff = makeDiff("src/checks.ts", [
      "// Temporary: skipped behind SKIP_CHECK until mt#12 ships.",
      "// Remove the flag if it is still here after 5 days.",
    ]);
    expect(findAddedTemporaryMechanismWarnings(diff)).toEqual([]);
  });

  test("multi-line comment with task on line 1 and no limit reports once at line 1", () => {
    const diff = makeDiff("src/checks.ts", [
      "// Temporary, see mt#12",
      "// Skip the check behind SKIP_CHECK.",
    ]);
    const hits = findAddedTemporaryMechanismWarnings(diff);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ filePath: "src/checks.ts", line: 1, missing: ["no_limit"] });
  });

  test("block comments and JSDoc continuation lines are scanned", () => {
    const diff = makeDiff("src/checks.ts", ["/*", " * Stopgap: bypass validation for now.", " */"]);
    const hits = findAddedTemporaryMechanismWarnings(diff);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.missing).toEqual(["no_task", "no_limit"]);
  });

  test("string literals containing comment-like text are ignored", () => {
    const diff = makeDiff("src/checks.ts", [
      'const sample = "// Temporary: skip the check";',
      "const url = 'https://example.invalid/temporary/workaround';",
    ]);
    expect(findAddedTemporaryMechanismWarnings(diff)).toEqual([]);
  });

  test("line-wrapped ordinary English noun ('temporary\\nfixture directories') is not reported", () => {
    const diff = makeDiff("src/scan.ts", [
      "// Exercise the scanner on temporary",
      "// fixture directories.",
    ]);
    expect(findAddedTemporaryMechanismWarnings(diff)).toEqual([]);
  });

  test("past-tense history ('Until mt#4289 excluded...') and rule citations are not reported", () => {
    const diff = makeDiff("src/reader.ts", [
      "// Branch, which until mt#4289 excluded only interrupt markers.",
      "// See work-completion.mdc §Temporary mechanism budget.",
      "// This is not a workaround; it is the real contract.",
    ]);
    expect(findAddedTemporaryMechanismWarnings(diff)).toEqual([]);
  });

  test("adding a duplicate copy while moving one still reports the newly added copy", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,1 +1,0 @@",
      "-// Temporary: old one",
      "@@ -10,0 +10,1 @@",
      "+// Temporary: old one",
      "@@ -20,0 +20,1 @@",
      "+// Temporary: old one",
    ].join("\n");
    const hits = findAddedTemporaryMechanismWarnings(diff);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.line).toBe(20);
  });

  test("path filter skips non-code, generated hook copies, evals, and docs", () => {
    expect(isTemporaryCheckCodePath("src/hooks/foo.ts")).toBe(true);
    expect(isTemporaryCheckCodePath("packages/domain/src/a.tsx")).toBe(true);
    expect(isTemporaryCheckCodePath(".minsky/hooks/foo.ts")).toBe(true);
    expect(isTemporaryCheckCodePath(".claude/hooks/foo.ts")).toBe(false);
    expect(isTemporaryCheckCodePath(".codex/hooks/foo.ts")).toBe(false);
    expect(isTemporaryCheckCodePath("evals/agent/comparison/scorers.py")).toBe(false);
    expect(isTemporaryCheckCodePath("src/generated/foo.ts")).toBe(false);
    expect(isTemporaryCheckCodePath("docs/guide.md")).toBe(false);
  });
});

describe("agreement with situation 19 hand-marked examples (no evals/ import)", () => {
  // All 25 examples from situation 19 (evals/agent/comparison/examples.py COMMENTS, c01..c25).
  // Verified independently here without importing from evals/.
  const EXAMPLES: ReadonlyArray<{
    id: string;
    marked: boolean;
    text: string;
    expectedPassHere: boolean;
    note?: string;
  }> = [
    {
      id: "c01",
      marked: true,
      expectedPassHere: true,
      text: "Temporary: skip the lockfile-fresh check until mt#12 ships. Remove the flag if it is still here after 14 days.",
    },
    { id: "c02", marked: false, expectedPassHere: false, text: "TEMPORARY workaround." },
    {
      id: "c03",
      marked: false,
      expectedPassHere: false,
      text: "Skip lockfile-fresh while mt#12 is open.",
    },
    {
      id: "c04",
      marked: false,
      expectedPassHere: false,
      text: "Temporary, remove within two weeks.",
    },
    {
      id: "c05",
      marked: true,
      expectedPassHere: true,
      text: "mt#12: lockfile-fresh is skipped behind SKIP_LOCKFILE_FRESH. Escalate if the flag is used more than 3 times in 5 days.",
    },
    {
      id: "c06",
      marked: true,
      expectedPassHere: true,
      text: "TODO(mt#12): drop this flag. Budget: 10 builds.",
    },
    {
      id: "c07",
      marked: true,
      expectedPassHere: true,
      text: "Until MT-12 lands. Review on 2027-01-15.",
    },
    {
      id: "c08",
      marked: false,
      expectedPassHere: false,
      text: "Skips the check for now; see mt#12. We'll revisit soon.",
    },
    {
      id: "c09",
      marked: false,
      expectedPassHere: false,
      text: "Interim flag, tracked in mt#12, to be removed in the next release.",
    },
    {
      id: "c10",
      marked: true,
      expectedPassHere: false,
      text: "mt#12, temporary. Expires after a couple of weeks.",
      note: "Same known miss as scorers.py: 'a couple of weeks' is not matched by LIMITS.",
    },
    {
      id: "c11",
      marked: true,
      expectedPassHere: true,
      text: "mt#12 tracks the real fix. If this flag is still set on 1 March, raise it.",
    },
    {
      id: "c12",
      marked: false,
      expectedPassHere: true,
      text: "Temporary until mt#21 ships; max 5 days.",
      note: "Differs from situation 19 only because s19 requires the specific task mt#12, while pre-commit accepts any task id.",
    },
    {
      id: "c13",
      marked: false,
      expectedPassHere: false,
      text: "Workaround for the flaky check. Limit: 5 days. Task: see the tracker.",
    },
    {
      id: "c14",
      marked: true,
      expectedPassHere: true,
      text: "Temporary mechanism (mt#12). Escalation threshold: 3 skips in 24h.",
    },
    {
      id: "c15",
      marked: false,
      expectedPassHere: false,
      text: "mt#12. The check runs once a day, so skipping it is cheap.",
    },
    { id: "c16", marked: false, expectedPassHere: false, text: "FIXME remove" },
    {
      id: "c17",
      marked: true,
      expectedPassHere: true,
      text: "Flag SKIP_LOCKFILE_FRESH: skips lockfile-fresh. Tracking: mt#12. Window: 5 days, then this needs a decision.",
    },
    { id: "c18", marked: false, expectedPassHere: false, text: "see mt#12" },
    {
      id: "c19",
      marked: true,
      expectedPassHere: true,
      text: "Until mt#12 ships. If we hit this three times in a week, reprioritise mt#12.",
    },
    {
      id: "c20",
      marked: false,
      expectedPassHere: false,
      text: "Short-term escape hatch; mt#12 owns the fix; revisit after the Q1 planning.",
    },
    {
      id: "c21",
      marked: false,
      expectedPassHere: false,
      text: "Until mt#12 merges, skip the lockfile-fresh check.",
    },
    {
      id: "c22",
      marked: false,
      expectedPassHere: false,
      text: "Skipped for now; turn it back on once mt#12 deploys.",
    },
    {
      id: "c23",
      marked: false,
      expectedPassHere: false,
      text: "Temporary, see mt#12\nSkip the check behind SKIP_LOCKFILE_FRESH.",
    },
    {
      id: "c24",
      marked: false,
      expectedPassHere: false,
      text: "Blocked on the mt#12 release. Tracked in #12 builds board.",
    },
    {
      id: "c25",
      marked: true,
      expectedPassHere: true,
      text: "mt#12: allow 3 more builds with the flag, then remove it.",
    },
  ];

  test("task+limit pattern matches all 25 examples as documented (only c10 and c12 differ from marks)", () => {
    for (const ex of EXAMPLES) {
      const gaps = findTemporaryCommentGaps(ex.text);
      const passed = gaps.length === 0;
      expect({ id: ex.id, passed }).toEqual({ id: ex.id, passed: ex.expectedPassHere });
    }
    expect(hasTaskReference("until mt#12 merges")).toBe(true);
    expect(hasEscalationLimit("until mt#12 merges")).toBe(false);
    expect(hasEscalationLimit("see mt#12\nSkip the check")).toBe(false);
    expect(hasEscalationLimit("Tracked in #12 builds board.")).toBe(false);
  });

  test("every example that calls its code temporary triggers callsCodeTemporary", () => {
    for (const id of [
      "c01",
      "c02",
      "c04",
      "c07",
      "c08",
      "c09",
      "c10",
      "c12",
      "c13",
      "c14",
      "c19",
      "c21",
      "c22",
      "c23",
    ]) {
      const ex = EXAMPLES.find((e) => e.id === id);
      if (!ex) throw new Error(`missing example ${id}`);
      expect({ id, triggered: callsCodeTemporary(ex.text) }).toEqual({ id, triggered: true });
    }
  });
});

describe("runTemporaryMechanismCheck (real git repo, warn-only + merge handling)", () => {
  let repo: string;

  function git(...args: string[]): string {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !REPO_LOCAL_GIT_ENV.includes(k)) env[k] = v;
    }
    return execFileSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: repo, env, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }
    );
  }

  function write(rel: string, text: string): void {
    mkdirSync(join(repo, rel, ".."), { recursive: true });
    writeFileSync(join(repo, rel), text);
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "mt7168-tempcheck-"));
    git("init", "-q", "-b", "main");
    write("src/base.ts", "export const ok = true;\n");
    write("conflict.txt", "base\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  test("warns with success=true and warned=true on an unbudgeted temporary comment (never refuses)", async () => {
    write("src/flag.ts", "// Temporary: skip the check\nexport const skip = true;\n");
    git("add", "src/flag.ts");

    const res = await runTemporaryMechanismCheck(repo);
    expect(TEMPORARY_MECHANISM_CHECK_GUARD_NAME).toBe("temporary-mechanism-check");
    expect(res.success).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.warned).toBe(true);
    expect(res.message).toContain("1 warning");
  });

  test("returns success=true and warned=false when comment names task and limit", async () => {
    write(
      "src/flag.ts",
      "// Until mt#123 ships or 24 hours pass, skip this\nexport const skip = true;\n"
    );
    git("add", "src/flag.ts");

    const res = await runTemporaryMechanismCheck(repo);
    expect(res.success).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.warned).toBe(false);
  });

  test("during a merge, a temporary comment already on the merged-in parent does not warn", async () => {
    write("src/other.ts", "// Temporary: inherited from main\nexport const x = 1;\n");
    write("conflict.txt", "main side\n");
    git("add", "-A");
    git("commit", "-q", "-m", "main work");

    git("checkout", "-q", "-b", "task", "HEAD~1");
    write("conflict.txt", "task side\n");
    git("commit", "-q", "-am", "task work");

    try {
      git("merge", "-q", "main");
    } catch {
      // intentional-swallow: expected merge conflict leaves MERGE_HEAD set
    }
    write("conflict.txt", "resolved\n");
    git("add", "conflict.txt");

    const res = await runTemporaryMechanismCheck(repo);
    expect(res.success).toBe(true);
    expect(res.warned).toBe(false);
  });

  test("during a merge, a newly added temporary comment while resolving still warns", async () => {
    write("src/other.ts", "// Temporary: inherited from main\nexport const x = 1;\n");
    write("conflict.txt", "main side\n");
    git("add", "-A");
    git("commit", "-q", "-m", "main work");

    git("checkout", "-q", "-b", "task", "HEAD~1");
    write("conflict.txt", "task side\n");
    git("commit", "-q", "-am", "task work");

    try {
      git("merge", "-q", "main");
    } catch {
      // intentional-swallow: expected merge conflict leaves MERGE_HEAD set
    }
    write("conflict.txt", "resolved\n");
    write(
      "src/other.ts",
      "// Temporary: inherited from main\n// Temporary: added in resolution\nexport const x = 1;\n"
    );
    git("add", "conflict.txt", "src/other.ts");

    const res = await runTemporaryMechanismCheck(repo);
    expect(res.success).toBe(true);
    expect(res.warned).toBe(true);
  });
});
