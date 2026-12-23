/**
 * Emit the shipped skills next to the bundle. Part of `bun run build`
 * (`build.ts`) and of the native asset staging.
 *
 * `resolveSkillCorpusDir()` (packages/domain/src/skills/corpus.ts) looks for
 * `./skills/corpus` beside the compiled module first. This script is what puts
 * it there, the way `build-copy-hooks.ts` does for the hooks `init` installs.
 *
 * The names come from `SHIPPED_SKILLS`, the single list of what ships, so
 * adding a skill there ships it. The files are copied from `.claude/skills/`,
 * the COMPILED form: half of the shipped skills are `skill.ts` sources that only
 * load inside this repository. Only what the compile step emits for a skill is
 * copied: `SKILL.md` and `references/*.md`.
 *
 * Throws if a shipped skill is missing. A silent skip would ship rules that
 * name a skill the project then does not get.
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync } from "fs";
import { join } from "path";
import { SKILL_MAIN_FILE, SKILL_REFERENCES_DIR } from "../packages/domain/src/skills/corpus";
import { shippedSkillNames } from "../packages/domain/src/skills/shipped-skills";

/**
 * Where the compiled skills are read from, relative to the repository root. A build that runs
 * from a narrowed copy of the repository has to admit this folder: the native image's ignore
 * file does, and a test holds the two together.
 */
export const SKILL_SOURCE_DIR = ".claude/skills";

/** Copy every shipped skill into `outDir`; returns the files written, relative to it. */
export function copySkills(repoRoot: string, outDir: string): string[] {
  const sourceDir = join(repoRoot, SKILL_SOURCE_DIR);
  const written: string[] = [];
  for (const name of shippedSkillNames()) {
    const main = join(sourceDir, name, SKILL_MAIN_FILE);
    if (!existsSync(main)) throw new Error(`Shipped skill is not compiled: ${main}`);
    mkdirSync(join(outDir, name), { recursive: true });
    copyFileSync(main, join(outDir, name, SKILL_MAIN_FILE));
    written.push(join(name, SKILL_MAIN_FILE));

    const references = join(sourceDir, name, SKILL_REFERENCES_DIR);
    if (!existsSync(references)) continue;
    mkdirSync(join(outDir, name, SKILL_REFERENCES_DIR), { recursive: true });
    for (const entry of readdirSync(references)
      .filter((e) => e.endsWith(".md"))
      .sort()) {
      copyFileSync(join(references, entry), join(outDir, name, SKILL_REFERENCES_DIR, entry));
      written.push(join(name, SKILL_REFERENCES_DIR, entry));
    }
  }
  return written;
}
