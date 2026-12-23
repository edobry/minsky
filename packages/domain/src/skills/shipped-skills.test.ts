/**
 * The skills Minsky installs are exactly the ones its shipped rules name.
 *
 * A rule that sends an agent to `/plan-task` in a project that has no such skill
 * is the defect this list exists to prevent, so the list is checked against the
 * rule texts in both directions.
 */

import { describe, expect, test } from "bun:test";

import type { RuleTier } from "../definitions/types";
import { loadRuleCorpus } from "../rules/corpus";
import {
  NAMED_BUT_NOT_SKILLS,
  SHIPPED_PACK,
  SHIPPED_SKILLS,
  findUnshippedSkillReferences,
  shippedSkillNames,
} from "./shipped-skills";
import { findSkillReferences } from "./skill-references";

const TIER_RANK = { base: 0, opinionated: 1, style: 2 } as const;

describe("findSkillReferences", () => {
  test("finds a slash command in backticks, with or without arguments", () => {
    expect(findSkillReferences("run `/plan-task` then `/implement-task mt#1`")).toEqual([
      "implement-task",
      "plan-task",
    ]);
  });

  test("finds a skill named by its file or by the word skill", () => {
    expect(
      findSkillReferences(
        "requires the git-safety skill. See `.claude/skills/git-safety/SKILL.md`."
      )
    ).toEqual(["git-safety"]);
  });

  test("ignores URL paths and plain prose", () => {
    expect(
      findSkillReferences("`GET /health`, the page `/agents/<id>`, and the next skill in the chain")
    ).toEqual([]);
  });

  test("finds every name of a chain inside one pair of backticks", () => {
    expect(findSkillReferences("walk `/alpha-one → /beta-two -> /gamma-three` in order")).toEqual([
      "alpha-one",
      "beta-two",
      "gamma-three",
    ]);
  });

  test("finds every name of a chain in a fenced block", () => {
    const text = [
      "The loop is:",
      "",
      "```",
      "/create-task → /plan-task → /implement-task → /prepare-pr → merge",
      "```",
    ].join("\n");
    expect(findSkillReferences(text)).toEqual([
      "create-task",
      "implement-task",
      "plan-task",
      "prepare-pr",
    ]);
  });

  test("ignores paths in code, quoted or behind other text, in a fenced block too", () => {
    const text = [
      "```ts",
      "app.get('/api/users', handler);",
      "const API_PREFIX = '/api';",
      "app.get(`${API_PREFIX}/users`, handler);",
      "cd /tmp && ls /usr/local/bin",
      "/usr/bin/env bun",
      "```",
      "Then `curl -s http://host/health` and `GET /health`.",
    ].join("\n");
    expect(findSkillReferences(text)).toEqual([]);
  });
});

describe("shipped skills and the shipped rules", () => {
  test("every skill a shipped rule names is shipped, or listed as deliberately not a skill", async () => {
    const corpus = await loadRuleCorpus();
    expect(findUnshippedSkillReferences(corpus.map((r) => ({ id: r.id, text: r.raw })))).toEqual(
      []
    );
  });

  test("a rule that names a skill Minsky does not ship is reported with the rule's id", () => {
    const rules = [{ id: "some-rule", text: "Before merging, run `/no-such-skill`." }];
    expect(findUnshippedSkillReferences(rules)).toEqual([
      { rule: "some-rule", skill: "no-such-skill" },
    ]);
  });

  test("a name added to the fenced lifecycle chain of key-workflows is reported", async () => {
    const corpus = await loadRuleCorpus();
    const keyWorkflows = corpus.find((r) => r.id === "key-workflows");
    const chain = "/create-task → /plan-task → /implement-task → /prepare-pr → merge";
    expect(keyWorkflows?.raw).toContain(chain);

    const withNewStep = (keyWorkflows?.raw ?? "").replace(
      chain,
      "/create-task → /plan-task → /new-step → /implement-task → /prepare-pr → merge"
    );
    expect(findUnshippedSkillReferences([{ id: "key-workflows", text: withNewStep }])).toEqual([
      { rule: "key-workflows", skill: "new-step" },
    ]);
  });

  test("every shipped skill is named by at least one shipped rule", async () => {
    const corpus = await loadRuleCorpus();
    const named = new Set(corpus.flatMap((r) => findSkillReferences(r.raw)));
    expect(shippedSkillNames().filter((name) => !named.has(name))).toEqual([]);
  });

  test("a skill is as strict as the strictest rule that names it", async () => {
    const corpus = await loadRuleCorpus();
    for (const skill of SHIPPED_SKILLS) {
      const tiers: RuleTier[] = corpus
        .filter((r) => findSkillReferences(r.raw).includes(skill.name))
        .map((r) => r.rule.tier ?? "opinionated");
      const strictest = tiers.sort((a, b) => TIER_RANK[a] - TIER_RANK[b])[0];
      expect([skill.name, skill.tier]).toEqual([skill.name, strictest ?? "named by no rule"]);
    }
  });

  test("every entry carries the one pack value", () => {
    expect(SHIPPED_SKILLS.filter((s) => s.pack !== SHIPPED_PACK)).toEqual([]);
  });

  test("a name excused as not a skill is not also shipped, and says why", () => {
    for (const [name, reason] of Object.entries(NAMED_BUT_NOT_SKILLS)) {
      expect(shippedSkillNames()).not.toContain(name);
      expect(reason.length).toBeGreaterThan(10);
    }
  });
});
