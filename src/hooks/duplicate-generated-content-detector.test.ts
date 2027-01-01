import { afterEach, beforeEach, describe, test, expect } from "bun:test";
/* eslint-disable custom/no-real-fs-in-tests -- integration cases verify git index + on-disk CLAUDE.md/AGENTS.md duplicate detection in isolated mkdtemp repos (mt#7032). */
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { runMinskyCompile } from "@minsky/domain/compile/compile";
import { PreCommitHook, type HookResult } from "./pre-commit";
import {
  detectMarkdownDuplicateBlocks,
  detectJsonDuplicateEntries,
  detectDuplicateGeneratedContent,
  filterStagedWatchedFiles,
  parseNameStatusZ,
  isDuplicateGeneratedContentOverrideTruthy,
  runDuplicateGeneratedContentCheck,
  DUPLICATE_GENERATED_CONTENT_CHECK_OVERRIDE_ENV,
  WATCHED_GENERATED_FILES,
} from "./duplicate-generated-content-detector";

const MD_FILE = "CLAUDE.md";
const JSON_FILE = "src/generated/completion-manifest.json";

// Reused across the heading-level-noise test pair below.
const SHARED_BODY_LINES = [
  "shared line one",
  "shared line two",
  "shared line three",
  "shared line four",
];

describe("detectMarkdownDuplicateBlocks", () => {
  test("flags two headings with byte-identical bodies", () => {
    const content = [
      "## Section One",
      "line one of body",
      "line two of body",
      "line three of body",
      "line four of body",
      "",
      "## Section Two",
      "line one of body",
      "line two of body",
      "line three of body",
      "line four of body",
    ].join("\n");
    const violations = detectMarkdownDuplicateBlocks(MD_FILE, content);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      filePath: MD_FILE,
      firstLabel: "Section One",
      duplicateLabel: "Section Two",
      kind: "markdown-heading-block",
    });
  });

  test("does not flag distinct section bodies", () => {
    const content = [
      "## One",
      "alpha",
      "beta",
      "gamma",
      "delta",
      "## Two",
      "different",
      "content",
      "here",
      "entirely",
    ].join("\n");
    expect(detectMarkdownDuplicateBlocks(MD_FILE, content)).toHaveLength(0);
  });

  test("skips trivially short duplicate blocks", () => {
    const content = ["## One", "short", "## Two", "short"].join("\n");
    expect(detectMarkdownDuplicateBlocks(MD_FILE, content)).toHaveLength(0);
  });

  test("handles content with no headings", () => {
    expect(
      detectMarkdownDuplicateBlocks(MD_FILE, "just plain text\nno headings here")
    ).toHaveLength(0);
  });

  test("does not flag identical bodies at DIFFERENT heading levels (mt#3299 PR #2392 R1 non-blocking: heading-level noise)", () => {
    const content = [
      "# Top Section",
      ...SHARED_BODY_LINES,
      "## Sub Section",
      ...SHARED_BODY_LINES,
    ].join("\n");
    // A level-1 block and a level-2 block with byte-identical bodies must
    // NOT be flagged — they sit at different structural depths, not the
    // same repeated section.
    expect(detectMarkdownDuplicateBlocks(MD_FILE, content)).toHaveLength(0);
  });

  test("still flags identical bodies at the SAME heading level", () => {
    const content = [
      "## Section One",
      ...SHARED_BODY_LINES,
      "## Section Two",
      ...SHARED_BODY_LINES,
    ].join("\n");
    expect(detectMarkdownDuplicateBlocks(MD_FILE, content)).toHaveLength(1);
  });
});

describe("detectJsonDuplicateEntries", () => {
  test("flags two top-level keys with identical serialized values", () => {
    const bigValue = { description: "a fairly long description string that exceeds the threshold" };
    const content = JSON.stringify({ skillOne: bigValue, skillTwo: bigValue });
    const violations = detectJsonDuplicateEntries(JSON_FILE, content);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      filePath: JSON_FILE,
      firstLabel: "skillOne",
      duplicateLabel: "skillTwo",
      kind: "json-top-level-entry",
    });
  });

  test("does not flag distinct values", () => {
    const content = JSON.stringify({
      a: { description: "a fairly long description string number one here" },
      b: { description: "a fairly different description string number two" },
    });
    expect(detectJsonDuplicateEntries(JSON_FILE, content)).toHaveLength(0);
  });

  test("skips unparseable content", () => {
    expect(detectJsonDuplicateEntries(JSON_FILE, "not json{{{")).toHaveLength(0);
  });

  test("skips array-root JSON", () => {
    expect(detectJsonDuplicateEntries(JSON_FILE, "[1,2,3]")).toHaveLength(0);
  });
});

describe("detectDuplicateGeneratedContent dispatch", () => {
  test("routes .json files to the JSON detector", () => {
    const bigValue = { d: "a fairly long description string that exceeds the threshold" };
    const content = JSON.stringify({ a: bigValue, b: bigValue });
    expect(detectDuplicateGeneratedContent(JSON_FILE, content)).toHaveLength(1);
  });

  test("routes .md files to the markdown detector", () => {
    const content = [
      "## A",
      "one",
      "two",
      "three",
      "four",
      "## B",
      "one",
      "two",
      "three",
      "four",
    ].join("\n");
    expect(detectDuplicateGeneratedContent(MD_FILE, content)).toHaveLength(1);
  });

  test("returns empty for unrecognized extensions", () => {
    expect(detectDuplicateGeneratedContent("some-file.txt", "anything")).toHaveLength(0);
  });
});

describe("filterStagedWatchedFiles", () => {
  test("matches exact watched files", () => {
    const records = WATCHED_GENERATED_FILES.map((f) => ["M", f]);
    expect(filterStagedWatchedFiles(records)).toEqual(WATCHED_GENERATED_FILES as string[]);
  });

  test("matches files under the watched skills directory", () => {
    const records = [["A", ".claude/skills/implement-task/skill.md"]];
    expect(filterStagedWatchedFiles(records)).toEqual([".claude/skills/implement-task/skill.md"]);
  });

  test("ignores unrelated staged files", () => {
    expect(filterStagedWatchedFiles([["M", "src/domain/foo.ts"]])).toHaveLength(0);
  });

  test("handles rename records (uses the new path)", () => {
    expect(filterStagedWatchedFiles([["R100", "old-name.md", "CLAUDE.md"]])).toEqual(["CLAUDE.md"]);
  });
});

/** Build NUL-delimited `git diff --name-status -z` style output from tokens. */
function nulRecord(...tokens: string[]): string {
  return `${tokens.join("\0")}\0`;
}

describe("parseNameStatusZ", () => {
  test("parses plain add/modify records", () => {
    const output = nulRecord("M", "CLAUDE.md", "A", "AGENTS.md");
    expect(parseNameStatusZ(output)).toEqual([
      ["M", "CLAUDE.md"],
      ["A", "AGENTS.md"],
    ]);
  });

  test("parses rename/copy records as 3-token entries", () => {
    const output = nulRecord("R100", "old-name.md", "CLAUDE.md");
    expect(parseNameStatusZ(output)).toEqual([["R100", "old-name.md", "CLAUDE.md"]]);
  });

  test("handles a path containing a space without corruption", () => {
    // The whole point of NUL-delimited parsing: a space inside a path is
    // just a normal character in its token, not a field/record separator.
    const output = nulRecord("M", "docs/a file with spaces.md");
    expect(parseNameStatusZ(output)).toEqual([["M", "docs/a file with spaces.md"]]);
  });

  test("handles empty output", () => {
    expect(parseNameStatusZ("")).toEqual([]);
  });

  test("parses a mix of plain and rename records", () => {
    const output = nulRecord("M", "CLAUDE.md", "R095", "old.md", "new.md", "A", "AGENTS.md");
    expect(parseNameStatusZ(output)).toEqual([
      ["M", "CLAUDE.md"],
      ["R095", "old.md", "new.md"],
      ["A", "AGENTS.md"],
    ]);
  });
});

describe("isDuplicateGeneratedContentOverrideTruthy", () => {
  test("recognizes truthy values", () => {
    expect(isDuplicateGeneratedContentOverrideTruthy("1")).toBe(true);
    expect(isDuplicateGeneratedContentOverrideTruthy("true")).toBe(true);
  });

  test("rejects falsy/undefined values", () => {
    expect(isDuplicateGeneratedContentOverrideTruthy(undefined)).toBe(false);
    expect(isDuplicateGeneratedContentOverrideTruthy("0")).toBe(false);
  });

  test("exports the expected override env-var name", () => {
    expect(DUPLICATE_GENERATED_CONTENT_CHECK_OVERRIDE_ENV).toBe(
      "MINSKY_SKIP_DUPLICATE_GENERATED_CONTENT_CHECK"
    );
  });
});

describe("on-disk CLAUDE.md/AGENTS.md duplicate detection after compile (mt#7032)", () => {
  const DEMO_RULE = ".minsky/rules/demo.mdc";
  let root: string;

  function git(...args: string[]): string {
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    return execFileSync("git", [...identity, "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      encoding: "utf-8",
    });
  }

  function write(path: string, text: string): void {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mt7032-dup-"));
    write(".gitignore", "/CLAUDE.md\n/AGENTS.md\n");
    write(DEMO_RULE, "---\ndescription: Demo\nalwaysApply: true\n---\n\n# Demo\n");
    write("src/app.ts", "export {};\n");
    git("init", "--quiet");
    git("add", "--all");
    git("commit", "--quiet", "--message", "base");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("catches duplicates in unstaged gitignored CLAUDE.md when a rule source is staged", async () => {
    write(DEMO_RULE, "---\ndescription: Demo\nalwaysApply: true\n---\n\n# Demo v2\n");
    git("add", DEMO_RULE);
    write(
      "CLAUDE.md",
      ["## Section One", ...SHARED_BODY_LINES, "", "## Section Two", ...SHARED_BODY_LINES].join(
        "\n"
      )
    );

    const result = await runDuplicateGeneratedContentCheck(root);

    expect(result.success).toBe(false);
    expect(result.message).toContain("1 duplicate(s)");
  });

  test("skips on-disk monolithic scan when commit stages no compile input or watched file", async () => {
    write("src/app.ts", "export const x = 1;\n");
    git("add", "src/app.ts");
    write(
      "CLAUDE.md",
      ["## Section One", ...SHARED_BODY_LINES, "", "## Section Two", ...SHARED_BODY_LINES].join(
        "\n"
      )
    );

    const result = await runDuplicateGeneratedContentCheck(root);

    expect(result.success).toBe(true);
    expect(result.message).toContain("(n/a)");
  });

  test("pre-commit runs duplicate-generated-content-check AFTER compile-check", () => {
    const preCommitSrc = String(readFileSync(join(import.meta.dir, "pre-commit.ts"), "utf-8"));
    const compileIdx = preCommitSrc.indexOf('"compile-check"');
    const dupIdx = preCommitSrc.indexOf('"duplicate-generated-content-check"');
    expect(compileIdx).toBeGreaterThan(-1);
    expect(dupIdx).toBeGreaterThan(compileIdx);
  });

  test("catches duplicates emitted by compile-check from a staged rule edit in the same run (AT4)", async () => {
    write(".minsky/config.yaml", 'compile:\n  targets: ["claude.md"]\n');
    await runMinskyCompile({ workspacePath: root, target: "claude.md" });
    git("add", ".minsky/config.yaml");
    git("commit", "--quiet", "--message", "configure claude.md target");

    // Prior-day CLAUDE.md on disk is clean before the rule edit.
    expect((await runDuplicateGeneratedContentCheck(root)).success).toBe(true);

    // Stage a rule edit that introduces two identical top-level sections into compiled CLAUDE.md.
    write(
      DEMO_RULE,
      [
        "---",
        "description: Demo",
        "alwaysApply: true",
        "---",
        "",
        "## Repeated One",
        ...SHARED_BODY_LINES,
        "",
        "## Repeated Two",
        ...SHARED_BODY_LINES,
        "",
      ].join("\n")
    );
    git("add", DEMO_RULE);

    type Exec = NonNullable<ConstructorParameters<typeof PreCommitHook>[1]>;
    const compileExec = (async (command: string) => {
      const check = command.includes("--check");
      const target = command.split("--target ")[1];
      const res = await runMinskyCompile({ check, target, workspacePath: root });
      const entries = res.targets ?? [{ ...res, target: target ?? "" }];
      const stdout = entries
        .map((r) =>
          check && r.stale
            ? `[compile --check] Target "${r.target}" is STALE`
            : `[compile] Target "${r.target}": ${r.filesWritten.length} file(s) written`
        )
        .join("\n");
      if (check && res.stale)
        throw Object.assign(new Error("Command failed"), { stdout, stderr: "" });
      return { stdout, stderr: "" };
    }) as unknown as Exec;

    const hook = new PreCommitHook(root, compileExec) as unknown as {
      runCompileCheck: () => Promise<HookResult>;
    };
    const compileResult = await hook.runCompileCheck();
    expect(compileResult.success).toBe(true);

    // Immediately after runCompileCheck writes ignored CLAUDE.md, duplicate check catches it.
    const dupResult = await runDuplicateGeneratedContentCheck(root);
    expect(dupResult.success).toBe(false);
    expect(dupResult.message).toContain("duplicate(s)");
  });
});
