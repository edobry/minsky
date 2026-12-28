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

function findCaseInsensitiveArchiveAlias(
  archiveFiles: ReadonlySet<string>,
  filename: string
): string | undefined {
  if (archiveFiles.has(filename)) return undefined;
  const target = filename.toLowerCase();
  const matches = [...archiveFiles].filter(
    (file) => isRecoverySnapshotFile(file) && file.toLowerCase() === target
  );
  return matches.length === 1 ? matches[0] : undefined;
}

async function saveSnapshot(
  fs: MinskyCompileFsDeps,
  archive: string,
  archiveFiles: Set<string>,
  path: string,
  content: string
): Promise<void> {
  // The service may have declined this write as foreign or inaccessible.
  if ((await readSkill(fs, path)) !== content) return;
  const name = basename(dirname(path));
  const filename = `${name}.md`;
  const copy = join(archive, filename);
  await destination(fs, copy, async () => {
    const previous = await entry(fs, copy);
    const next = snapshot(name, content);
    if (previous) {
      if (!previous.isFile()) return;
      const saved = await fs.readFile(copy, "utf-8");
      const body = saved.slice(saved.indexOf("\n") + 1);
      if (saved === next) return;
      if (saved === snapshot(name, body)) {
        await fs.writeFile(copy, next, "utf-8");
        archiveFiles.add(filename);
        return;
      }
      // On case-insensitive filesystems, a case-only source folder rename
      // (`LocalFolder` -> `localfolder`) makes `copy` resolve to the old-cased
      // archive file (`LocalFolder.md`) whose checksum is bound to the old
      // spelling. Validate against that actual archive entry before refreshing
      // or migrating the recovery copy so later edits and removals stay tracked.
      const aliasFile = findCaseInsensitiveArchiveAlias(archiveFiles, filename);
      if (!aliasFile) return;
      const aliasPath = join(archive, aliasFile);
      const aliasStat = await entry(fs, aliasPath);
      if (!aliasStat?.isFile()) return;
      const prevKey = fileIdentityKey(previous);
      const aliasKey = fileIdentityKey(aliasStat);
      if (prevKey !== undefined && aliasKey !== undefined && prevKey !== aliasKey) return;
      const aliasName = basename(aliasFile, ".md");
      if (saved !== snapshot(aliasName, body)) return;
      if (fs.unlink) {
        await fs.unlink(aliasPath);
        await fs.writeFile(copy, next, "utf-8");
        archiveFiles.delete(aliasFile);
        archiveFiles.add(filename);
      } else {
        const aliasNext = snapshot(aliasName, content);
        if (saved !== aliasNext) {
          await fs.writeFile(aliasPath, aliasNext, "utf-8");
        }
      }
      return;
    }
    await fs.writeFile(copy, next, "utf-8");
    archiveFiles.add(filename);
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

function fileIdentityKey(
  stat: { dev?: number | bigint; ino?: number | bigint } | undefined
): string | undefined {
  if (stat === undefined || stat.dev === undefined || stat.ino === undefined) return undefined;
  if (Number(stat.dev) === 0 && Number(stat.ino) === 0) return undefined;
  return `${String(stat.dev)}:${String(stat.ino)}`;
}

type SkillEntryProbe =
  | { kind: "stat"; stat: NonNullable<Awaited<ReturnType<typeof entry>>> }
  | { kind: "missing" };

async function probeSkillFile(
  fs: MinskyCompileFsDeps,
  path: string
): Promise<SkillEntryProbe | undefined> {
  return destination(fs, path, async () => {
    if (!(await entry(fs, dirname(path)))?.isDirectory()) return { kind: "missing" as const };
    const stat = await entry(fs, path);
    return stat?.isFile() ? { kind: "stat" as const, stat } : { kind: "missing" as const };
  });
}

async function activeSkillState(
  fs: MinskyCompileFsDeps,
  output: string,
  expected: ReadonlySet<string>
): Promise<{ identities: Set<string>; byLowerName: Map<string, string[]> }> {
  const identities = new Set<string>();
  const byLowerName = new Map<string, string[]>();
  for (const expectedPath of expected) {
    if (basename(expectedPath) !== SKILL_MD_SOURCE || dirname(dirname(expectedPath)) !== output) {
      continue;
    }
    const lower = basename(dirname(expectedPath)).toLowerCase();
    const list = byLowerName.get(lower);
    if (list) list.push(expectedPath);
    else byLowerName.set(lower, [expectedPath]);

    const probe = await probeSkillFile(fs, expectedPath);
    if (probe?.kind !== "stat") continue;
    const key = fileIdentityKey(probe.stat);
    if (key !== undefined) identities.add(key);
  }
  return { identities, byLowerName };
}

async function isDistinctFromCaseAliases(
  fs: MinskyCompileFsDeps,
  candidateKey: string | undefined,
  caseAliases: readonly string[]
): Promise<boolean> {
  // Without inode identity, a predicate-only fs adapter cannot prove that two
  // paths differing only in letter case are separate files. Fail closed.
  if (candidateKey === undefined) return false;
  for (const activePath of caseAliases) {
    const activeProbe = await probeSkillFile(fs, activePath);
    if (!activeProbe) return false;
    if (activeProbe.kind === "missing") continue;
    const activeKey = fileIdentityKey(activeProbe.stat);
    if (activeKey === undefined || activeKey === candidateKey) return false;
  }
  return true;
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

  if (writing && writing.size > 0) {
    const beforeFiles = await destination(fs, archive, () => fs.readdir(archive));
    if (!beforeFiles) return [];
    const archiveFiles = new Set(beforeFiles);
    for (const [path, content] of writing) {
      await saveSnapshot(fs, archive, archiveFiles, path, content);
    }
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

  // On case-insensitive filesystems (e.g. macOS APFS), a case-only source
  // folder rename (`LocalFolder` -> `localfolder`) can leave an old-cased
  // snapshot in `archive` while the new expected path resolves to the same
  // underlying `SKILL.md`. Compare `(dev, ino)` against active outputs and
  // fail closed for case-colliding candidates when inode identity is absent,
  // while still retiring distinct files on case-sensitive filesystems (mt#1908).
  const active = await activeSkillState(fs, output, expected);

  const leftovers: string[] = [];
  for (const file of candidates) {
    const name = basename(file, ".md");
    const path = join(output, name, SKILL_MD_SOURCE);
    const candidateProbe = await probeSkillFile(fs, path);
    if (candidateProbe?.kind !== "stat") continue;
    const candidateKey = fileIdentityKey(candidateProbe.stat);
    if (candidateKey !== undefined && active.identities.has(candidateKey)) {
      continue;
    }
    const caseAliases = active.byLowerName.get(name.toLowerCase());
    if (
      caseAliases &&
      caseAliases.length > 0 &&
      !(await isDistinctFromCaseAliases(fs, candidateKey, caseAliases))
    ) {
      continue;
    }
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
