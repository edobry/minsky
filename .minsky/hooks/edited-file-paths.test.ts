import { describe, test, expect } from "bun:test";
import {
  extractPatchFilePaths,
  extractEditedFilePaths,
  groupByProjectRoot,
  projectRootFor,
  typecheckProjects,
  pendingEdit,
  trackedProjects,
  summarizeTypecheckOutput,
  isTypeScriptPath,
} from "./edited-file-paths";

const CWD = "/work/project";

describe("extractPatchFilePaths", () => {
  test("reads every Codex hunk header: add, delete, update and move", () => {
    const patch = [
      "*** Begin Patch",
      "*** Add File: src/new.ts",
      "+export const a = 1;",
      "*** Delete File: src/old.ts",
      "*** Update File: src/kept.ts",
      "*** Move to: src/renamed.ts",
      "@@",
      "-x",
      "+y",
      "*** End Patch",
    ].join("\n");
    expect(extractPatchFilePaths(patch)).toEqual([
      "src/new.ts",
      "src/old.ts",
      "src/kept.ts",
      "src/renamed.ts",
    ]);
  });

  test("ignores header-shaped text inside hunk bodies (always prefixed, never column 0)", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: notes.md",
      "@@",
      "-*** Update File: not-a-file.ts",
      "+ *** Add File: also-not.ts",
      "*** End Patch",
    ].join("\n");
    expect(extractPatchFilePaths(patch)).toEqual(["notes.md"]);
  });

  test("text that is not a patch yields nothing", () => {
    expect(extractPatchFilePaths("*** Update File: example.ts")).toEqual([]);
    expect(extractPatchFilePaths("rm -rf /; echo hi")).toEqual([]);
  });

  test("tolerates CRLF line endings and a heredoc wrapper", () => {
    const patch =
      "apply_patch <<'EOF'\r\n*** Begin Patch\r\n*** Update File: a.ts\r\n*** End Patch\r\nEOF";
    expect(extractPatchFilePaths(patch)).toEqual(["a.ts"]);
  });

  test("a file named twice is reported once", () => {
    const patch = "*** Begin Patch\n*** Update File: a.ts\n*** Update File: a.ts\n*** End Patch";
    expect(extractPatchFilePaths(patch)).toEqual(["a.ts"]);
  });
});

describe("extractEditedFilePaths", () => {
  test("Claude Code Edit: file_path", () => {
    expect(extractEditedFilePaths({ tool_input: { file_path: "/abs/x.ts" }, cwd: CWD })).toEqual([
      "/abs/x.ts",
    ]);
  });

  test("session tools: path, or tool_result.filePath", () => {
    expect(extractEditedFilePaths({ tool_input: { path: "/abs/y.ts" } })).toEqual(["/abs/y.ts"]);
    expect(
      extractEditedFilePaths({ tool_input: {}, tool_result: { filePath: "/abs/z.ts" } })
    ).toEqual(["/abs/z.ts"]);
  });

  test("Codex apply_patch: paths from tool_input.command, resolved against cwd", () => {
    const command = "*** Begin Patch\n*** Update File: example.ts\n@@\n-a\n+b\n*** End Patch";
    expect(extractEditedFilePaths({ tool_input: { command }, cwd: CWD })).toEqual([
      "/work/project/example.ts",
    ]);
  });

  test("argv-form command is accepted", () => {
    const command = ["apply_patch", "*** Begin Patch\n*** Add File: b.tsx\n+x\n*** End Patch"];
    expect(extractEditedFilePaths({ tool_input: { command }, cwd: CWD })).toEqual([
      "/work/project/b.tsx",
    ]);
  });

  test("a non-patch shell command contributes nothing", () => {
    expect(extractEditedFilePaths({ tool_input: { command: "ls -la" }, cwd: CWD })).toEqual([]);
  });

  test("malformed payloads yield [] instead of throwing", () => {
    expect(extractEditedFilePaths({})).toEqual([]);
    expect(extractEditedFilePaths({ tool_input: null })).toEqual([]);
    expect(extractEditedFilePaths(null)).toEqual([]);
    expect(extractEditedFilePaths({ tool_input: "string" })).toEqual([]);
    expect(extractEditedFilePaths({ tool_input: { command: 42 } })).toEqual([]);
  });

  test("relative paths stay relative when there is no cwd", () => {
    const command = "*** Begin Patch\n*** Update File: rel.ts\n*** End Patch";
    expect(extractEditedFilePaths({ tool_input: { command } })).toEqual(["rel.ts"]);
  });
});

describe("isTypeScriptPath", () => {
  test("matches .ts and .tsx only", () => {
    expect(isTypeScriptPath("a.ts")).toBe(true);
    expect(isTypeScriptPath("a.tsx")).toBe(true);
    expect(isTypeScriptPath("a.md")).toBe(false);
    expect(isTypeScriptPath("a.ts.md")).toBe(false);
  });
});

describe("projectRootFor / groupByProjectRoot", () => {
  const sessions = "/home/u/.local/state/minsky/sessions/";

  const noConfig = () => false;
  const configAt =
    (...dirs: string[]) =>
    (dir: string) =>
      dirs.includes(dir);

  test("a verified mounted edit uses the logical workspace above nested configs", () => {
    const physical = "/home/u/.local/state/minsky/clove/mounts/worker/repo";
    const logical = `${sessions}worker`;
    const root = projectRootFor(
      `${physical}/web/a.ts`,
      sessions,
      CWD,
      configAt(`${physical}/web`),
      (path) => path.replace(physical, logical)
    );
    expect(root).toBe(logical);
  });

  test("keeps diagnostic filenames logical and skips any edit with an unverified owner", () => {
    const physical = "/home/u/.local/state/minsky/clove/mounts/worker/repo";
    const logical = `${sessions}worker`;
    const stale = `${physical}/stale.ts`;
    const output = typecheckProjects([`${physical}/web/index.ts`, stale], sessions, CWD, (path) =>
      path === stale ? undefined : path.replace(physical, logical)
    );
    expect([...output.roots]).toEqual([[logical, [`${logical}/web/index.ts`]]]);
    expect(output.unverified).toEqual([stale]);
  });

  test("a pending path becomes a compiler root only after the workspace is verified", () => {
    const logical = `${sessions}worker`;
    const edit = "/work/mounted/example\nsecond-line.ts";
    const entry = pendingEdit(edit);
    expect(entry.split("\n")).toHaveLength(1);
    const roots = [CWD, entry, entry];
    const unresolved = trackedProjects(roots, sessions, () => undefined);
    expect(unresolved.tracked).toEqual([CWD]);
    expect(unresolved.unverified).toEqual([edit]);
    const verified = trackedProjects(roots, sessions, () => `${logical}/example.ts`);
    expect(verified.tracked).toEqual([CWD, logical]);
    expect([...verified.recovered]).toEqual([logical]);
    expect(verified.unverified).toEqual([]);
    expect(trackedProjects([entry], sessions, () => "/elsewhere").tracked).toEqual([]);
  });

  test("a session file roots at its session workspace", () => {
    expect(projectRootFor(`${sessions}abc/src/a.ts`, sessions, CWD, noConfig)).toBe(
      `${sessions}abc`
    );
  });

  test("a file inside the fallback root stays there, even under a nested tsconfig", () => {
    const nested = configAt(`${CWD}/src/web`);
    expect(projectRootFor(`${CWD}/src/web/a.tsx`, sessions, CWD, nested)).toBe(CWD);
  });

  test("a file outside the fallback roots at its nearest tsconfig ancestor", () => {
    const probe = configAt("/work/other", "/work");
    expect(projectRootFor("/work/other/src/b.ts", sessions, CWD, probe)).toBe("/work/other");
  });

  test("a file outside the fallback with no tsconfig ancestor falls back", () => {
    expect(projectRootFor("/elsewhere/a.ts", sessions, CWD, noConfig)).toBe(CWD);
  });

  test("two independently configured projects become two groups — two compiler runs", () => {
    const probe = configAt("/work/other");
    const files = [`${CWD}/a.ts`, "/work/other/b.ts", "/work/other/c.ts"];
    const groups = groupByProjectRoot(files, (f) => projectRootFor(f, sessions, CWD, probe));
    expect([...groups.keys()]).toEqual([CWD, "/work/other"]);
    expect(groups.get("/work/other")).toEqual(["/work/other/b.ts", "/work/other/c.ts"]);
  });

  test("files sharing a root collapse to one group — one compiler run", () => {
    const files = [`${CWD}/a.ts`, `${CWD}/b.tsx`, `${sessions}s1/c.ts`];
    const groups = groupByProjectRoot(files, (f) => projectRootFor(f, sessions, CWD, noConfig));
    expect([...groups.keys()]).toEqual([CWD, `${sessions}s1`]);
    expect(groups.get(CWD)).toEqual([`${CWD}/a.ts`, `${CWD}/b.tsx`]);
  });
});

describe("summarizeTypecheckOutput", () => {
  const output = [
    "a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.",
    "b.tsx(2,1): error TS2322: Type 'string' is not assignable to type 'number'.",
    "other.ts(3,1): error TS2304: Cannot find name 'x'.",
  ].join("\n");

  test("one edited file: its diagnostics plus a cascade count", () => {
    expect(summarizeTypecheckOutput(output, CWD, [`${CWD}/a.ts`])).toBe(
      "TypeScript errors in edited file:\n" +
        "a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.\n" +
        "(+ 2 cascade error(s) in other files)"
    );
  });

  test("several edited files: every edited file's diagnostics", () => {
    const summary = summarizeTypecheckOutput(output, CWD, [`${CWD}/a.ts`, `${CWD}/b.tsx`]);
    expect(summary.startsWith("TypeScript errors in edited files:")).toBe(true);
    expect(summary).toContain("a.ts(1,14)");
    expect(summary).toContain("b.tsx(2,1)");
    expect(summary).toContain("(+ 1 cascade error(s) in other files)");
  });

  test("a noisy file cannot crowd another edited file out of the preview", () => {
    const noisy = Array.from(
      { length: 15 },
      (_, i) => `a.ts(${i + 1},1): error TS2322: Type 'string' is not assignable to type 'number'.`
    );
    const quiet = "b.tsx(9,1): error TS2304: Cannot find name 'y'.";
    const summary = summarizeTypecheckOutput([...noisy, quiet].join("\n"), CWD, [
      `${CWD}/a.ts`,
      `${CWD}/b.tsx`,
    ]);
    expect(summary).toContain(quiet);
    expect(summary).toContain("a.ts(5,1)");
    expect(summary).not.toContain("a.ts(6,1)");
    expect(summary).toContain("(+ 10 more in a.ts)");
  });

  test("no diagnostics in edited files: cascade-only summary", () => {
    expect(summarizeTypecheckOutput(output, CWD, [`${CWD}/clean.ts`])).toBe(
      "TypeScript: 3 error(s) in other files (cascade from ongoing edits, checked at turn end)"
    );
  });
});
