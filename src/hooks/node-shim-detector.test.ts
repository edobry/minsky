/**
 * The node-shim pre-commit check reads only added lines, and a line whose
 * subject IS the command carries an explicit marker (mt#4949).
 *
 * Fixture lines in this file name the banned commands, so each carries the
 * marker the check honors. The FIXTURE CONTENT passed to the scanner does not,
 * which is what the blocking assertions exercise.
 */
import { describe, test, expect } from "bun:test";
import {
  findAddedNodeShims,
  hasAllowMarker,
  isNodeShimExemptPath,
  scanAddedLine,
} from "./node-shim-detector";

const BUILD = 'execSync("npm run build");'; // node-shim-allow: fixture for the pattern under test
const NPX = "const out = run(`npx tsc --noEmit`);"; // node-shim-allow: fixture for the pattern under test

const SHEBANG = "#!/usr/bin/env node";
const A_TS_HEADER = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts"];

/** A zero-context diff adding `lines` to `path` starting at `start`. */
function added(path: string, lines: string[], start = 1, oldPath: string = path): string {
  return [
    `diff --git a/${oldPath} b/${path}`,
    `--- a/${oldPath}`,
    `+++ b/${path}`,
    `@@ -0,0 +${start},${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join("\n");
}

describe("findAddedNodeShims", () => {
  test("AT2: an added execSync of a package script blocks, in a test file too", () => {
    for (const path of ["src/build.ts", "src/build.test.ts"]) {
      const v = findAddedNodeShims(added(path, ["const a = 1;", BUILD], 10));
      expect(v).toEqual([
        { filePath: path, line: 11, message: expect.stringContaining("bun run") },
      ]);
    }
  });

  test("an added package-executor line blocks", () => {
    const v = findAddedNodeShims(added("scripts/check.ts", [NPX]));
    expect(v.map((x) => x.message)).toEqual([expect.stringContaining("bunx")]);
  });

  test("a node shebang on an added line 1 blocks, whatever the file type", () => {
    for (const path of ["bin/tool", "notes.md"]) {
      const v = findAddedNodeShims(added(path, [SHEBANG, "x()"]));
      expect(v).toEqual([{ filePath: path, line: 1, message: expect.stringContaining("bun") }]);
    }
  });

  test("a node shebang text below line 1 is not a shebang", () => {
    expect(findAddedNodeShims(added("bin/tool", [SHEBANG], 5))).toEqual([]);
  });

  test("removed lines and unchanged context never block", () => {
    const diff = [...A_TS_HEADER, "@@ -3 +3 @@", `-${BUILD}`, "+const fixed = true;"].join("\n");
    expect(findAddedNodeShims(diff)).toEqual([]);
  });

  test("line numbers follow each hunk in the new file", () => {
    const diff = [
      ...A_TS_HEADER,
      "@@ -1,0 +2,1 @@",
      "+ok();",
      "@@ -9,0 +20,2 @@",
      "+ok();",
      `+${NPX}`,
    ].join("\n");
    expect(findAddedNodeShims(diff).map((v) => v.line)).toEqual([21]);
  });

  test("context lines between joined hunks advance the line number", () => {
    // `diff.interHunkContext` makes git join nearby `-U0` hunks with context.
    const diff = [
      ...A_TS_HEADER,
      "@@ -2,4 +2,5 @@",
      "-old();",
      "+ok();",
      " keep();",
      " keep();",
      `+${NPX}`,
    ].join("\n");
    expect(findAddedNodeShims(diff).map((v) => v.line)).toEqual([5]);
  });

  test("a file deleted by the commit is not scanned", () => {
    const diff = [A_TS_HEADER[0], A_TS_HEADER[1], "+++ /dev/null"].join("\n");
    expect(findAddedNodeShims(diff)).toEqual([]);
  });
});

describe("scanAddedLine exemptions", () => {
  test("AT1: a fixture line with a reasoned marker is exempt from both command patterns", () => {
    expect(scanAddedLine("src/a.test.ts", 4, `${BUILD} // node-shim-allow: fixture`)).toEqual([]);
    expect(
      scanAddedLine("evals/p.py", 4, `${NPX}  # node-shim-allow: upstream test command`)
    ).toEqual([]);
  });

  test("marker text inside the command string does not exempt it", () => {
    const smuggled = 'execSync("npm run build node-shim-allow: production");'; // node-shim-allow: fixture for the bypass under test
    expect(scanAddedLine("src/a.ts", 4, smuggled)).toHaveLength(1);
    const earlierString = `const note = "// node-shim-allow: x"; ${BUILD}`;
    expect(scanAddedLine("src/a.ts", 4, earlierString)).toHaveLength(1);
  });

  test("a marker opening a real comment after a string still exempts", () => {
    expect(hasAllowMarker(`run("a // b"); // node-shim-allow: fixture`)).toBe(true);
    expect(hasAllowMarker(`run('it\\'s // node-shim-allow: x')`)).toBe(false);
  });

  test("a marker without a reason exempts nothing", () => {
    expect(scanAddedLine("src/a.ts", 4, `${BUILD} // node-shim-allow:`)).toHaveLength(1);
  });

  test("the marker never exempts a node shebang", () => {
    expect(scanAddedLine("bin/t", 1, SHEBANG)).toHaveLength(1);
  });

  test("comment lines are skipped", () => {
    expect(scanAddedLine("src/a.ts", 2, `// do not write ${BUILD}`)).toEqual([]);
    expect(scanAddedLine("src/a.ts", 2, ` * ${NPX}`)).toEqual([]);
    expect(scanAddedLine("tool.py", 2, `# ${NPX}`)).toEqual([]);
  });

  test("documentation and config paths are exempt from both command patterns", () => {
    for (const p of [
      "docs/x.ts",
      "a/b.md",
      "README",
      "package.json",
      "x.yml",
      "services/reviewer/eval/corpus/c.json",
      "evals/parity/golden/profile.load.jsonl",
    ]) {
      expect(isNodeShimExemptPath(p)).toBe(true);
      expect(scanAddedLine(p, 3, BUILD)).toEqual([]);
    }
    for (const p of [
      "src/a.ts",
      "scripts/x.ts",
      "evals/agent/profile.py",
      "evals/parity/py/toml.ts",
      "nested/README.md.ts",
    ]) {
      expect(isNodeShimExemptPath(p)).toBe(false);
    }
  });

  test("of the recorded answers' folder only the .jsonl files are exempt", () => {
    const golden = "evals/parity/golden";
    for (const p of [`${golden}/profile.load.jsonl`, `${golden}/agent/profile.load.jsonl`]) {
      expect(isNodeShimExemptPath(p)).toBe(true);
      expect(scanAddedLine(p, 3, NPX)).toEqual([]);
    }
    for (const p of [
      `${golden}/replay.ts`,
      `${golden}/run.py`,
      `${golden}/profile.load.json`,
      `${golden}/profile.load.jsonl.ts`,
      "evals/parity/harness/sample.jsonl",
    ]) {
      expect(isNodeShimExemptPath(p)).toBe(false);
      expect(scanAddedLine(p, 3, NPX)).toHaveLength(1);
    }
  });
});
