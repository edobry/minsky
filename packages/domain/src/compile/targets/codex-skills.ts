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
 * This repository declares `codex-skills` in `compile.targets`, so a bare compile
 * writes the files and the pre-commit hook checks their freshness. The folder's
 * presence alone never opts another project in. `minsky init` under Codex and
 * `minsky compile --target codex-skills` can also run the target directly.
 *
 * ## Files that are not ours
 *
 * Third-party installers also write here. The compile service checks ownership
 * per file, including references, and skips foreign files by default.
 */

import { makeSkillsTarget, type SkillsTargetHarness } from "./claude-skills";

export const CODEX_SKILLS_HARNESS: SkillsTargetHarness = {
  id: "codex-skills",
  displayName: "Codex Skills",
  outputDirSegments: [".agents", "skills"],
  reportsListingBudget: false,
};

export const codexSkillsTarget = makeSkillsTarget(CODEX_SKILLS_HARNESS);
