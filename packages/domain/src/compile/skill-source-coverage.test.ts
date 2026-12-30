/* eslint-disable custom/no-real-fs-in-tests -- Real-repo coverage checks the actual `.claude/skills/` and `.minsky/skills/` trees on disk (AT1); negative controls (AT2) test the pure coverage function on in-memory inputs. */
/**
 * mt#4514 — Anti-regrowth guard: every file under `.claude/skills/` must be
 * backed by a canonical source under `.minsky/skills/`.
 *
 * AT1: enumerates `.claude/skills/**` on the live checkout and asserts zero
 * sourceless skill directories AND zero sourceless reference/extra files.
 * AT2: negative controls prove the same checker fails on a fixture sourceless
 * skill directory, a fixture sourceless reference file, and a stray provenance
 * file left in `.claude/skills/`.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { SKILL_SOURCE_FILENAMES, VENDORED_SKILL_MARKER } from "./skill-listing-budget";
import { SKILL_MD_SOURCE, SKILL_REFERENCES_DIR } from "./targets/claude-skills";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");
// Leading `./` anchors data-read path edges for scripts/find-related-tests.ts (mt#4224).
const COMPILED_SKILLS_DIR = join(REPO_ROOT, "./.claude/skills");
const SOURCE_SKILLS_DIR = join(REPO_ROOT, "./.minsky/skills");

export interface SkillSourceCoverageResult {
  checkedSkills: number;
  checkedReferences: number;
  orphans: string[];
}

/**
 * Given all relative file paths under `.claude/skills/` (POSIX-separated) and a
 * predicate checking whether a relative path exists under `.minsky/skills/`,
 * return every compiled file that lacks a canonical `.minsky/skills/` source.
 */
export function findSourcelessCompiledSkillFiles(
  compiledRelPaths: readonly string[],
  hasSourceFile: (minskyRelPath: string) => boolean
): SkillSourceCoverageResult {
  let checkedSkills = 0;
  let checkedReferences = 0;
  const orphans: string[] = [];

  for (const relPath of compiledRelPaths) {
    const normalized = relPath.replace(/\\/g, "/");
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

function listFilesRecursive(rootDir: string, currentDir: string = rootDir): string[] {
  if (!existsSync(currentDir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(rootDir, fullPath));
    } else if (entry.isFile()) {
      results.push(relative(rootDir, fullPath).replace(/\\/g, "/"));
    }
  }
  return results.sort();
}

describe("mt#4514 AT2: sourceless skill coverage negative controls", () => {
  const BACKED_SKILL = "backed-skill/SKILL.md";
  const ORPHAN_SKILL = "orphan-skill/SKILL.md";
  const STRAY_REF = "backed-skill/references/stray-guide.md";

  const makeHasSource = (paths: string[]) => {
    const set = new Set(paths);
    return (relPath: string) => set.has(relPath);
  };

  test("reports a fixture sourceless skill directory and clears once removed or backed", () => {
    const hasSource = makeHasSource([BACKED_SKILL]);
    const withOrphanSkill = findSourcelessCompiledSkillFiles(
      [BACKED_SKILL, ORPHAN_SKILL],
      hasSource
    );
    expect(withOrphanSkill.checkedSkills).toBe(2);
    expect(withOrphanSkill.orphans).toEqual([ORPHAN_SKILL]);

    const withoutOrphan = findSourcelessCompiledSkillFiles([BACKED_SKILL], hasSource);
    expect(withoutOrphan.orphans).toEqual([]);
  });

  test("reports a fixture sourceless reference file and clears once backed in .minsky/skills/", () => {
    const withoutRefSource = makeHasSource([BACKED_SKILL]);
    const withOrphanRef = findSourcelessCompiledSkillFiles(
      [BACKED_SKILL, STRAY_REF],
      withoutRefSource
    );
    expect(withOrphanRef.checkedReferences).toBe(1);
    expect(withOrphanRef.orphans).toEqual([STRAY_REF]);

    const withRefSource = makeHasSource([BACKED_SKILL, STRAY_REF]);
    const cleared = findSourcelessCompiledSkillFiles([BACKED_SKILL, STRAY_REF], withRefSource);
    expect(cleared.orphans).toEqual([]);
  });

  test("reports a stray _VENDORED.md left in .claude/skills/", () => {
    const hasSource = makeHasSource([
      "vendored-skill/SKILL.md",
      `vendored-skill/${VENDORED_SKILL_MARKER}`,
    ]);
    const withStrayMarker = findSourcelessCompiledSkillFiles(
      ["vendored-skill/SKILL.md", `vendored-skill/${VENDORED_SKILL_MARKER}`],
      hasSource
    );
    expect(withStrayMarker.orphans).toEqual([`vendored-skill/${VENDORED_SKILL_MARKER}`]);
  });
});

describe("mt#4514 AT1: live repository .claude/skills/ source coverage", () => {
  test("every skill and reference under .claude/skills/ is backed by .minsky/skills/ (0 orphans)", () => {
    const compiledFiles = listFilesRecursive(COMPILED_SKILLS_DIR);
    const hasRepoSource = (relPath: string) => existsSync(join(SOURCE_SKILLS_DIR, relPath));

    const result = findSourcelessCompiledSkillFiles(compiledFiles, hasRepoSource);

    // Guard against vacuous pass if the compiled tree were empty or missing.
    expect(result.checkedSkills).toBeGreaterThanOrEqual(62);
    expect(result.checkedReferences).toBeGreaterThanOrEqual(3);
    expect(result.orphans).toEqual([]);

    // Live-predicate negative control: prove `hasRepoSource` itself rejects synthetic orphans.
    const probe = findSourcelessCompiledSkillFiles(
      [
        ...compiledFiles,
        "__mt4514-nonexistent-skill__/SKILL.md",
        "implement-task/references/__mt4514-nonexistent-ref__.md",
      ],
      hasRepoSource
    );
    expect(probe.orphans).toEqual([
      "__mt4514-nonexistent-skill__/SKILL.md",
      "implement-task/references/__mt4514-nonexistent-ref__.md",
    ]);
  });
});
