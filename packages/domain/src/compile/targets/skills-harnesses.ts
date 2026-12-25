/**
 * Every harness a skills compile target exists for, in one list.
 *
 * Code that must reach every folder compiled skills are written to (removing a
 * disabled skill, for one) reads the folders from here and not from a list of
 * its own. `./codex-skills.test.ts` compares this list with the skills targets
 * the compile service registers, so a third harness added through
 * `makeSkillsTarget` fails that test until it is listed here.
 */

import { CLAUDE_SKILLS_HARNESS, type SkillsTargetHarness } from "./claude-skills";
import { CODEX_SKILLS_HARNESS } from "./codex-skills";

export const SKILLS_HARNESSES: readonly SkillsTargetHarness[] = [
  CLAUDE_SKILLS_HARNESS,
  CODEX_SKILLS_HARNESS,
];

/** The output folder of every skills harness, relative to the project, with forward slashes. */
export function compiledSkillDirs(): string[] {
  return SKILLS_HARNESSES.map((harness) => harness.outputDirSegments.join("/"));
}
