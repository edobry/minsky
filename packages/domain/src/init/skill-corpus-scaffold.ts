/**
 * Install the shipped skills into a project as sources it owns.
 *
 * The skills land in `.minsky/skills/<name>/`, committed like the rules in
 * `.minsky/rules/`. The project's own compile step turns them into
 * `.claude/skills/` or `.agents/skills/`.
 *
 * ## Telling an edit from an old version
 *
 * Rules answer this with a list of every content Minsky ever shipped
 * (`./shipped-rule-versions.ts`), generated from this repository's git history
 * of the rule corpus folder. Skills have no such folder: the corpus is compiled
 * output. So the project records what was installed instead:
 * {@link SHIPPED_SKILLS_MANIFEST} holds a hash per installed file. A file whose
 * content still matches its recorded hash was not edited and may be replaced or
 * removed; any other file is the user's and is left alone.
 *
 * ## Whose skill a folder is
 *
 * `SKILL.md` decides. When it is neither what Minsky installed nor what Minsky
 * ships now, the skill is the user's, and nothing in its folder is written:
 * not a missing reference file either, which the user may have left out on
 * purpose.
 *
 * ## What a run may change
 *
 * Same rule as `scaffoldRulesFromCorpus`: without `overwrite` an existing file
 * is never rewritten, so a plain second `init` changes nothing. Leaving a skill
 * out (`skills.disabled`) is an explicit statement in the project's config and
 * is acted on in every run.
 *
 * ## Leaving out a skill that was edited
 *
 * An edited file is never deleted. So a disabled skill with an edit in any of
 * its files keeps ALL its files, stays compiled and stays active, and `init`
 * says so on every run: the record in the manifest is kept for exactly that.
 * Once the user has deleted the edited file, the next run removes the rest,
 * the compiled copies and the record.
 */

import path from "path";

import { REFERENCE_FILE_BANNER, SKILL_TS_SOURCE } from "../compile/targets/claude-skills";
import { compiledSkillDirs } from "../compile/targets/skills-harnesses";
import { parseYamlText } from "../configuration/parse-config-text";
import type { FsLike } from "../interfaces/fs-like";
import { COMPILE_GENERATED_BANNER } from "../rules/compile/banner-constants";
import { explainRuleSelection } from "../rules/rule-selection";
import { projectConfigPath } from "../rules/selection-resolution";
import {
  SKILL_MAIN_FILE,
  SKILL_REFERENCES_DIR,
  loadSkillCorpus,
  type CorpusSkill,
} from "../skills/corpus";
import { SHIPPED_SKILLS, type ShippedSkill } from "../skills/shipped-skills";
import { hashRuleVersion } from "./shipped-rule-versions";

/** Where a project keeps its skill sources. */
export const SKILL_SOURCE_DIR = ".minsky/skills";

/** What Minsky installed, by skill and file, as content hashes. */
export const SHIPPED_SKILLS_MANIFEST = ".minsky/shipped-skills.json";

export type SkillScaffoldFsDeps = Pick<
  FsLike,
  "readFile" | "writeFile" | "exists" | "unlink" | "mkdir" | "readdir" | "rm"
>;

export type SkillScaffoldOutcome =
  | { name: string; action: "written" }
  | { name: string; action: "refreshed" }
  | { name: string; action: "kept-existing" }
  | { name: string; action: "diverged"; reason: string }
  | { name: string; action: "removed" }
  | { name: string; action: "kept-edited"; files: string[] };

export interface SkillScaffoldResult {
  readonly outcomes: SkillScaffoldOutcome[];
  /** Skills present in the project whose content is not Minsky's; left alone. */
  readonly diverged: string[];
  /** Disabled skills whose untouched files were deleted in this run. */
  readonly removed: string[];
  /** Disabled skills with an edited file. All their files stay and they stay active. */
  readonly keptEdited: string[];
  /** Installed skills the project may leave out. */
  readonly declinable: string[];
  /** `skills.disabled` entries naming a skill that cannot be left out. */
  readonly refusedDisables: string[];
  /** `skills.disabled` entries naming no shipped skill. */
  readonly unknownDisables: string[];
}

export interface SkillSelectionConfig {
  disabled: string[];
  /** Set when the config file exists and could not be read or parsed. */
  parseError?: string;
}

/** Read `skills.disabled` from the project's `.minsky/config.yaml`. */
export async function readSkillSelectionConfig(
  repoPath: string,
  fs: Pick<FsLike, "readFile">
): Promise<SkillSelectionConfig> {
  const configPath = projectConfigPath(repoPath);
  let content: string;
  try {
    content = String(await fs.readFile(configPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return { disabled: [] };
    return {
      disabled: [],
      parseError: `could not read ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  try {
    const raw = (parseYamlText(content) as Record<string, unknown> | null) ?? {};
    const disabled = (raw["skills"] as Record<string, unknown> | undefined)?.["disabled"];
    return {
      disabled: Array.isArray(disabled)
        ? disabled.filter((v): v is string => typeof v === "string")
        : [],
    };
  } catch (error) {
    return {
      disabled: [],
      parseError: `could not parse ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

type Manifest = Record<string, Record<string, string>>;

async function readManifest(repoPath: string, fs: SkillScaffoldFsDeps): Promise<Manifest> {
  const manifestPath = path.join(repoPath, SHIPPED_SKILLS_MANIFEST);
  if (!(await fs.exists(manifestPath))) return {};
  try {
    const parsed = JSON.parse(await fs.readFile(manifestPath, "utf-8")) as { skills?: Manifest };
    return parsed.skills && typeof parsed.skills === "object" ? parsed.skills : {};
  } catch {
    // intentional-swallow: an unreadable manifest means nothing is known to be
    // untouched, which is the safe reading: every existing file is then kept.
    return {};
  }
}

function serializeManifest(skills: Manifest): string {
  const sorted: Manifest = {};
  for (const name of Object.keys(skills).sort()) {
    const files = skills[name] ?? {};
    sorted[name] = Object.fromEntries(
      Object.keys(files)
        .sort()
        .map((f) => [f, files[f] ?? ""])
    );
  }
  return `${JSON.stringify({ version: 1, skills: sorted }, null, 2)}\n`;
}

async function removeDirIfEmpty(dir: string, fs: SkillScaffoldFsDeps): Promise<void> {
  if (!(await fs.exists(dir))) return;
  if ((await fs.readdir(dir)).length === 0) await fs.rm(dir, { recursive: true, force: true });
}

/** Delete the compiled copies of a skill that carry Minsky's banner. */
async function removeCompiledCopies(
  repoPath: string,
  name: string,
  fs: SkillScaffoldFsDeps
): Promise<void> {
  for (const compiledDir of compiledSkillDirs()) {
    const dir = path.join(repoPath, ...compiledDir.split("/"), name);
    const main = path.join(dir, SKILL_MAIN_FILE);
    if (!(await fs.exists(main))) continue;
    if (!(await fs.readFile(main, "utf-8")).includes(COMPILE_GENERATED_BANNER)) continue;
    await fs.unlink(main);

    const references = path.join(dir, SKILL_REFERENCES_DIR);
    if (await fs.exists(references)) {
      for (const entry of await fs.readdir(references)) {
        const file = path.join(references, entry);
        if ((await fs.readFile(file, "utf-8")).startsWith(REFERENCE_FILE_BANNER)) {
          await fs.unlink(file);
        }
      }
      await removeDirIfEmpty(references, fs);
    }
    await removeDirIfEmpty(dir, fs);
  }
}

export interface ScaffoldSkillsOptions {
  /** The skills to install. Defaults to the shipped corpus. */
  corpus?: readonly CorpusSkill[];
  /** Tier and pack per skill. Defaults to {@link SHIPPED_SKILLS}. */
  shipped?: readonly ShippedSkill[];
  /** `skills.disabled` from the project config. */
  disabled?: readonly string[];
}

export async function scaffoldSkillsFromCorpus(
  repoPath: string,
  overwrite: boolean,
  fs: SkillScaffoldFsDeps,
  options: ScaffoldSkillsOptions = {}
): Promise<SkillScaffoldResult> {
  const shipped = options.shipped ?? SHIPPED_SKILLS;
  const corpus = options.corpus ?? (await loadSkillCorpus());
  const names = corpus.map((s) => s.name);

  // The rule resolver, unchanged: tier defaults on, `disabled` subtracts, and a
  // `base` entry refuses to be subtracted. One resolver for rules and skills
  // keeps "may this be turned off" a single answer.
  const selection = explainRuleSelection(
    names,
    { presets: [], enabled: [], disabled: [...(options.disabled ?? [])] },
    { tiers: shipped.map((s) => ({ id: s.name, tier: s.tier })) }
  );

  const sourceRoot = path.join(repoPath, ...SKILL_SOURCE_DIR.split("/"));
  const manifest = await readManifest(repoPath, fs);
  const before = serializeManifest(manifest);
  const outcomes: SkillScaffoldOutcome[] = [];

  for (const skill of corpus) {
    const skillDir = path.join(sourceRoot, skill.name);
    const recorded = manifest[skill.name];

    const mainPath = path.join(skillDir, SKILL_MAIN_FILE);

    if (!selection.active.has(skill.name)) {
      if (!recorded) {
        // Never installed by Minsky, so no source here is ours to remove. A
        // compiled copy under Minsky's banner with no source behind it is
        // output nothing will regenerate; with a source it is the compiled form
        // of the project's own skill and stays.
        const hasSource =
          (await fs.exists(mainPath)) || (await fs.exists(path.join(skillDir, SKILL_TS_SOURCE)));
        if (!hasSource) await removeCompiledCopies(repoPath, skill.name, fs);
        continue;
      }

      // Look at every file before deleting any: one edited file keeps them all.
      const untouched: string[] = [];
      const edited: string[] = [];
      for (const [file, hash] of Object.entries(recorded)) {
        const target = path.join(skillDir, ...file.split("/"));
        if (!(await fs.exists(target))) continue;
        if (hashRuleVersion(await fs.readFile(target, "utf-8")) === hash) untouched.push(target);
        else edited.push(file);
      }
      if (edited.length > 0) {
        // The record stays, so the next run looks again and can finish the
        // removal once the edited file is gone.
        outcomes.push({ name: skill.name, action: "kept-edited", files: edited.sort() });
        continue;
      }

      for (const target of untouched) await fs.unlink(target);
      delete manifest[skill.name];
      await removeDirIfEmpty(path.join(skillDir, SKILL_REFERENCES_DIR), fs);
      await removeDirIfEmpty(skillDir, fs);
      await removeCompiledCopies(repoPath, skill.name, fs);
      outcomes.push({ name: skill.name, action: "removed" });
      continue;
    }

    if (await fs.exists(path.join(skillDir, SKILL_TS_SOURCE))) {
      outcomes.push({
        name: skill.name,
        action: "diverged",
        reason: `the project has its own ${SKILL_SOURCE_DIR}/${skill.name}/${SKILL_TS_SOURCE}`,
      });
      continue;
    }

    // Whose skill is this folder? `SKILL.md` decides, before anything is
    // written: a missing reference file is not put into a skill that is the
    // user's.
    if (await fs.exists(mainPath)) {
      const existingHash = hashRuleVersion(await fs.readFile(mainPath, "utf-8"));
      const shippedMain = skill.files.find((f) => f.path === SKILL_MAIN_FILE);
      const isMinskys =
        existingHash === recorded?.[SKILL_MAIN_FILE] ||
        (shippedMain !== undefined && existingHash === hashRuleVersion(shippedMain.content));
      if (!isMinskys) {
        outcomes.push({
          name: skill.name,
          action: "diverged",
          reason: recorded
            ? `${SKILL_MAIN_FILE} does not match what Minsky installed, so it has local edits ` +
              `and nothing in the skill's folder was changed`
            : `the project has its own ${SKILL_SOURCE_DIR}/${skill.name}/${SKILL_MAIN_FILE}, and ` +
              `nothing in the skill's folder was changed`,
        });
        continue;
      }
    }

    const existedBefore = await fs.exists(mainPath);
    const entry: Record<string, string> = { ...(recorded ?? {}) };
    let wrote = false;
    let refreshed = false;
    const editedFiles: string[] = [];

    for (const file of skill.files) {
      const target = path.join(skillDir, ...file.path.split("/"));
      const shippedHash = hashRuleVersion(file.content);

      if (!(await fs.exists(target))) {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, file.content);
        entry[file.path] = shippedHash;
        wrote = true;
        continue;
      }

      const existingHash = hashRuleVersion(await fs.readFile(target, "utf-8"));
      if (existingHash === shippedHash) {
        entry[file.path] = shippedHash;
        continue;
      }
      if (recorded?.[file.path] !== existingHash) {
        editedFiles.push(file.path);
        continue;
      }
      if (!overwrite) continue; // an older untouched copy; `--overwrite` replaces it
      await fs.writeFile(target, file.content);
      entry[file.path] = shippedHash;
      refreshed = true;
    }

    // A file an earlier version shipped and this one does not.
    const current = new Set(skill.files.map((f) => f.path));
    for (const [file, hash] of Object.entries(recorded ?? {})) {
      if (current.has(file) || !overwrite) continue;
      const target = path.join(skillDir, ...file.split("/"));
      if (
        (await fs.exists(target)) &&
        hashRuleVersion(await fs.readFile(target, "utf-8")) === hash
      ) {
        await fs.unlink(target);
        refreshed = true;
      }
      delete entry[file];
    }

    if (Object.keys(entry).length > 0) manifest[skill.name] = entry;

    if (editedFiles.length > 0) {
      outcomes.push({
        name: skill.name,
        action: "diverged",
        reason:
          `${editedFiles.join(", ")} ${editedFiles.length === 1 ? "does" : "do"} not match ` +
          `what Minsky installed, so ${editedFiles.length === 1 ? "it has" : "they have"} ` +
          `local edits and ${editedFiles.length === 1 ? "was" : "were"} left alone`,
      });
    } else if (refreshed) {
      outcomes.push({ name: skill.name, action: "refreshed" });
    } else if (wrote && !existedBefore) {
      outcomes.push({ name: skill.name, action: "written" });
    } else if (wrote) {
      outcomes.push({ name: skill.name, action: "refreshed" });
    } else {
      outcomes.push({ name: skill.name, action: "kept-existing" });
    }
  }

  const after = serializeManifest(manifest);
  if (after !== before) {
    const manifestPath = path.join(repoPath, SHIPPED_SKILLS_MANIFEST);
    await fs.mkdir(path.dirname(manifestPath), { recursive: true });
    await fs.writeFile(manifestPath, after);
  }

  const tierOf = new Map(shipped.map((s) => [s.name, s.tier]));
  const named = (action: SkillScaffoldOutcome["action"]): string[] =>
    outcomes
      .filter((o) => o.action === action)
      .map((o) => o.name)
      .sort();

  return {
    outcomes,
    diverged: named("diverged"),
    removed: named("removed"),
    keptEdited: named("kept-edited"),
    declinable: names
      .filter((n) => selection.active.has(n) && tierOf.get(n) !== "base" && Boolean(manifest[n]))
      .sort(),
    refusedDisables: selection.refusedDisables,
    unknownDisables: selection.unresolvedIds,
  };
}

/** Operator-facing lines for a scaffold result: routine ones and warnings. */
export function describeSkillScaffoldResult(result: SkillScaffoldResult): {
  info: string[];
  warnings: string[];
} {
  const info: string[] = [];
  const warnings: string[] = [];
  const names = (action: SkillScaffoldOutcome["action"]): string[] =>
    result.outcomes.filter((o) => o.action === action).map((o) => o.name);

  const written = names("written");
  if (written.length > 0) {
    const leaveOut =
      result.declinable.length > 0
        ? ` To leave one out, list it under \`skills.disabled\` in .minsky/config.yaml and run ` +
          `\`minsky init --overwrite\`; that works for ${result.declinable.join(", ")}. The others ` +
          `are named by rules that cannot be turned off.`
        : "";
    info.push(
      `minsky init: wrote ${written.length} skill(s) to ${SKILL_SOURCE_DIR} — ` +
        `${written.join(", ")}. The rules installed above name them.${leaveOut}`
    );
  }
  const refreshed = names("refreshed");
  if (refreshed.length > 0) {
    info.push(
      `minsky init: refreshed ${refreshed.length} skill(s) that still had the content Minsky ` +
        `installed — ${refreshed.join(", ")}.`
    );
  }
  if (result.removed.length > 0) {
    info.push(
      `minsky init: removed ${result.removed.length} skill(s) listed under skills.disabled — ` +
        `${result.removed.join(", ")}.`
    );
  }
  for (const outcome of result.outcomes) {
    if (outcome.action === "diverged") {
      warnings.push(`minsky init: kept your skill "${outcome.name}" — ${outcome.reason}.`);
    }
  }
  for (const outcome of result.outcomes) {
    if (outcome.action !== "kept-edited") continue;
    const files = outcome.files.map((f) => `${SKILL_SOURCE_DIR}/${outcome.name}/${f}`);
    warnings.push(
      `minsky init: "${outcome.name}" is listed under skills.disabled, but ${files.join(", ")} ` +
        `${files.length === 1 ? "has" : "have"} your edits. Nothing of the skill was deleted, ` +
        `and it is still active. To remove it, delete ` +
        `${files.length === 1 ? "that file" : "those files"} and run \`minsky init --overwrite\` ` +
        `again.`
    );
  }
  if (result.refusedDisables.length > 0) {
    warnings.push(
      `minsky init: skills.disabled names ${result.refusedDisables.join(", ")}, which a rule ` +
        `that cannot be turned off sends the agent to. Still installed.`
    );
  }
  if (result.unknownDisables.length > 0) {
    warnings.push(
      `minsky init: skills.disabled names ${result.unknownDisables.join(", ")}, which Minsky ` +
        `does not ship. Nothing to leave out; check the spelling.`
    );
  }
  return { info, warnings };
}
