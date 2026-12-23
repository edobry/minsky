/**
 * The skills Minsky installs into a project it manages.
 *
 * The rules `init` installs tell an agent to run `/plan-task`,
 * `/implement-task` and so on. Until this list existed `init` installed none of
 * those skills, so the agent was sent to commands it could not find. The list
 * is the skills the shipped rules name, no more:
 * `./shipped-skills.test.ts` fails when a shipped rule names a skill that is
 * not here, and when an entry here is named by no shipped rule.
 *
 * ## Tier
 *
 * Same three values as rules (`RuleTier`). A skill is as strict as the
 * strictest rule that names it: a `base` rule cannot be turned off, so the
 * skill it sends the agent to cannot be either.
 *
 * ## Pack
 *
 * Every entry carries {@link SHIPPED_PACK}. Nothing reads the value yet. It is
 * here so that sorting what ships by relevance later is a change to this one
 * constant and these entries, not a new field threaded through every consumer.
 */

import type { RuleTier } from "../definitions/types";
import { findSkillReferences } from "./skill-references";

/** The one pack value in use. Rename here. */
export const SHIPPED_PACK = "core";

export interface ShippedSkill {
  /** Folder name under `.minsky/skills/`, and the slash command. */
  readonly name: string;
  readonly tier: RuleTier;
  readonly pack: string;
}

const skill = (name: string, tier: RuleTier): ShippedSkill => ({ name, tier, pack: SHIPPED_PACK });

export const SHIPPED_SKILLS: readonly ShippedSkill[] = [
  skill("classify-before-deferring", "base"),
  skill("create-task", "base"),
  skill("error-handling", "opinionated"),
  skill("git-safety", "opinionated"),
  skill("implement-task", "base"),
  skill("merge-coordination", "base"),
  skill("orchestrate", "base"),
  skill("plan-task", "base"),
  skill("prepare-pr", "base"),
  skill("verify-task", "base"),
];

/**
 * Names a shipped rule writes like a skill that are deliberately not shipped,
 * each with the reason. Keep it short: an entry here is a rule text that reads
 * as if a skill existed.
 */
export const NAMED_BUT_NOT_SKILLS: Readonly<Record<string, string>> = {
  "review-pr":
    "key-workflows names it only to say that no manual review command is needed; no such skill exists",
  api: "constants-management writes `/api` as an example of a URL prefix worth a constant; it is a path, not a command",
};

export function shippedSkillNames(): string[] {
  return SHIPPED_SKILLS.map((s) => s.name);
}

export interface UnshippedSkillReference {
  readonly rule: string;
  readonly skill: string;
}

/** Every skill name a rule text refers to that is neither shipped nor excused. */
export function findUnshippedSkillReferences(
  rules: ReadonlyArray<{ id: string; text: string }>
): UnshippedSkillReference[] {
  const known = new Set([...shippedSkillNames(), ...Object.keys(NAMED_BUT_NOT_SKILLS)]);
  return rules.flatMap((rule) =>
    findSkillReferences(rule.text)
      .filter((name) => !known.has(name))
      .map((name) => ({ rule: rule.id, skill: name }))
  );
}
