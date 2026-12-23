/**
 * The skills Minsky ships, as files a project can hold as its own sources.
 *
 * ## Where the files come from
 *
 * The corpus is the COMPILED form of this repository's skills
 * (`.claude/skills/<name>/`), not their sources. Half of the shipped skills are
 * written as `skill.ts` modules that import from Minsky's own packages, which a
 * foreign project cannot load; the compiled `SKILL.md` is self-contained
 * markdown. `scripts/build-copy-skills.ts` copies it beside the bundle, the way
 * `scripts/build-copy-hooks.ts` copies the compiled hooks.
 *
 * ## Why the banner is taken off
 *
 * In the project the copy becomes a SOURCE under `.minsky/skills/`, which the
 * project's own `minsky compile` turns into `.claude/skills/` or
 * `.agents/skills/`. A source that says "generated, do not edit" would tell the
 * user the opposite of what is true, and the compile step would add a second
 * banner on top.
 *
 * ## Resolution
 *
 * Same shape as `rules/corpus.ts` and `setup/hook-provisioning.ts`: an ordered
 * list ending in an error that names every path tried. A corpus that silently
 * resolves to nothing would reproduce the defect this module fixes, a project
 * whose rules name skills it does not have.
 */

import { existsSync } from "fs";
import { resolveNativeAssetDir } from "@minsky/shared/native-distribution";
import path from "path";
import { fileURLToPath } from "url";

import {
  REFERENCE_FILE_BANNER,
  SKILL_MD_SOURCE,
  SKILL_REFERENCES_DIR,
} from "../compile/targets/claude-skills";
import type { FsLike } from "../interfaces/fs-like";
import { createRealFs } from "../interfaces/real-fs";
import { COMPILE_GENERATED_BANNER } from "../rules/compile/banner-constants";
import { shippedSkillNames } from "./shipped-skills";

export type SkillCorpusFsDeps = Pick<FsLike, "readdir" | "readFile" | "exists">;

/** Environment override for the corpus location. */
export const SKILL_CORPUS_DIR_ENV = "MINSKY_SKILL_CORPUS_DIR";

/**
 * The file and folder names of a skill are the compile step's: a shipped skill
 * is a source that step reads, so there is one definition, in
 * `../compile/targets/claude-skills`.
 */
export const SKILL_MAIN_FILE = SKILL_MD_SOURCE;
export { SKILL_REFERENCES_DIR };

/** A skill that must be present for a folder to count as the corpus. */
const CORPUS_SENTINEL = path.join("plan-task", SKILL_MAIN_FILE);

export interface CorpusSkillFile {
  /** Path inside the skill's folder, with forward slashes. */
  readonly path: string;
  readonly content: string;
}

export interface CorpusSkill {
  readonly name: string;
  readonly files: CorpusSkillFile[];
}

/**
 * Locate the shipped skill corpus.
 *
 * Candidates, first existing wins:
 *   1. `MINSKY_SKILL_CORPUS_DIR` (errors if set but missing).
 *   2. Assets embedded in the native executable.
 *   3. `./skills/corpus` beside the compiled module (the bundled layout).
 *   4. This repository's `.claude/skills` (the dev-checkout layout).
 */
export function resolveSkillCorpusDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[SKILL_CORPUS_DIR_ENV];
  if (override) {
    if (!existsSync(override)) {
      throw new Error(
        `${SKILL_CORPUS_DIR_ENV}=${override} but that directory does not exist. ` +
          `Point it at a directory of compiled skills, or unset it to use the default.`
      );
    }
    return override;
  }

  const native = resolveNativeAssetDir("skills/corpus", CORPUS_SENTINEL);
  if (native) return native;
  const candidates = [
    fileURLToPath(new URL("./skills/corpus", import.meta.url)),
    fileURLToPath(new URL("../../../../.claude/skills", import.meta.url)),
  ];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, CORPUS_SENTINEL))) return candidate;
  }
  throw new Error(
    `Minsky skill corpus not found. Tried: ${candidates.join(", ")}. ` +
      `This indicates the installed build does not ship the skills; check that ` +
      `\`bun run build\` ran. ` +
      `Set ${SKILL_CORPUS_DIR_ENV} to an absolute path containing ${CORPUS_SENTINEL}.`
  );
}

/** Take the compile step's banner off a compiled `SKILL.md`. */
export function stripSkillBanner(content: string): string {
  return content.replace(`---\n${COMPILE_GENERATED_BANNER}\n`, "---\n");
}

/** Take the compile step's banner off a compiled reference file. */
export function stripReferenceBanner(content: string): string {
  return content.startsWith(REFERENCE_FILE_BANNER)
    ? content.slice(REFERENCE_FILE_BANNER.length).replace(/^\n+/, "")
    : content;
}

/**
 * Read the shipped skills, sorted by name.
 *
 * Only `SKILL.md` and `references/*.md` are read: that is all the compile step
 * emits for a skill. A shipped skill that is missing is an error, because the
 * corpus is our own artifact and a gap in it is a build defect.
 */
export async function loadSkillCorpus(
  corpusDir?: string,
  fs: SkillCorpusFsDeps = createRealFs(),
  names: readonly string[] = shippedSkillNames()
): Promise<CorpusSkill[]> {
  const dir = corpusDir ?? resolveSkillCorpusDir();
  const skills: CorpusSkill[] = [];

  for (const name of [...names].sort()) {
    const mainPath = path.join(dir, name, SKILL_MAIN_FILE);
    if (!(await fs.exists(mainPath))) {
      throw new Error(
        `Shipped skill corpus at ${dir} has no ${name}/${SKILL_MAIN_FILE}. ` +
          `Every skill in SHIPPED_SKILLS must be compiled and copied by the build.`
      );
    }
    const files: CorpusSkillFile[] = [
      { path: SKILL_MAIN_FILE, content: stripSkillBanner(await fs.readFile(mainPath, "utf-8")) },
    ];

    const referencesDir = path.join(dir, name, SKILL_REFERENCES_DIR);
    if (await fs.exists(referencesDir)) {
      const entries = (await fs.readdir(referencesDir)).filter((e) => e.endsWith(".md")).sort();
      for (const entry of entries) {
        const raw = await fs.readFile(path.join(referencesDir, entry), "utf-8");
        files.push({
          path: `${SKILL_REFERENCES_DIR}/${entry}`,
          content: stripReferenceBanner(raw),
        });
      }
    }
    skills.push({ name, files });
  }

  return skills;
}
