/**
 * The commit step's execute-permission check (mt#6329): which files it looks at for a commit's
 * staged paths, and which of them it refuses. The staged files are looked at first, as before.
 * The generated file of a staged hook source is looked at on disk after the step that
 * regenerates it, which is what covers a `.claude/hooks/` folder that is not tracked: there a
 * generated hook is never among the staged paths.
 */
import { describe, expect, test } from "bun:test";
import {
  findNonExecutable,
  generatedHooksOfStagedSources,
  stagedEntryPointsOf,
} from "./pre-commit";

const SOURCE = ".minsky/hooks/made-up-guard.ts";
const GENERATED = ".claude/hooks/made-up-guard.ts";
const CLI_ENTRY = "scripts/cli-entry.ts";
const EXECUTABLE = 0o100755;
const NOT_EXECUTABLE = 0o100644;

const modesOf = (modes: Record<string, number>) => async (file: string) => modes[file];

describe("the staged files the execute-permission check looks at first", () => {
  test("a staged generated hook and the CLI entry, and nothing for a hook source", () => {
    expect(stagedEntryPointsOf([GENERATED, CLI_ENTRY, SOURCE, "README.md"])).toEqual([
      GENERATED,
      CLI_ENTRY,
    ]);
    expect(stagedEntryPointsOf([SOURCE, ".claude/hooks/README.md"])).toEqual([]);
  });
});

describe("the generated files it looks at after the hooks are regenerated", () => {
  test("with the generated folder untracked, a staged hook source names its generated file", () => {
    expect(generatedHooksOfStagedSources([SOURCE, "README.md"])).toEqual([GENERATED]);
  });

  test("with the generated folder tracked, source and generated file name one file", () => {
    expect(generatedHooksOfStagedSources([SOURCE, GENERATED])).toEqual([GENERATED]);
  });

  test("a test, a file in a subfolder and a file that is no script name nothing", () => {
    expect(
      generatedHooksOfStagedSources([
        ".minsky/hooks/made-up-guard.test.ts",
        ".minsky/hooks/notes/made-up.ts",
        ".minsky/hooks/SPEC.md",
        "src/made-up.ts",
      ])
    ).toEqual([]);
  });
});

describe("the files the execute-permission check refuses", () => {
  test("a generated hook on disk without the permission is refused though only its source is staged", async () => {
    const files = generatedHooksOfStagedSources([SOURCE]);
    expect(await findNonExecutable(files, modesOf({ [GENERATED]: NOT_EXECUTABLE }))).toEqual([
      GENERATED,
    ]);
  });

  test("an executable one passes, and one that is not there is not checked", async () => {
    const files = generatedHooksOfStagedSources([SOURCE]);
    expect(await findNonExecutable(files, modesOf({ [GENERATED]: EXECUTABLE }))).toEqual([]);
    expect(await findNonExecutable(files, modesOf({}))).toEqual([]);
  });

  test("a staged generated hook and the CLI entry are refused as before", async () => {
    const files = stagedEntryPointsOf([GENERATED, CLI_ENTRY]);
    const modes = modesOf({ [GENERATED]: NOT_EXECUTABLE, [CLI_ENTRY]: NOT_EXECUTABLE });
    expect(await findNonExecutable(files, modes)).toEqual([GENERATED, CLI_ENTRY]);
  });
});
