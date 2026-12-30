/* eslint-disable custom/no-real-fs-in-tests -- Real-repo coverage inspects the actual `.claude/skills/` and `.minsky/skills/` trees on disk (AT1), and AT2 exercises the same `lstat`-based directory scanner on temporary fixture directories. */
/**
 * mt#4514 — Anti-regrowth guard: every entry under `.claude/skills/` must be
 * backed by a canonical source under `.minsky/skills/`.
 *
 * AT1: scans `.claude/skills/` on the live checkout via `lstat` (without
 * following symlinks) and asserts zero sourceless skill directories, zero
 * empty orphan directories, zero symlinks, and zero sourceless reference or
 * extra files.
 * AT2: negative controls exercise the real directory scanner on temporary
 * fixture directories covering a sourceless skill directory with `SKILL.md`,
 * an empty sourceless directory, a symlinked skill directory, a sourceless
 * reference file, and a stray `_VENDORED.md` left in `.claude/skills/`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { SKILL_SOURCE_FILENAMES, VENDORED_SKILL_MARKER } from "./skill-listing-budget";
import { SKILL_MD_SOURCE, SKILL_REFERENCES_DIR } from "./targets/claude-skills";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");
// Leading `./` anchors data-read path edges for scripts/find-related-tests.ts (mt#4224).
const COMPILED_SKILLS_DIR = join(REPO_ROOT, "./.claude/skills");
const SOURCE_SKILLS_DIR = join(REPO_ROOT, "./.minsky/skills");

export type CompiledSkillTreeEntry =
  | { path: string; kind: "file" }
  | { path: string; kind: "symlink" }
  | { path: string; kind: "empty-dir" };

export interface SkillSourceCoverageResult {
  checkedSkills: number;
  checkedReferences: number;
  orphans: string[];
}

/**
 * Recursively scan a compiled `.claude/skills/` directory using `lstat` so
 * symlinked skill entries are never followed and both symlinks and empty
 * directories are surfaced to the coverage checker.
 */
export function scanCompiledSkillsTree(
  rootDir: string,
  currentDir: string = rootDir
): CompiledSkillTreeEntry[] {
  if (!existsSync(currentDir)) return [];
  const names = readdirSync(currentDir).sort();
  if (names.length === 0) {
    if (currentDir === rootDir) return [];
    const relDir = `${relative(rootDir, currentDir).replace(/\\/g, "/")}/`;
    return [{ path: relDir, kind: "empty-dir" }];
  }

  const entries: CompiledSkillTreeEntry[] = [];
  for (const name of names) {
    const fullPath = join(currentDir, name);
    const relPath = relative(rootDir, fullPath).replace(/\\/g, "/");
    const stat = lstatSync(fullPath);

    if (stat.isSymbolicLink()) {
      entries.push({ path: relPath, kind: "symlink" });
      continue;
    }

    if (stat.isDirectory()) {
      entries.push(...scanCompiledSkillsTree(rootDir, fullPath));
      continue;
    }

    if (stat.isFile()) {
      entries.push({ path: relPath, kind: "file" });
      continue;
    }

    // Any unexpected non-file entry (FIFO, socket, etc.) is also unbacked.
    entries.push({ path: relPath, kind: "file" });
  }
  return entries;
}

/**
 * Classify scanned `.claude/skills/` entries against a predicate checking
 * whether a relative path exists under `.minsky/skills/`.
 */
export function findSourcelessCompiledSkillEntries(
  compiledEntries: readonly CompiledSkillTreeEntry[],
  hasSourceFile: (minskyRelPath: string) => boolean
): SkillSourceCoverageResult {
  let checkedSkills = 0;
  let checkedReferences = 0;
  const orphans: string[] = [];

  for (const entry of compiledEntries) {
    const normalized = entry.path.replace(/\\/g, "/");

    if (entry.kind === "symlink" || entry.kind === "empty-dir") {
      orphans.push(normalized);
      continue;
    }

    const parts = normalized.split("/");

    if (parts.length === 2 && parts[1] === SKILL_MD_SOURCE) {
      checkedSkills += 1;
      const skillDir = parts[0] as string;
      const hasSkillSource = SKILL_SOURCE_FILENAMES.some((filename) =>
        hasSourceFile(`${skillDir}/${filename}`)
      );
      if (!hasSkillSource) {
        orphans.push(normalized);
      }
      continue;
    }

    if (
      parts.length === 3 &&
      parts[1] === SKILL_REFERENCES_DIR &&
      (parts[2] as string).endsWith(".md")
    ) {
      checkedReferences += 1;
      const skillDir = parts[0] as string;
      const hasSkillSource = SKILL_SOURCE_FILENAMES.some((filename) =>
        hasSourceFile(`${skillDir}/${filename}`)
      );
      if (!hasSkillSource || !hasSourceFile(normalized)) {
        orphans.push(normalized);
      }
      continue;
    }

    // Any other file under `.claude/skills/` (such as a stray `_VENDORED.md`
    // or non-reference markdown) is not emitted by `claude-skills` compile.
    orphans.push(normalized);
  }

  return {
    checkedSkills,
    checkedReferences,
    orphans: orphans.sort(),
  };
}

/** Scan a real compiled skills directory against its `.minsky/skills/` source directory. */
export function checkCompiledSkillCoverage(
  compiledSkillsDir: string,
  sourceSkillsDir: string
): SkillSourceCoverageResult {
  const entries = scanCompiledSkillsTree(compiledSkillsDir);
  const hasSourceFile = (relPath: string) => {
    const target = join(sourceSkillsDir, relPath);
    if (!existsSync(target)) return false;
    return lstatSync(target).isFile();
  };
  return findSourcelessCompiledSkillEntries(entries, hasSourceFile);
}

describe("mt#4514 AT2: directory scanner negative controls on real temp fixtures", () => {
  const tempRoots: string[] = [];
  const BACKED_SKILL = "backed-skill/SKILL.md";
  const ORPHAN_SKILL = "orphan-skill/SKILL.md";
  const STRAY_REF = "backed-skill/references/stray-guide.md";
  const STRAY_MARKER = `backed-skill/${VENDORED_SKILL_MARKER}`;

  function createFixtureWorkspace(): { root: string; compiledDir: string; sourceDir: string } {
    const root = mkdtempSync(join(tmpdir(), "mt4514-skill-coverage-"));
    tempRoots.push(root);
    const compiledDir = join(root, ".claude", "skills");
    const sourceDir = join(root, ".minsky", "skills");
    mkdirSync(compiledDir, { recursive: true });
    mkdirSync(sourceDir, { recursive: true });
    return { root, compiledDir, sourceDir };
  }

  function writeFixture(baseDir: string, relPath: string, content: string): void {
    const fullPath = join(baseDir, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf-8");
  }

  afterEach(() => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reports a sourceless skill directory with SKILL.md and clears once removed or backed", () => {
    const { compiledDir, sourceDir } = createFixtureWorkspace();
    writeFixture(sourceDir, BACKED_SKILL, "# backed\n");
    writeFixture(compiledDir, BACKED_SKILL, "# backed\n");
    writeFixture(compiledDir, ORPHAN_SKILL, "# orphan\n");

    const withOrphan = checkCompiledSkillCoverage(compiledDir, sourceDir);
    expect(withOrphan.checkedSkills).toBe(2);
    expect(withOrphan.orphans).toEqual([ORPHAN_SKILL]);

    rmSync(join(compiledDir, "orphan-skill"), { recursive: true, force: true });
    const cleared = checkCompiledSkillCoverage(compiledDir, sourceDir);
    expect(cleared.checkedSkills).toBe(1);
    expect(cleared.orphans).toEqual([]);
  });

  test("reports an empty sourceless directory under .claude/skills/", () => {
    const { compiledDir, sourceDir } = createFixtureWorkspace();
    writeFixture(sourceDir, BACKED_SKILL, "# backed\n");
    writeFixture(compiledDir, BACKED_SKILL, "# backed\n");
    mkdirSync(join(compiledDir, "empty-orphan"), { recursive: true });

    const result = checkCompiledSkillCoverage(compiledDir, sourceDir);
    expect(result.orphans).toEqual(["empty-orphan/"]);

    rmSync(join(compiledDir, "empty-orphan"), { recursive: true, force: true });
    expect(checkCompiledSkillCoverage(compiledDir, sourceDir).orphans).toEqual([]);
  });

  test("reports a symlinked skill directory without following the symlink", () => {
    const { root, compiledDir, sourceDir } = createFixtureWorkspace();
    writeFixture(sourceDir, BACKED_SKILL, "# backed\n");
    writeFixture(compiledDir, BACKED_SKILL, "# backed\n");

    // Even if the symlink points to a real directory containing a SKILL.md,
    // `claude-skills` never emits symlinks so the link entry itself is an orphan.
    const externalDir = join(root, "external-skill");
    writeFixture(externalDir, SKILL_MD_SOURCE, "# external\n");
    symlinkSync(externalDir, join(compiledDir, "linked-skill"));

    const result = checkCompiledSkillCoverage(compiledDir, sourceDir);
    expect(result.orphans).toEqual(["linked-skill"]);
    expect(result.checkedSkills).toBe(1);
  });

  test("reports a sourceless reference file and clears once backed in .minsky/skills/", () => {
    const { compiledDir, sourceDir } = createFixtureWorkspace();
    writeFixture(sourceDir, BACKED_SKILL, "# backed\n");
    writeFixture(compiledDir, BACKED_SKILL, "# backed\n");
    writeFixture(compiledDir, STRAY_REF, "# stray ref\n");

    const withOrphanRef = checkCompiledSkillCoverage(compiledDir, sourceDir);
    expect(withOrphanRef.checkedReferences).toBe(1);
    expect(withOrphanRef.orphans).toEqual([STRAY_REF]);

    writeFixture(sourceDir, STRAY_REF, "# backed ref\n");
    const cleared = checkCompiledSkillCoverage(compiledDir, sourceDir);
    expect(cleared.orphans).toEqual([]);
  });

  test("reports a stray _VENDORED.md left in .claude/skills/", () => {
    const { compiledDir, sourceDir } = createFixtureWorkspace();
    writeFixture(sourceDir, BACKED_SKILL, "# backed\n");
    writeFixture(sourceDir, STRAY_MARKER, "# vendored\n");
    writeFixture(compiledDir, BACKED_SKILL, "# backed\n");
    writeFixture(compiledDir, STRAY_MARKER, "# stray vendored\n");

    const result = checkCompiledSkillCoverage(compiledDir, sourceDir);
    expect(result.orphans).toEqual([STRAY_MARKER]);
  });
});

describe("mt#4514 AT1: live repository .claude/skills/ source coverage", () => {
  test("every entry under .claude/skills/ is backed by .minsky/skills/ (0 orphans)", () => {
    const result = checkCompiledSkillCoverage(COMPILED_SKILLS_DIR, SOURCE_SKILLS_DIR);

    // Guard against vacuous pass if the compiled tree were empty or missing.
    expect(result.checkedSkills).toBeGreaterThanOrEqual(62);
    expect(result.checkedReferences).toBeGreaterThanOrEqual(3);
    expect(result.orphans).toEqual([]);
  });
});
