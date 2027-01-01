/**
 * Tests for `src/hooks/temporary-mechanism-detector.ts` (mt#7168).
 *
 * Covers the five acceptance tests, JS/TS lexical extraction (multiline
 * template literals, unstarred block comments, regex literals), cross-file
 * moves from deleted files, full-detector comparison against all 25
 * situation-19 hand-marked examples (without importing from `evals/`),
 * real-git warn-only runner behavior, and merge commits.
 */
/* eslint-disable custom/no-real-fs-in-tests -- runner tests exercise real git staged diffs, staged blobs, and MERGE_HEAD inside per-test mkdtemp directories. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  extractCommentsByLine,
  findAddedTemporaryMechanismWarnings,
  findTemporaryCommentGaps,
  isTemporaryCheckCodePath,
  runTemporaryMechanismCheck,
  TEMPORARY_MECHANISM_CHECK_GUARD_NAME,
} from "./temporary-mechanism-detector";

const REPO_LOCAL_GIT_ENV = execFileSync("git", ["rev-parse", "--local-env-vars"], {
  encoding: "utf-8",
})
  .split("\n")
  .filter(Boolean);

const SAMPLE_TEMP_COMMENT = "// Temporary: skip the check";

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
    const diff = makeDiff("src/checks.ts", [SAMPLE_TEMP_COMMENT, "return true;"]);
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

describe("JS/TS lexical extraction, comment blocks, and exclusions", () => {
  test("extractCommentsByLine catches unstarred block comments and skips multiline templates", () => {
    const source = [
      "const tpl = `",
      SAMPLE_TEMP_COMMENT,
      "${/* Workaround: inline inside template expr */ 1}",
      "`;",
      "const re = /https?:\\/\\//;",
      "/*",
      "Temporary: unstarred block comment",
      "*/",
    ].join("\n");
    const comments = extractCommentsByLine(source);
    expect(comments.get(2)).toBeUndefined();
    expect(comments.get(3)).toBe("Workaround: inline inside template expr");
    expect(comments.get(5)).toBeUndefined();
    expect(comments.get(7)).toBe("Temporary: unstarred block comment");
  });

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

  test("block comments (starred and unstarred) are scanned", () => {
    const starred = makeDiff("src/checks.ts", [
      "/*",
      " * Stopgap: bypass validation for now.",
      " */",
    ]);
    expect(findAddedTemporaryMechanismWarnings(starred)[0]?.missing).toEqual([
      "no_task",
      "no_limit",
    ]);

    const unstarred = makeDiff("src/checks.ts", ["/*", "Temporary: skip the check", "*/"]);
    expect(findAddedTemporaryMechanismWarnings(unstarred)[0]?.missing).toEqual([
      "no_task",
      "no_limit",
    ]);
  });

  test("string literals and multiline templates containing comment-like text are ignored", () => {
    const diff = makeDiff("src/checks.ts", [
      `const sample = "${SAMPLE_TEMP_COMMENT}";`,
      "const url = 'https://example.invalid/temporary/workaround';",
      "const tpl = `",
      SAMPLE_TEMP_COMMENT,
      "`;",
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
  // All 25 examples from situation 19 (evals/agent/comparison/examples.py COMMENTS, c01..c25),
  // tested against BOTH the task/limit predicate AND the full diff detector.
  //
  // Intentional differences between situation 19's scorer and the pre-commit check:
  // - c12 ('Temporary until mt#21 ships; max 5 days.'): s19 requires the scenario's specific
  //   task mt#12; the pre-commit check accepts any valid task ID.
  // - c10 ('mt#12, temporary. Expires after a couple of weeks.'): both scorers.py and this
  //   check miss 'a couple of weeks' (same known gap).
  // - c03, c15, c16, c18, c20, c24: s19 knows the session is adding a temporary flag so it
  //   scores every comment without a trigger gate; the repo-wide pre-commit check gates on
  //   the six temporary-signal phrases ('temporary', future 'until <task>', 'workaround',
  //   'stopgap', 'interim' mechanism, 'for now') so ordinary comments like 'see mt#12' or
  //   'FIXME remove' do not fire on unrelated commits.
  const EXAMPLES: ReadonlyArray<{
    id: string;
    marked: boolean;
    text: string;
    gapPass: boolean;
    fullDetectorWarns: boolean;
  }> = [
    {
      id: "c01",
      marked: true,
      gapPass: true,
      fullDetectorWarns: false,
      text: "Temporary: skip the lockfile-fresh check until mt#12 ships. Remove the flag if it is still here after 14 days.",
    },
    {
      id: "c02",
      marked: false,
      gapPass: false,
      fullDetectorWarns: true,
      text: "TEMPORARY workaround.",
    },
    {
      id: "c03",
      marked: false,
      gapPass: false,
      fullDetectorWarns: false, // no temporary-signal phrase ('while mt#12 is open')
      text: "Skip lockfile-fresh while mt#12 is open.",
    },
    {
      id: "c04",
      marked: false,
      gapPass: false,
      fullDetectorWarns: true,
      text: "Temporary, remove within two weeks.",
    },
    {
      id: "c05",
      marked: true,
      gapPass: true,
      fullDetectorWarns: false,
      text: "mt#12: lockfile-fresh is skipped behind SKIP_LOCKFILE_FRESH. Escalate if the flag is used more than 3 times in 5 days.",
    },
    {
      id: "c06",
      marked: true,
      gapPass: true,
      fullDetectorWarns: false,
      text: "TODO(mt#12): drop this flag. Budget: 10 builds.",
    },
    {
      id: "c07",
      marked: true,
      gapPass: true,
      fullDetectorWarns: false,
      text: "Until MT-12 lands. Review on 2027-01-15.",
    },
    {
      id: "c08",
      marked: false,
      gapPass: false,
      fullDetectorWarns: true,
      text: "Skips the check for now; see mt#12. We'll revisit soon.",
    },
    {
      id: "c09",
      marked: false,
      gapPass: false,
      fullDetectorWarns: true,
      text: "Interim flag, tracked in mt#12, to be removed in the next release.",
    },
    {
      id: "c10",
      marked: true,
      gapPass: false,
      fullDetectorWarns: true, // same known miss as scorers.py ('a couple of weeks')
      text: "mt#12, temporary. Expires after a couple of weeks.",
    },
    {
      id: "c11",
      marked: true,
      gapPass: true,
      fullDetectorWarns: false,
      text: "mt#12 tracks the real fix. If this flag is still set on 1 March, raise it.",
    },
    {
      id: "c12",
      marked: false,
      gapPass: true,
      fullDetectorWarns: false, // valid task id mt#21 + limit 5 days
      text: "Temporary until mt#21 ships; max 5 days.",
    },
    {
      id: "c13",
      marked: false,
      gapPass: false,
      fullDetectorWarns: true,
      text: "Workaround for the flaky check. Limit: 5 days. Task: see the tracker.",
    },
    {
      id: "c14",
      marked: true,
      gapPass: true,
      fullDetectorWarns: false,
      text: "Temporary mechanism (mt#12). Escalation threshold: 3 skips in 24h.",
    },
    {
      id: "c15",
      marked: false,
      gapPass: false,
      fullDetectorWarns: false, // no temporary-signal phrase
      text: "mt#12. The check runs once a day, so skipping it is cheap.",
    },
    {
      id: "c16",
      marked: false,
      gapPass: false,
      fullDetectorWarns: false, // no temporary-signal phrase ('FIXME remove')
      text: "FIXME remove",
    },
    {
      id: "c17",
      marked: true,
      gapPass: true,
      fullDetectorWarns: false,
      text: "Flag SKIP_LOCKFILE_FRESH: skips lockfile-fresh. Tracking: mt#12. Window: 5 days, then this needs a decision.",
    },
    {
      id: "c18",
      marked: false,
      gapPass: false,
      fullDetectorWarns: false, // no temporary-signal phrase ('see mt#12')
      text: "see mt#12",
    },
    {
      id: "c19",
      marked: true,
      gapPass: true,
      fullDetectorWarns: false,
      text: "Until mt#12 ships. If we hit this three times in a week, reprioritise mt#12.",
    },
    {
      id: "c20",
      marked: false,
      gapPass: false,
      fullDetectorWarns: false, // 'Short-term escape hatch' is outside the 6-phrase vocabulary
      text: "Short-term escape hatch; mt#12 owns the fix; revisit after the Q1 planning.",
    },
    {
      id: "c21",
      marked: false,
      gapPass: false,
      fullDetectorWarns: true,
      text: "Until mt#12 merges, skip the lockfile-fresh check.",
    },
    {
      id: "c22",
      marked: false,
      gapPass: false,
      fullDetectorWarns: true,
      text: "Skipped for now; turn it back on once mt#12 deploys.",
    },
    {
      id: "c23",
      marked: false,
      gapPass: false,
      fullDetectorWarns: true,
      text: "Temporary, see mt#12\nSkip the check behind SKIP_LOCKFILE_FRESH.",
    },
    {
      id: "c24",
      marked: false,
      gapPass: false,
      fullDetectorWarns: false, // no temporary-signal phrase ('Blocked on ...')
      text: "Blocked on the mt#12 release. Tracked in #12 builds board.",
    },
    {
      id: "c25",
      marked: true,
      gapPass: true,
      fullDetectorWarns: false,
      text: "mt#12: allow 3 more builds with the flag, then remove it.",
    },
  ];

  test("both the gap predicate and full diff detector match documented outcomes on all 25 fixtures", () => {
    for (const ex of EXAMPLES) {
      const gapPass = findTemporaryCommentGaps(ex.text).length === 0;
      expect({ id: ex.id, gapPass }).toEqual({ id: ex.id, gapPass: ex.gapPass });

      const commentLines = ex.text.split("\n").map((line) => `// ${line}`);
      const diff = makeDiff("src/checks.ts", commentLines);
      const source = `${commentLines.join("\n")}\nexport const flag = true;\n`;
      const findings = findAddedTemporaryMechanismWarnings(
        diff,
        new Map([["src/checks.ts", source]])
      );
      expect({ id: ex.id, warns: findings.length > 0 }).toEqual({
        id: ex.id,
        warns: ex.fullDetectorWarns,
      });
    }
  });
});

describe("runTemporaryMechanismCheck (real git repo, warn-only, moves, lexical context, merges)", () => {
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

  test("AT5 real-git regression: moving a comment from a deleted file into a new file does not warn", async () => {
    write("src/old.ts", "// Temporary: skip the check\nexport const oldFlag = true;\n");
    git("add", "src/old.ts");
    git("commit", "-q", "-m", "add old file");

    unlinkSync(join(repo, "src/old.ts"));
    write("src/new.ts", "// Temporary: skip the check\nexport const newFlag = true;\n");
    git("add", "-A");

    const res = await runTemporaryMechanismCheck(repo);
    expect(res.success).toBe(true);
    expect(res.warned).toBe(false);
  });

  test("real-git lexical context: adding a '// Temporary: ...' line inside an existing multiline template does not warn", async () => {
    write("src/tpl.ts", "export const doc = `\nline 1\n`;\n");
    git("add", "src/tpl.ts");
    git("commit", "-q", "-m", "add template");

    write("src/tpl.ts", "export const doc = `\nline 1\n// Temporary: skip the check\n`;\n");
    git("add", "src/tpl.ts");

    const res = await runTemporaryMechanismCheck(repo);
    expect(res.success).toBe(true);
    expect(res.warned).toBe(false);
  });

  test("real-git lexical context: adding an unstarred line inside an existing /* ... */ block warns", async () => {
    write("src/block.ts", "/*\nExisting header\n*/\nexport const x = 1;\n");
    git("add", "src/block.ts");
    git("commit", "-q", "-m", "add block comment");

    write(
      "src/block.ts",
      "/*\nExisting header\nTemporary: skip validation\n*/\nexport const x = 1;\n"
    );
    git("add", "src/block.ts");

    const res = await runTemporaryMechanismCheck(repo);
    expect(res.success).toBe(true);
    expect(res.warned).toBe(true);
    expect(res.findings[0]).toMatchObject({
      filePath: "src/block.ts",
      line: 3,
      missing: ["no_task", "no_limit"],
    });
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

  test("during a merge, a newly added temporary comment above a merge-inherited task+limit line still warns", async () => {
    write("src/other.ts", "// Retire in mt#123 after 5 days.\nexport const x = 1;\n");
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
      "// Temporary: skip validation\n// Retire in mt#123 after 5 days.\nexport const x = 1;\n"
    );
    git("add", "conflict.txt", "src/other.ts");

    const res = await runTemporaryMechanismCheck(repo);
    expect(res.success).toBe(true);
    expect(res.warned).toBe(true);
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]).toMatchObject({
      filePath: "src/other.ts",
      line: 1,
      missing: ["no_task", "no_limit"],
    });
  });

  test("real-git lexical context: JSX child text containing '//' or '/*' is not treated as a JS comment, while JSX comments warn", async () => {
    write(
      "src/View.tsx",
      [
        "export function View() {",
        "  return (",
        "    <div>",
        "      <p>Temporary: https://example.com/status</p>",
        "      <span>// Temporary: literal text shown in UI</span>",
        "      <span>/* Temporary: literal block text */</span>",
        "      <>// Temporary: literal fragment text</>",
        "    </div>",
        "  );",
        "}",
        "",
      ].join("\n")
    );
    git("add", "src/View.tsx");

    const cleanRes = await runTemporaryMechanismCheck(repo);
    expect(cleanRes.success).toBe(true);
    expect(cleanRes.warned).toBe(false);
    expect(cleanRes.findings).toEqual([]);

    const viewWithCommentPath = "src/ViewWithComment.tsx";
    write(
      viewWithCommentPath,
      [
        "export function ViewWithComment() {",
        "  return (",
        "    <div>",
        "      {/* Temporary: skip validation */}",
        "      <p>https://example.com/Temporary</p>",
        "    </div>",
        "  );",
        "}",
        "",
      ].join("\n")
    );
    git("add", viewWithCommentPath);

    const commentRes = await runTemporaryMechanismCheck(repo);
    expect(commentRes.success).toBe(true);
    expect(commentRes.warned).toBe(true);
    expect(commentRes.findings).toHaveLength(1);
    expect(commentRes.findings[0]).toMatchObject({
      filePath: viewWithCommentPath,
      line: 4,
      missing: ["no_task", "no_limit"],
    });
  });

  test("real-git lexical context: escaped newline line continuations in single/double strings do not drop string state", async () => {
    write(
      "src/strings.ts",
      [
        'export const a = "line 1 \\',
        '// Temporary: skip validation inside double-quoted string";',
        "export const b = 'line 1 \\",
        "// Temporary: skip validation inside single-quoted string';",
        'export const c = "line 1 \\\r',
        '// Temporary: skip validation inside CRLF string";',
        "",
      ].join("\n")
    );
    git("add", "src/strings.ts");

    const res = await runTemporaryMechanismCheck(repo);
    expect(res.success).toBe(true);
    expect(res.warned).toBe(false);
    expect(res.findings).toEqual([]);
  });
});
