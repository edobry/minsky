import { describe, expect, test } from "bun:test";
import { parseGitPorcelainV1 } from "./git-porcelain";

describe("parseGitPorcelainV1", () => {
  test("keeps the blank index column and full path of the first unstaged file", () => {
    expect(parseGitPorcelainV1(" M packages/a.ts\n M second.ts\n")).toEqual({
      staged: [],
      unstaged: ["packages/a.ts", "second.ts"],
      untracked: [],
    });
  });

  test.each(["", "\n"])("classifies both columns and preserves spaces with suffix %j", (end) => {
    expect(parseGitPorcelainV1(`M  a.ts\nMM b.ts\n?? my file.ts${end}`)).toEqual({
      staged: ["a.ts", "b.ts"],
      unstaged: ["b.ts"],
      untracked: ["my file.ts"],
    });
  });

  test("preserves trailing spaces in the last path", () => {
    expect(parseGitPorcelainV1(" M a.ts \n").unstaged).toEqual(["a.ts "]);
  });

  test("returns empty lists for a clean tree", () => {
    expect(parseGitPorcelainV1("")).toEqual({ staged: [], unstaged: [], untracked: [] });
  });
});
