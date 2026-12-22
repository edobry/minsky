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

describe("Git-quoted porcelain paths", () => {
  test("decodes spaces in all columns including real untracked porcelain output", () => {
    expect(parseGitPorcelainV1(' M "a b.ts"\nMM "c d.ts"\n?? "my file.ts"\n')).toEqual({
      staged: ["c d.ts"],
      unstaged: ["a b.ts", "c d.ts"],
      untracked: ["my file.ts"],
    });
  });

  test("decodes UTF-8 octets and escaped literals in a single pathname", () => {
    expect(parseGitPorcelainV1('?? "caf\\303\\251 \\"a\\"\\\\b\\t"\n').untracked).toEqual([
      'café "a"\\b\t',
    ]);
  });

  test("keeps a rename pair distinct from a single quoted pathname", () => {
    const pair = '"old name" -> "new name"';
    expect(parseGitPorcelainV1(`R  ${pair}\n`).staged).toEqual([pair]);
  });
});
