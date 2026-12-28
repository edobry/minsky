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

import { createHash } from "crypto";
import { basename, dirname, join } from "path";
import { COMPILE_GENERATED_BANNER } from "../../rules/compile/banner-constants";
import { readDeclaredCompileTargets } from "../declared-targets";
import { destinationPermissionError, destinationPermissionReason } from "../foreign-file-guard";
import type { MinskyCompileFsDeps } from "../types";
import {
  makeSkillsTarget,
  SKILL_MD_SOURCE,
  SKILL_TS_SOURCE,
  type SkillsTargetHarness,
} from "./claude-skills";

const AGENTS = ".agents";
const SKILLS = "skills";
const ARCHIVE = ".minsky-skills";

// A generation banner alone cannot distinguish edits or older copies from our last write.
// Keep one recoverable copy outside discovery. Bind the checksum to its name so that a
// moved, edited or unrelated archive file neither authorizes retirement nor gets replaced.
function snapshot(name: string, content: string): string {
  const digest = createHash("sha256").update(name).update("\0").update(content).digest("hex");
  return `<!-- minsky codex skill ${digest} -->\n${content}`;
}

// Only destination operations go through this boundary. Never turn a source
// permission failure into apparent evidence that the source has been removed.
async function destination<T>(
  fs: MinskyCompileFsDeps,
  path: string,
  operation: () => Promise<T>
): Promise<T | undefined> {
  try {
    return await operation();
  } catch (error) {
    if (!destinationPermissionError(error)) throw error;
    fs.reportDestinationSkip?.(path, destinationPermissionReason(path));
    return undefined;
  }
}

async function entry(fs: MinskyCompileFsDeps, path: string) {
  try {
    return await fs.lstat?.(path);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
}

async function readSkill(fs: MinskyCompileFsDeps, path: string) {
  return destination(fs, path, async () => {
    if (!(await entry(fs, dirname(path)))?.isDirectory() || !(await entry(fs, path))?.isFile()) {
      return undefined;
    }
    return fs.readFile(path, "utf-8");
  });
}

async function saveSnapshot(
  fs: MinskyCompileFsDeps,
  archive: string,
  path: string,
  content: string
): Promise<void> {
  // The service may have declined this write as foreign or inaccessible.
  if ((await readSkill(fs, path)) !== content) return;
  const name = basename(dirname(path));
  const copy = join(archive, `${name}.md`);
  await destination(fs, copy, async () => {
    const previous = await entry(fs, copy);
    const next = snapshot(name, content);
    if (previous) {
      if (!previous.isFile()) return;
      const saved = await fs.readFile(copy, "utf-8");
      const body = saved.slice(saved.indexOf("\n") + 1);
      if (saved === next || saved !== snapshot(name, body)) return;
    }
    await fs.writeFile(copy, next, "utf-8");
  });
}

// Discovery treats failed access checks as absence, and a source can emit a skill
// under a different name. A missing output is only evidence of retirement when
// an independent listing can account for every canonical source by name.
async function accountedForSources(
  root: string,
  fs: MinskyCompileFsDeps,
  renderedBySource: ReadonlyMap<string, string>
): Promise<boolean> {
  const sources = join(root, ".minsky", SKILLS);
  for (const name of await fs.readdir(sources)) {
    const dir = join(sources, name);
    const stat = await entry(fs, dir);
    if (stat?.isFile()) continue;
    if (!stat?.isDirectory()) return false;
    const entries = await fs.readdir(dir);
    const md = entries.includes(SKILL_MD_SOURCE);
    const ts = entries.includes(SKILL_TS_SOURCE);
    if (md && ts) return false;
    if (md && !renderedBySource.has(join(dir, SKILL_MD_SOURCE))) return false;
    if (ts && !renderedBySource.has(join(dir, SKILL_TS_SOURCE))) return false;
  }
  return true;
}

/**
 * Accept any single-segment `<dirName>.md` snapshot matching the skill folder
 * names `discoverSkillSources` can compile (including underscores or mixed case),
 * while rejecting empty stems, `.` / `..`, and path separators (mt#1908).
 */
function isRecoverySnapshotFile(file: string): boolean {
  if (!file.endsWith(".md")) return false;
  const name = file.slice(0, -3);
  return (
    name.length > 0 && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\\")
  );
}

async function reconcileSkills(
  root: string,
  fs: MinskyCompileFsDeps,
  expected: ReadonlySet<string>,
  renderedBySource: ReadonlyMap<string, string>,
  writing?: ReadonlyMap<string, string>
): Promise<string[]> {
  if (
    !fs.lstat ||
    !(await readDeclaredCompileTargets(root, fs))?.includes(CODEX_SKILLS_HARNESS.id)
  ) {
    return [];
  }
  const agents = join(root, AGENTS);
  const output = join(agents, SKILLS);
  for (const dir of [agents, output]) {
    if (!(await destination(fs, dir, () => entry(fs, dir)))?.isDirectory()) return [];
  }
  const archive = join(agents, ARCHIVE);
  const ready = await destination(fs, archive, async () => {
    if (writing && !(await entry(fs, archive))) await fs.mkdir(archive, { recursive: true });
    return (await entry(fs, archive))?.isDirectory();
  });
  if (!ready) return [];

  for (const [path, content] of writing ?? []) {
    await saveSnapshot(fs, archive, path, content);
  }

  const files = await destination(fs, archive, () => fs.readdir(archive));
  if (!files) return [];
  const candidates = files.filter(
    (file) =>
      isRecoverySnapshotFile(file) &&
      !expected.has(join(output, basename(file, ".md"), SKILL_MD_SOURCE))
  );
  if (candidates.length === 0) return [];
  if (!(await accountedForSources(root, fs, renderedBySource))) return [];

  const leftovers: string[] = [];
  for (const file of candidates) {
    const name = basename(file, ".md");
    const path = join(output, name, SKILL_MD_SOURCE);
    const copy = join(archive, file);
    const saved = await destination(fs, copy, async () => {
      if (!(await entry(fs, copy))?.isFile()) return undefined;
      return fs.readFile(copy, "utf-8");
    });
    if (saved === undefined) continue;
    const current = await readSkill(fs, path);
    if (
      !current?.startsWith(`---\n${COMPILE_GENERATED_BANNER}\n`) ||
      saved !== snapshot(name, current)
    ) {
      continue;
    }
    leftovers.push(path);
    if (writing) {
      const unlink = fs.unlink;
      if (!unlink) throw new Error(`Cannot retire ${path}: unlink unavailable`);
      await destination(fs, path, () => unlink.call(fs, path));
    }
  }
  return leftovers;
}

export const CODEX_SKILLS_HARNESS: SkillsTargetHarness = {
  id: "codex-skills",
  displayName: "Codex Skills",
  outputDirSegments: [AGENTS, SKILLS],
  reportsListingBudget: false,
  async reconcile(root, fs, skills, renderedBySource) {
    await reconcileSkills(root, fs, new Set(skills.keys()), renderedBySource, skills);
  },
  listLeftoverFiles(expected, options, root, fs) {
    const rendered = options.renderedBySource ?? new Map<string, string>();
    return reconcileSkills(root, fs, new Set([...expected, ...rendered.values()]), rendered);
  },
};

export const codexSkillsTarget = makeSkillsTarget(CODEX_SKILLS_HARNESS);
