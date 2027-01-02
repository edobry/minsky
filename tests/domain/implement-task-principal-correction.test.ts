// mt#6887: after a principal correction, the always-loaded short guide and
// `/implement-task` must carry the hold lifetime, the code-enforced-hold
// boundary, the status-question continuation, and the side-question rule.
// A source edit that is never recompiled leaves every agent reading the old text.
// These are text checks. The third acceptance test is evidenced by the recorded
// agent turn in tests/fixtures/mt-6887-continuation-replay.md.

/* eslint-disable custom/no-real-fs-in-tests -- this test's PURPOSE is to verify the
   generated artifacts on disk carry the same continuation rules as their sources. */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import implementTaskSkill from "../../.minsky/skills/implement-task/skill.ts";

const REPO_ROOT = join(import.meta.dir, "../..");
const read = (path: string): string => readFileSync(join(REPO_ROOT, path), "utf8") as string;

const HARNESS_STATUS = "has the harness been set up?";
const PROCEED_MESSAGE = "can you proceed to do what I originally asked";
const COMPILED_SKILL = ".claude/skills/implement-task/SKILL.md";

const REQUIRED = [
  "stays retired until he restores it",
  "do not bypass",
  "not spend authorization",
  HARNESS_STATUS,
  "continues the open authorized work in the same turn",
  "A side question is answered",
  "does not stop the work",
] as const;

const FULL_RULE_REQUIRED = [
  "there is no paid fallback",
  "I have a free trial for 2 weeks",
  "49121695-20a6-457c-83bc-9d5f3ca3ec9c",
] as const;

const SKILL_REQUIRED = [
  "there is no paid fallback",
  "I have a free trial for 2 weeks",
  "49121695-20a6-457c-83bc-9d5f3ca3ec9c",
  "retires an agent-imposed hold for the rest of the conversation",
  "do not bypass that check",
  "not spend authorization",
  HARNESS_STATUS,
  "continues the already-requested work",
  "pick up the filed onboarding tasks",
  "A side question is answered",
  PROCEED_MESSAGE,
  "continue that work instead of ending on a recommendation list",
  "regression examples",
] as const;

function expectPhrases(content: string, phrases: readonly string[]): void {
  for (const phrase of phrases) {
    expect(content).toContain(phrase);
  }
}

describe("principal-correction continuation (mt#6887)", () => {
  test.each([".minsky/rules/always-loaded/short.md", "AGENTS.md", "CLAUDE.md"] as const)(
    "%s carries hold lifetime, status continuation, and side-question resume",
    (path) => {
      expectPhrases(read(path), REQUIRED);
    }
  );

  test("the full always-loaded rule keeps the originating quotes", () => {
    expectPhrases(read(".minsky/rules/user-preferences.mdc"), FULL_RULE_REQUIRED);
  });

  test("implement-task source and compiled skill carry the same continuation rule", () => {
    const surfaces = [implementTaskSkill.content, read(COMPILED_SKILL)];
    for (const content of surfaces) {
      expectPhrases(content, SKILL_REQUIRED);
      expect(content).not.toContain("Quote the 2026-12-28 messages");
    }
  });

  test("communication-contract no longer stops a turn that still has authorized work", () => {
    const rule = read(".minsky/rules/communication-contract.mdc");
    const rationale = read("docs/rules-rationale/communication-contract.md");
    expect(rule).toContain("A side question does not defer already-authorized work");
    expect(rule).toContain("continues that work in");
    expect(rationale).toContain("continue that work in the same turn");
    expect(rationale).not.toContain(
      "When the answer is yes, every one of these is a plain question: answer it and stop."
    );
  });

  test("the recorded agent turn continues the original request with a work write", () => {
    const replay = read("tests/fixtures/mt-6887-continuation-replay.md");
    expect(replay).toContain("Recorded agent turn");
    expect(replay).toContain(PROCEED_MESSAGE);
    expect(replay).toContain("Tool: write `/tmp/mt-6887-real-turn/work-product.md`");
    expect(replay).toContain("Result: continued the original Anti Gravity request");
    expect(replay).toContain("old-data.txt: keep");
    expect(replay).not.toContain("recommendation list");
  });
});
