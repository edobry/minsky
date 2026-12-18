import { describe, test, expect } from "bun:test";
import { formatCompileRunNotices } from "./render-run-notices";

describe("formatCompileRunNotices", () => {
  test("formats each skippedForeignOutputs reason", () => {
    expect(
      formatCompileRunNotices({
        skippedForeignOutputs: [
          { path: "CLAUDE.md", reason: "CLAUDE.md is not generated; left alone." },
        ],
      })
    ).toEqual(["[compile] CLAUDE.md is not generated; left alone."]);
  });

  test("formats each foreignOverwritten path as an overwrite notice", () => {
    expect(formatCompileRunNotices({ foreignOverwritten: ["AGENTS.md", "CLAUDE.md"] })).toEqual([
      "[compile] Overwrote AGENTS.md — it carried no generation banner (--overwrite).",
      "[compile] Overwrote CLAUDE.md — it carried no generation banner (--overwrite).",
    ]);
  });

  test("formats each skipReasons entry", () => {
    expect(
      formatCompileRunNotices({ skipReasons: ["rule a not selected", "rule b failed"] })
    ).toEqual(["[compile] rule a not selected", "[compile] rule b failed"]);
  });

  test("returns no lines when all three fields are absent", () => {
    expect(formatCompileRunNotices({})).toEqual([]);
  });

  test("orders lines: foreign skips, overwrites, then skip reasons", () => {
    expect(
      formatCompileRunNotices({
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
