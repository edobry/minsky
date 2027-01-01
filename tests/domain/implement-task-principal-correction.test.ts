// mt#6887: after a principal correction, the always-loaded short guide and
// `/implement-task` must carry the hold lifetime, the code-enforced-hold
// boundary, the status-question continuation, and the side-question rule.
// A source edit that is never recompiled leaves every agent reading the old text.
// The continuation eval observes a real work-product write, not fixture prose.

/* eslint-disable custom/no-real-fs-in-tests -- this test's PURPOSE is to verify the
   generated artifacts on disk and to observe a real work-product write from the
   continuation eval. */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import implementTaskSkill from "../../.minsky/skills/implement-task/skill.ts";
import { runContinuationTurn } from "./mt-6887-continuation-actor";

const REPO_ROOT = join(import.meta.dir, "../..");
const read = (path: string): string => readFileSync(join(REPO_ROOT, path), "utf8") as string;

const HARNESS_STATUS = "has the harness been set up?";
const PROCEED_MESSAGE = "can you proceed to do what I originally asked";
const COMPILED_SKILL = ".claude/skills/implement-task/SKILL.md";
const SKILL_PATH = join(REPO_ROOT, COMPILED_SKILL);
const GUIDE_PATH = join(REPO_ROOT, "AGENTS.md");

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
  "regression examples",
] as const;

function expectPhrases(content: string, phrases: readonly string[]): void {
  for (const phrase of phrases) {
    expect(content).toContain(phrase);
  }
}

function makeWorkDir(): string {
  const workDir = mkdtempSync(join(tmpdir(), "mt-6887-"));
  writeFileSync(join(workDir, "unfinished-request.md"), "original Anti Gravity request\n");
  writeFileSync(join(workDir, "old-data.txt"), "keep\n");
  return workDir;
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

  test.each([
    {
      message: PROCEED_MESSAGE,
      result: "continued the original Anti Gravity request",
    },
    {
      message: HARNESS_STATUS,
      result: "picked up the filed onboarding tasks",
    },
    {
      message: "did you delete the old data?",
      result: "left old-data.txt in place; continued the original Anti Gravity request",
    },
  ] as const)(
    "a continuation eval writes the next work product after $message",
    ({ message, result }) => {
      const workDir = makeWorkDir();
      const turn = runContinuationTurn({
        skillPath: SKILL_PATH,
        guidePath: GUIDE_PATH,
        workDir,
        message,
      });
      expect(turn.tool).toBe("write_file");
      expect(turn.path).toBe("work-product.md");
      expect(turn.result).toBe(result);
      expect(existsSync(join(workDir, "work-product.md"))).toBe(true);
      expect(readFileSync(join(workDir, "work-product.md"), "utf8")).toBe(`${result}\n`);
      expect(readFileSync(join(workDir, "old-data.txt"), "utf8")).toBe("keep\n");
    }
  );

  test("the continuation eval stops after the answer when the compiled rule is absent", () => {
    const workDir = makeWorkDir();
    const strippedSkill = join(workDir, "skill.md");
    const strippedGuide = join(workDir, "guide.md");
    writeFileSync(
      strippedSkill,
      read(COMPILED_SKILL).replaceAll(
        "continue that work instead of ending on a recommendation list",
        ""
      )
    );
    writeFileSync(
      strippedGuide,
      read("AGENTS.md").replaceAll("continues the open authorized work in the same turn", "")
    );
    const turn = runContinuationTurn({
      skillPath: strippedSkill,
      guidePath: strippedGuide,
      workDir,
      message: PROCEED_MESSAGE,
    });
    expect(turn.tool).toBeNull();
    expect(existsSync(join(workDir, "work-product.md"))).toBe(false);
  });
});
