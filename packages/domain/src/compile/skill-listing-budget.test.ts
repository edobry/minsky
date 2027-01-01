/**
 * Unit tests for skill-listing-budget ownership classification and evaluation (mt#4514).
 */

import { describe, expect, test } from "bun:test";
import {
  DESCRIPTION_CAP_CHARS,
  LISTING_TOTAL_TARGET_CHARS,
  VENDORED_SKILL_MARKER,
  descriptionCharsFromSkillMd,
  evaluateSkillListingBudget,
  formatSkillListingBudget,
  isOwnedSkillSourceDir,
} from "./skill-listing-budget";

function makeExists(paths: string[]): (path: string) => Promise<boolean> {
  const set = new Set(paths);
  return async (path: string) => set.has(path);
}

describe("isOwnedSkillSourceDir", () => {
  test("returns true when SKILL.md exists and no _VENDORED.md marker is present", async () => {
    const exists = makeExists(["/ws/.minsky/skills/my-skill/SKILL.md"]);
    expect(await isOwnedSkillSourceDir("/ws/.minsky/skills/my-skill", exists)).toBe(true);
  });

  test("returns true when skill.ts exists and no _VENDORED.md marker is present", async () => {
    const exists = makeExists(["/ws/.minsky/skills/my-skill/skill.ts"]);
    expect(await isOwnedSkillSourceDir("/ws/.minsky/skills/my-skill", exists)).toBe(true);
  });

  test("returns false when _VENDORED.md is present alongside SKILL.md", async () => {
    const exists = makeExists([
      "/ws/.minsky/skills/impeccable/SKILL.md",
      `/ws/.minsky/skills/impeccable/${VENDORED_SKILL_MARKER}`,
    ]);
    expect(await isOwnedSkillSourceDir("/ws/.minsky/skills/impeccable", exists)).toBe(false);
  });

  test("returns false when _VENDORED.md is present alongside skill.ts", async () => {
    const exists = makeExists([
      "/ws/.minsky/skills/vendored-ts/skill.ts",
      `/ws/.minsky/skills/vendored-ts/${VENDORED_SKILL_MARKER}`,
    ]);
    expect(await isOwnedSkillSourceDir("/ws/.minsky/skills/vendored-ts", exists)).toBe(false);
  });

  test("returns false when no source file exists in the directory", async () => {
    const exists = makeExists(["/ws/.minsky/skills/empty/README.md"]);
    expect(await isOwnedSkillSourceDir("/ws/.minsky/skills/empty", exists)).toBe(false);
  });
});

describe("evaluateSkillListingBudget", () => {
  test("passes when vendored skills exceed cap but total stays within target", () => {
    const result = evaluateSkillListingBudget([
      { name: "owned-short", descriptionChars: 150, owned: true },
      { name: "impeccable", descriptionChars: 895, owned: false },
    ]);
    expect(result.status).toBe("ok");
    expect(result.ownedOverCap).toEqual([]);
    expect(result.vendoredOverCap.map((e) => e.name)).toEqual(["impeccable"]);
    expect(result.totalChars).toBe(1045);
  });

  test("fails when an owned skill exceeds the per-description cap", () => {
    const result = evaluateSkillListingBudget([
      { name: "owned-long", descriptionChars: DESCRIPTION_CAP_CHARS + 1, owned: true },
      { name: "impeccable", descriptionChars: 895, owned: false },
    ]);
    expect(result.status).toBe("fail");
    expect(result.ownedOverCap.map((e) => e.name)).toEqual(["owned-long"]);
    expect(result.vendoredOverCap.map((e) => e.name)).toEqual(["impeccable"]);
  });

  test("fails when vendored descriptions push listing total over target", () => {
    const result = evaluateSkillListingBudget([
      { name: "owned-short", descriptionChars: 200, owned: true },
      { name: "huge-vendored", descriptionChars: LISTING_TOTAL_TARGET_CHARS, owned: false },
    ]);
    expect(result.status).toBe("fail");
    expect(result.ownedOverCap).toEqual([]);
    expect(result.totalChars).toBe(LISTING_TOTAL_TARGET_CHARS + 200);
  });

  test("formats summary lines naming owned and vendored over-cap skills separately", () => {
    const evaluation = evaluateSkillListingBudget([
      { name: "owned-long", descriptionChars: 450, owned: true },
      { name: "impeccable", descriptionChars: 895, owned: false },
    ]);
    const lines = formatSkillListingBudget(evaluation);
    expect(lines.some((l) => l.includes("OVER CAP (400): owned-long"))).toBe(true);
    expect(
      lines.some((l) => l.includes("vendored over cap") && l.includes("impeccable (895)"))
    ).toBe(true);
  });
});

describe("descriptionCharsFromSkillMd", () => {
  test("measures trimmed YAML description length", () => {
    const raw = "---\nname: sample\ndescription: Hello world.  \n---\n\n# Body\n";
    expect(descriptionCharsFromSkillMd(raw, "sample/SKILL.md")).toEqual({ chars: 12 });
  });
});
