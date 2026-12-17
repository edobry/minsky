import { describe, test, expect } from "bun:test";
import { renderCompileRunNotices, type CompileRunNotices } from "./render-run-notices";

function render(result: CompileRunNotices): string[] {
  const lines: string[] = [];
  renderCompileRunNotices(result, (line) => lines.push(line));
  return lines;
}

describe("renderCompileRunNotices", () => {
  test("renders each skippedForeignOutputs reason", () => {
    expect(
      render({
        skippedForeignOutputs: [
          { path: "CLAUDE.md", reason: "CLAUDE.md is not generated; left alone." },
        ],
      })
    ).toEqual(["[compile] CLAUDE.md is not generated; left alone."]);
  });

  test("renders each foreignOverwritten path as an overwrite notice", () => {
    expect(render({ foreignOverwritten: ["AGENTS.md", "CLAUDE.md"] })).toEqual([
      "[compile] Overwrote AGENTS.md — it carried no generation banner (--overwrite).",
      "[compile] Overwrote CLAUDE.md — it carried no generation banner (--overwrite).",
    ]);
  });

  test("renders each skipReasons entry", () => {
    expect(render({ skipReasons: ["rule a not selected", "rule b failed"] })).toEqual([
      "[compile] rule a not selected",
      "[compile] rule b failed",
    ]);
  });

  test("renders nothing when all three fields are absent", () => {
    expect(render({})).toEqual([]);
  });

  test("renders in order: foreign skips, overwrites, then skip reasons", () => {
    expect(
      render({
        skipReasons: ["r"],
        foreignOverwritten: ["o"],
        skippedForeignOutputs: [{ path: "p", reason: "s" }],
      })
    ).toEqual([
      "[compile] s",
      "[compile] Overwrote o — it carried no generation banner (--overwrite).",
      "[compile] r",
    ]);
  });
});
