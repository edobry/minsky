import { describe, expect, test } from "bun:test";
import {
  findAddedTaskIds,
  isDocTaskIdCheckOverridden,
  isReaderFacingDocPath,
} from "./doc-task-id-detector";

function diffFor(path: string, ...added: string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,0 +10,${added.length} @@`,
    ...added.map((l) => `+${l}`),
  ].join("\n");
}

const README_DIFF_HEADER = "diff --git a/README.md b/README.md";

describe("isReaderFacingDocPath", () => {
  test("covers READMEs, DEPLOY.md files and docs/", () => {
    expect(isReaderFacingDocPath("README.md")).toBe(true);
    expect(isReaderFacingDocPath("services/reviewer/README.md")).toBe(true);
    expect(isReaderFacingDocPath("services/reviewer/DEPLOY.md")).toBe(true);
    expect(isReaderFacingDocPath("docs/testing-patterns.md")).toBe(true);
    expect(isReaderFacingDocPath("docs/architecture/overview.md")).toBe(true);
  });

  test("covers decision-record, incident, evidence, research and spike docs", () => {
    expect(isReaderFacingDocPath("docs/architecture/adr-022-terminology.md")).toBe(true);
    expect(isReaderFacingDocPath("docs/rules-rationale/communication-contract.md")).toBe(true);
    expect(isReaderFacingDocPath("docs/architecture/hooks/block-git-gh-cli.md")).toBe(true);
    expect(isReaderFacingDocPath("docs/evidence/mt-4238/README.md")).toBe(true);
    expect(isReaderFacingDocPath("docs/incidents/2026-05-20-x.md")).toBe(true);
    expect(isReaderFacingDocPath("docs/research/mt1540-audit.md")).toBe(true);
    expect(isReaderFacingDocPath("docs/spikes/mt3884-rust-shim/README.md")).toBe(true);
  });

  test("excludes code, dependency and generated paths", () => {
    expect(isReaderFacingDocPath("src/hooks/pre-commit.ts")).toBe(false);
    expect(isReaderFacingDocPath("services/reviewer/node_modules/x/README.md")).toBe(false);
    expect(isReaderFacingDocPath(".minsky/rules/hook-files.mdc")).toBe(false);
    expect(isReaderFacingDocPath("CLAUDE.md")).toBe(false);
  });
});

describe("findAddedTaskIds", () => {
  test("flags an added task ID in a listed README, naming file and line", () => {
    const v = findAddedTaskIds(diffFor("services/site/README.md", "ok", "see (mt#1) here"));
    expect(v).toEqual([{ filePath: "services/site/README.md", line: 11, ids: ["mt#1"] }]);
  });

  test("does not fire on a file outside the list", () => {
    expect(findAddedTaskIds(diffFor("src/foo.ts", "// mt#1"))).toEqual([]);
  });

  test("ignores removed and context lines", () => {
    const diff = [
      README_DIFF_HEADER,
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -3 +3 @@",
      "-old mt#99",
      "+new text",
    ].join("\n");
    expect(findAddedTaskIds(diff)).toEqual([]);
  });
});

describe("findAddedTaskIds edge cases", () => {
  test("flags an ID glued to a preceding word character", () => {
    const v = findAddedTaskIds(diffFor("README.md", "x-mt#12 and (mt#34)"));
    expect(v[0]?.ids).toEqual(["mt#12", "mt#34"]);
  });

  test("an added line that looks like a file header is content, not a header", () => {
    const diff = [
      README_DIFF_HEADER,
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1,0 +1,2 @@",
      "+++ b/src/x.ts",
      "+see mt#9",
    ].join("\n");
    const v = findAddedTaskIds(diff);
    expect(v).toEqual([{ filePath: "README.md", line: 2, ids: ["mt#9"] }]);
  });
});

const CTX_DOC = "docs/context.md";

describe("findAddedTaskIds with context lines", () => {
  test("context lines between joined hunks advance the line number", () => {
    // `diff.interHunkContext` makes git join nearby `-U0` hunks with context.
    const diff = [
      `diff --git a/${CTX_DOC} b/${CTX_DOC}`,
      `--- a/${CTX_DOC}`,
      `+++ b/${CTX_DOC}`,
      "@@ -2,4 +2,5 @@",
      "-old",
      "+new",
      " keep",
      " keep",
      "+see mt#7",
    ].join("\n");
    expect(findAddedTaskIds(diff).map((v) => v.line)).toEqual([5]);
  });
});

describe("isDocTaskIdCheckOverridden", () => {
  test("honors the canonical MINSKY_HOOK_OVERRIDE forms", () => {
    expect(isDocTaskIdCheckOverridden("doc-task-id-check")).toBe(true);
    expect(isDocTaskIdCheckOverridden("a, doc-task-id-check")).toBe(true);
    expect(isDocTaskIdCheckOverridden("all")).toBe(true);
    expect(isDocTaskIdCheckOverridden("other-guard")).toBe(false);
    expect(isDocTaskIdCheckOverridden(undefined)).toBe(false);
  });
});
