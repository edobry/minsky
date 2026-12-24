/**
 * A behavior whose pointer names a generated file that is not there (mt#6337): the status names
 * the command that produces the file. Files are held in memory and made up.
 */
import { describe, test, expect } from "bun:test";
import { howToGet, resolveBehavior, type Behavior, type BehaviorFiles } from "./behaviors";

const LOCATION = ".minsky/behaviors/made-up/BEHAVIOR.md";
const SKILL_FILE = ".claude/skills/made-up/SKILL.md";
const TEST_FILE = ".minsky/hooks/made-up.test.ts";
const COMPILE = "minsky compile";

const files = (held: Record<string, string>): BehaviorFiles => ({
  listFolders: () => [],
  read: (path) => held[path] ?? null,
});

const behavior = {
  name: "made-up",
  location: LOCATION,
  guidance: [{ kind: "skill", name: "made-up", file: SKILL_FILE }],
  checks: [],
  tests: [TEST_FILE],
} as unknown as Behavior;

describe("a pointer to a file that is not there", () => {
  test("a generated file: the detail names the command, then the repair", () => {
    const status = resolveBehavior(behavior, files({}));
    const skill = status.guidance[0];
    expect(skill?.found).toBe(false);
    expect(skill?.detail).toContain(`${SKILL_FILE} is not there.`);
    expect(skill?.detail).toContain("generated file");
    expect(skill?.detail).toContain(COMPILE);
    expect(skill?.detail).toContain(`Edit ${LOCATION}`);
  });

  test("a file written by hand: the detail it had, without a command", () => {
    const status = resolveBehavior(behavior, files({}));
    expect(status.tests[0]?.detail).toBe(
      `${TEST_FILE} is not there. Edit ${LOCATION} if the file has moved or the rule was reworded.`
    );
  });

  test("the file is there: found, as before", () => {
    const status = resolveBehavior(behavior, files({ [SKILL_FILE]: "text", [TEST_FILE]: "text" }));
    expect(status.guidance[0]).toEqual({
      label: "skill made-up",
      file: SKILL_FILE,
      found: true,
      detail: "The file is there.",
    });
    expect(status.tests[0]?.found).toBe(true);
  });
});

describe("howToGet", () => {
  test.each([
    "CLAUDE.md",
    "AGENTS.md",
    ".claude/rules/made-up.md",
    ".claude/hooks/made-up.ts",
    ".cursor/rules/made-up.mdc",
    ".agents/behaviors/made-up/BEHAVIOR.md",
    ".codex/hooks/made-up.ts",
  ])("%s is generated", (file) => {
    expect(howToGet(file)).toContain(COMPILE);
  });

  test.each([
    ".minsky/rules/made-up.mdc",
    "src/made-up.ts",
    "docs/CLAUDE.md",
    ".codex/config.toml",
  ])("%s is not", (file) => {
    expect(howToGet(file)).toBe("");
  });
});
