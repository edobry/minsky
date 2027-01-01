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

const REQUIRED = [
  "stays retired until he restores it",
  "do not bypass",
  "not spend authorization",
  "has the harness been set up?",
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
  "has the harness been set up?",
  "continues the already-requested work",
  "A side question is answered",
  "can you proceed to do what I originally asked",
  "regression examples",
] as const;

describe("principal-correction continuation (mt#6887)", () => {
  test("short guide carries hold lifetime, status continuation, and side-question resume", () => {
    const guide = `${read(".minsky/rules/always-loaded/short.md")}\n${read("AGENTS.md")}`;
    for (const phrase of REQUIRED) {
      expect(guide).toContain(phrase);
    }
    const fullRule = read(".minsky/rules/user-preferences.mdc");
    for (const phrase of FULL_RULE_REQUIRED) {
      expect(fullRule).toContain(phrase);
    }
  });

  test("implement-task source and compiled skill carry the same continuation rule", () => {
    const surfaces = [implementTaskSkill.content, read(".claude/skills/implement-task/SKILL.md")];
    for (const content of surfaces) {
      for (const phrase of SKILL_REQUIRED) {
        expect(content).toContain(phrase);
      }
      expect(content).not.toContain("Quote the 2026-12-28 messages");
    }
  });

  test("a continuation request is an instruction to resume work, not to quote the incident", () => {
    // Replay stand-in: the compiled skill must tell the agent to continue the
    // original request after "can you proceed to do what I originally asked",
    // including after a status-only interruption, rather than ending on a list.
    const skill = read(".claude/skills/implement-task/SKILL.md");
    expect(skill).toContain("continue that work instead of ending on a recommendation list");
    expect(skill).toContain("does not start another diagnosis-only wave");
    expect(skill).toContain("writing-feedback-only stop");
  });
});
