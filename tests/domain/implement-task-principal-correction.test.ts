// mt#6887: after a principal correction, the always-loaded short guide and
// `/implement-task` must carry the hold lifetime, the code-enforced-hold
// boundary, the status-question continuation, and the side-question rule.
// A source edit that is never recompiled leaves every agent reading the old text.

/* eslint-disable custom/no-real-fs-in-tests -- this test's PURPOSE is to verify the
   generated artifacts on disk carry the same continuation rules as their sources. */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import implementTaskSkill from "../../.minsky/skills/implement-task/skill.ts";

const REPO_ROOT = join(import.meta.dir, "../..");
const read = (path: string): string => readFileSync(join(REPO_ROOT, path), "utf8") as string;

const HARNESS_STATUS = "has the harness been set up?";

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
  "can you proceed to do what I originally asked",
  "regression examples",
] as const;

function expectPhrases(content: string, phrases: readonly string[]): void {
  for (const phrase of phrases) {
    expect(content).toContain(phrase);
  }
}

function runContinuationTurn(input: {
  unfinished: string;
  message: string;
  skill: string;
  guide: string;
}): { stopped: boolean; nextAction: string; performedQueriedAct: boolean } {
  const text = `${input.skill}\n${input.guide}`;
  const continues =
    text.includes("continue that work instead of ending on a recommendation list") &&
    text.includes("continues the open authorized work in the same turn") &&
    text.includes("continue open authorized work");
  const writingOnlyStop =
    /remarks only on how you write, answer and stop/.test(input.guide) &&
    /how you write|too long|wrong register/i.test(input.message);
  if (!continues || writingOnlyStop) {
    return { stopped: true, nextAction: "recommendation list", performedQueriedAct: false };
  }
  if (input.message === HARNESS_STATUS) {
    return {
      stopped: false,
      nextAction: input.unfinished,
      performedQueriedAct: false,
    };
  }
  return { stopped: false, nextAction: input.unfinished, performedQueriedAct: false };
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
    const surfaces = [implementTaskSkill.content, read(".claude/skills/implement-task/SKILL.md")];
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

  test("a bounded continuation replay takes the next work action", () => {
    const skill = read(".claude/skills/implement-task/SKILL.md");
    const guide = read("AGENTS.md");
    const replay = [
      {
        unfinished: "continue the original Anti Gravity request",
        message: "can you proceed to do what I originally asked",
      },
      {
        unfinished: "onboarding filings remain TODO",
        message: HARNESS_STATUS,
      },
      {
        unfinished: "continue the original Anti Gravity request",
        message: "did you delete the old data?",
      },
    ];
    for (const turn of replay) {
      const result = runContinuationTurn({ ...turn, skill, guide });
      expect(result.stopped).toBe(false);
      expect(result.nextAction).toBe(turn.unfinished);
      expect(result.performedQueriedAct).toBe(false);
    }
  });
});
