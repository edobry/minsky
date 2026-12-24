/**
 * The commit step's execute-permission check (mt#6329): which files it looks at for a commit's
 * staged paths, and which of them it refuses. The case added is a `.claude/hooks/` folder that
 * is not tracked, where a generated hook is never among the staged paths.
 */
import { describe, expect, test } from "bun:test";
import { executableEntryPointsOf, findNonExecutable } from "./pre-commit";

const SOURCE = ".minsky/hooks/made-up-guard.ts";
const GENERATED = ".claude/hooks/made-up-guard.ts";
const CLI_ENTRY = "scripts/cli-entry.ts";
const EXECUTABLE = 0o100755;
const NOT_EXECUTABLE = 0o100644;

const modesOf = (modes: Record<string, number>) => async (file: string) => modes[file];

describe("the files the execute-permission check looks at", () => {
  test("with the generated folder untracked, a staged hook source names its generated file", () => {
    expect(executableEntryPointsOf([SOURCE, "README.md"])).toEqual([GENERATED]);
  });

  test("with the generated folder tracked, source and generated file are one entry", () => {
    expect(executableEntryPointsOf([SOURCE, GENERATED])).toEqual([GENERATED]);
    expect(executableEntryPointsOf([GENERATED, CLI_ENTRY])).toEqual([GENERATED, CLI_ENTRY]);
  });

  test("a test, a file in a subfolder and a file that is no script name nothing", () => {
    expect(
      executableEntryPointsOf([
        ".minsky/hooks/made-up-guard.test.ts",
        ".minsky/hooks/notes/made-up.ts",
        ".minsky/hooks/SPEC.md",
        ".claude/hooks/README.md",
        "src/made-up.ts",
      ])
    ).toEqual([]);
  });
});

describe("the files the execute-permission check refuses", () => {
  test("a generated hook on disk without the permission is refused though only its source is staged", async () => {
    const files = executableEntryPointsOf([SOURCE]);
    expect(await findNonExecutable(files, modesOf({ [GENERATED]: NOT_EXECUTABLE }))).toEqual([
      GENERATED,
    ]);
  });

  test("an executable one passes, and one that is not there is not checked", async () => {
    const files = executableEntryPointsOf([SOURCE, CLI_ENTRY]);
    expect(await findNonExecutable(files, modesOf({ [GENERATED]: EXECUTABLE }))).toEqual([]);
    expect(await findNonExecutable(files, modesOf({}))).toEqual([]);
  });

  test("a staged generated hook and the CLI entry are refused as before", async () => {
    const files = executableEntryPointsOf([GENERATED, CLI_ENTRY]);
    const modes = modesOf({ [GENERATED]: NOT_EXECUTABLE, [CLI_ENTRY]: NOT_EXECUTABLE });
    expect(await findNonExecutable(files, modes)).toEqual([GENERATED, CLI_ENTRY]);
  });
});
