/**
 * Codex Skills Compile Target
 *
 * Reads the same skill sources as `claude-skills` (`.minsky/skills/<name>/`) and
 * emits `.agents/skills/<name>/SKILL.md`, where Codex looks for skills. The file
 * content is identical to the Claude one; both targets are built by
 * `makeSkillsTarget` in `./claude-skills`.
 *
 * ## When it runs
 *
 * `minsky init` under Codex runs it, and so does `minsky compile --target
 * codex-skills`. A bare `minsky compile` and the pre-commit freshness check do
 * NOT select it. That is deliberate for now: this repository's own
 * `.agents/skills` holds copies nothing maintains, and selecting the target on
 * the presence of that folder would start regenerating them as a side effect of
 * shipping skills to other projects. Adding `codex-skills` to
 * `minskyCompileTargetsWithGateReport` (`../compile.ts`) and to
 * `compileCheckTargets` (`src/hooks/pre-commit.ts`) is the whole switch.
 *
 * ## Files that are not ours
 *
 * `.agents/skills` is also where third-party installers put skills. The compile
 * service refuses to overwrite a file that does not carry the generated-file
 * banner, so a skill somebody else installed under the same name stays.
 */

import { makeSkillsTarget, type SkillsTargetHarness } from "./claude-skills";

export const CODEX_SKILLS_HARNESS: SkillsTargetHarness = {
  id: "codex-skills",
  displayName: "Codex Skills",
  outputDirSegments: [".agents", "skills"],
  reportsListingBudget: false,
};

export const codexSkillsTarget = makeSkillsTarget(CODEX_SKILLS_HARNESS);
