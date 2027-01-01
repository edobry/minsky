import { describe, expect, it } from "bun:test";

import { createMockFs } from "../../interfaces/mock-fs";
import { COMPILE_GENERATED_BANNER } from "../../rules/compile/banner-constants";
import { parseFrontMatter } from "../../text/front-matter";
import { runMinskyCompile } from "../compile";
import { createMinskyCompileService } from "../compile-service";
import type { MinskyCompileFsDeps } from "../types";
import { makeClaudeSkillsTarget, makeSkillsTarget } from "./claude-skills";
import { CODEX_SKILLS_HARNESS } from "./codex-skills";
import { SKILLS_HARNESSES, compiledSkillDirs } from "./skills-harnesses";

const WORKSPACE = "/ws";
const SOURCE = "---\nname: plan-work\ndescription: Plans work.\n---\n\nBody text.\n";
const LOCAL_FOLDER_HEADER = "name: local-folder";
const UPDATED_RENAME_BODY = "Updated body after rename.";

function workspace(): ReturnType<typeof createMockFs> {
  return createMockFs({
    [`${WORKSPACE}/.minsky/skills/plan-work/SKILL.md`]: SOURCE,
    [`${WORKSPACE}/.minsky/skills/plan-work/references/gates.md`]: "Gates.\n",
  });
}

const neverImport = async (): Promise<never> => {
  throw new Error("no skill.ts in this workspace");
};
const silent = (): void => {};

describe("codex-skills target", () => {
  it("writes skills where Codex reads them, and nowhere else", async () => {
    const fs = workspace();
    const target = makeSkillsTarget(CODEX_SKILLS_HARNESS, neverImport, silent, silent);

    const result = await target.compile({}, WORKSPACE, fs as unknown as MinskyCompileFsDeps);

    expect(result.target).toBe("codex-skills");
    expect(result.filesWritten).toEqual([
      `${WORKSPACE}/.agents/skills/plan-work/SKILL.md`,
      `${WORKSPACE}/.agents/skills/plan-work/references/gates.md`,
    ]);
    expect([...fs.files.keys()].filter((p) => p.includes("/.claude/"))).toEqual([]);
  });

  it("produces the same file content as the Claude target", async () => {
    const codexFs = workspace();
    const claudeFs = workspace();
    await makeSkillsTarget(CODEX_SKILLS_HARNESS, neverImport, silent, silent).compile(
      {},
      WORKSPACE,
      codexFs as unknown as MinskyCompileFsDeps
    );
    await makeClaudeSkillsTarget(neverImport, silent, silent).compile(
      {},
      WORKSPACE,
      claudeFs as unknown as MinskyCompileFsDeps
    );

    const codex = codexFs.files.get(`${WORKSPACE}/.agents/skills/plan-work/SKILL.md`);
    expect(codex).toBe(claudeFs.files.get(`${WORKSPACE}/.claude/skills/plan-work/SKILL.md`) ?? "");
    expect(codex).toContain(COMPILE_GENERATED_BANNER);
    expect(codexFs.files.get(`${WORKSPACE}/.agents/skills/plan-work/references/gates.md`)).toBe(
      claudeFs.files.get(`${WORKSPACE}/.claude/skills/plan-work/references/gates.md`) ?? ""
    );
  });

  it("leaves foreign skills and references intact in write and check modes", async () => {
    const fs = workspace();
    const dir = `${WORKSPACE}/.agents/skills`;
    const collisions = [`${dir}/plan-work/SKILL.md`, `${dir}/plan-work/references/gates.md`];
    const files = [...collisions, `${dir}/other/SKILL.md`, `${dir}/plan-work/references/local.md`];
    for (const path of files) fs.files.set(path, `Installed at ${path}`);

    const service = createMinskyCompileService();
    for (const check of [false, true]) {
      const result = await service.compile(
        CODEX_SKILLS_HARNESS.id,
        { workspacePath: WORKSPACE, check },
        fs as unknown as MinskyCompileFsDeps
      );

      expect(result.filesWritten).toEqual([]);
      expect(result.skippedForeignOutputs?.map((file) => file.path)).toEqual(collisions);
      if (check) expect(result.stale).toBe(false);
      else expect(result.stale).toBeUndefined();
      for (const path of files) expect(fs.files.get(path)).toBe(`Installed at ${path}`);
    }
  });

  it("does not report Claude Code's listing budget", async () => {
    const reports: string[] = [];
    const target = makeSkillsTarget(CODEX_SKILLS_HARNESS, neverImport, silent, (m) =>
      reports.push(m)
    );
    await target.compile({}, WORKSPACE, workspace() as unknown as MinskyCompileFsDeps);
    expect(reports).toEqual([]);
  });

  it("is registered, so it can be asked for by name", () => {
    expect(createMinskyCompileService().getAvailableTargets()).toContain("codex-skills");
  });

  it("preserves full extra and explicit core frontmatter and folder/references colocation (mt#1908)", async () => {
    const fullVendoredMd = `---
name: vercel-composition-patterns
description: React composition patterns that scale.
disable-model-invocation: false
tags: []
allowed-tools: []
license: MIT
version: "3.0.7"
argument-hint: "[craft|shape]"
preamble-tier: 3
interactive: true
triggers:
  - design plan review
  - review ux plan
metadata:
  author: vercel
  version: "1.0.0"
  keywords:
    - Tailwind v4
    - shadcn/ui
---

# Composition Patterns
`;
    const fs = createMockFs({
      [`${WORKSPACE}/.minsky/skills/composition-patterns/SKILL.md`]: fullVendoredMd,
      [`${WORKSPACE}/.minsky/skills/composition-patterns/references/rules.md`]: "# Rules\n",
    });
    const target = makeSkillsTarget(CODEX_SKILLS_HARNESS, neverImport, silent, silent);

    const result = await target.compile({}, WORKSPACE, fs as unknown as MinskyCompileFsDeps);
    const outSkill = `${WORKSPACE}/.agents/skills/composition-patterns/SKILL.md`;
    const outRef = `${WORKSPACE}/.agents/skills/composition-patterns/references/rules.md`;
    const renamedSkill = `${WORKSPACE}/.agents/skills/vercel-composition-patterns/SKILL.md`;

    expect(result.filesWritten).toEqual([outSkill, outRef]);
    expect(
      await target.listOutputFiles({}, WORKSPACE, fs as unknown as MinskyCompileFsDeps)
    ).toEqual([outSkill, outRef]);
    expect(fs.files.has(renamedSkill)).toBe(false);

    const parsed = parseFrontMatter(fs.files.get(outSkill) ?? "", outSkill);
    expect(parsed.data["name"]).toBe("vercel-composition-patterns");
    expect(parsed.data["description"]).toBe("React composition patterns that scale.");
    expect(parsed.data["user-invocable"]).toBe(true);
    expect(parsed.data["disable-model-invocation"]).toBe(false);
    expect(parsed.data["tags"]).toEqual([]);
    expect(parsed.data["allowed-tools"]).toEqual([]);
    expect(parsed.data["license"]).toBe("MIT");
    expect(parsed.data["version"]).toBe("3.0.7");
    expect(parsed.data["argument-hint"]).toBe("[craft|shape]");
    expect(parsed.data["preamble-tier"]).toBe(3);
    expect(parsed.data["interactive"]).toBe(true);
    expect(parsed.data["triggers"]).toEqual(["design plan review", "review ux plan"]);
    expect(parsed.data["metadata"]).toEqual({
      author: "vercel",
      version: "1.0.0",
      keywords: ["Tailwind v4", "shadcn/ui"],
    });
    expect(fs.files.get(outRef)).toContain("# Rules\n");
  });
});

describe("retired Codex skills in a populated checkout", () => {
  const sources = `${WORKSPACE}/.minsky/skills`;
  const outputs = `${WORKSPACE}/.agents/skills`;
  const original = `${outputs}/plan-work/SKILL.md`;
  const originalSource = `${sources}/plan-work/SKILL.md`;
  const recovery = `${WORKSPACE}/.agents/.minsky-skills/plan-work.md`;
  const edited = `${outputs}/edited/SKILL.md`;
  const neighbor = `${outputs}/plan-work/references/private.md`;
  const installed = `${outputs}/third-party/SKILL.md`;

  async function populated() {
    const fakeFs = workspace();
    await fakeFs.writeFile(
      `${WORKSPACE}/.minsky/config.yaml`,
      "compile:\n  targets: [codex-skills]\n"
    );
    await fakeFs.writeFile(`${sources}/edited/SKILL.md`, SOURCE.replace("plan-work", "edited"));
    const compile = (check = false) =>
      runMinskyCompile({
        workspacePath: WORKSPACE,
        fsDeps: { ...fakeFs, lstat: fakeFs.stat } as unknown as MinskyCompileFsDeps,
        check,
      });
    await compile();
    const before = await fakeFs.readFile(original, "utf-8");
    const changed = `${await fakeFs.readFile(edited, "utf-8")}Personal edits.`;
    await fakeFs.writeFile(edited, changed);
    await fakeFs.writeFile(neighbor, "Private.");
    await fakeFs.writeFile(installed, "Installed.");
    return { fakeFs, compile, before, changed };
  }

  const denied = () => Object.assign(new Error("inaccessible"), { code: "EACCES" });

  it("reports an inaccessible directory while compiling and checking other skills", async () => {
    const { fakeFs, compile, before } = await populated();
    const fakeStat = fakeFs.stat;
    fakeFs.stat = async (path) => {
      if (path === `${outputs}/plan-work`) throw denied();
      return fakeStat(path);
    };

    for (const check of [false, true]) {
      const result = await compile(check);

      expect(result.skippedForeignOutputs?.map((file) => file.path)).toEqual([
        original,
        `${outputs}/plan-work/references/gates.md`,
      ]);
      expect(result.filesWritten).toEqual([edited]);
      expect(fakeFs.files.get(original)).toBe(before);
    }
    expect((await compile(true)).stale).toBe(false);
  });

  it("reports a recovery copy it cannot read without retiring the skill", async () => {
    const { fakeFs, compile, before } = await populated();
    const fakeRead = fakeFs.readFile;
    fakeFs.readFile = async (path, encoding) => {
      if (path === recovery) throw denied();
      return fakeRead(path, encoding);
    };

    expect((await compile()).skippedForeignOutputs?.map((file) => file.path)).toEqual([recovery]);
    await fakeFs.unlink(originalSource);
    for (const check of [true, false]) {
      const result = await compile(check);
      expect(result.skippedForeignOutputs?.map((file) => file.path)).toEqual([recovery]);
      expect(fakeFs.files.get(original)).toBe(before);
    }
  });

  it("reports a refused retirement and preserves the original", async () => {
    const { fakeFs, compile, before } = await populated();
    await fakeFs.unlink(originalSource);
    fakeFs.unlink = async () => {
      throw denied();
    };

    const result = await compile();

    expect(result.skippedForeignOutputs?.map((file) => file.path)).toEqual([original]);
    expect(fakeFs.files.get(original)).toBe(before);
  });

  it("flags retired skills without writing, then retires only unchanged generated files", async () => {
    const { fakeFs, compile, before, changed } = await populated();
    await fakeFs.unlink(originalSource);
    await fakeFs.unlink(`${sources}/edited/SKILL.md`);

    expect(await compile(true)).toMatchObject({ stale: true, staleFile: original });
    expect(fakeFs.files.get(original)).toBe(before);
    await compile();

    expect(fakeFs.files.has(original)).toBe(false);
    expect(fakeFs.files.get(recovery)?.split("\n").slice(1).join("\n")).toBe(before);
    expect(fakeFs.files.get(edited)).toBe(changed);
    expect(fakeFs.files.get(neighbor)).toBe("Private.");
    expect(fakeFs.files.get(installed)).toBe("Installed.");
    expect((await compile(true)).stale).toBe(false);
  });

  it("refreshes the recovery copy when the source changes", async () => {
    const { fakeFs, compile } = await populated();
    await fakeFs.writeFile(originalSource, SOURCE.replace("Body text.", "Updated."));
    await compile();
    const updated = await fakeFs.readFile(original, "utf-8");
    await fakeFs.unlink(originalSource);

    await compile();

    expect(updated).toContain("Updated.");
    expect(fakeFs.files.has(original)).toBe(false);
    expect(fakeFs.files.get(recovery)?.endsWith(updated)).toBe(true);
  });

  // Updating test expectation per mt#1908 (previously mt#6249 expected `${outputs}/new-name/SKILL.md`):
  // skills whose source folder and frontmatter `name` differ now keep their source folder name in
  // the output (`${outputs}/alias/SKILL.md`) instead of silently renaming to `new-name`.
  it("keeps the source folder name of an alias and retires an unrelated skill", async () => {
    const { fakeFs, compile, before } = await populated();
    const keptFolder = `${outputs}/alias/SKILL.md`;
    const renamed = `${outputs}/new-name/SKILL.md`;
    await fakeFs.writeFile(`${sources}/alias/SKILL.md`, SOURCE.replace("plan-work", "new-name"));
    await compile();
    await fakeFs.unlink(originalSource);

    expect(await compile(true)).toMatchObject({ stale: true, staleFile: original });
    expect(fakeFs.files.get(original)).toBe(before);
    await compile();

    expect(fakeFs.files.has(original)).toBe(false);
    expect(fakeFs.files.has(renamed)).toBe(false);
    expect(fakeFs.files.get(keptFolder)).toContain("name: new-name");
    expect((await compile(true)).stale).toBe(false);
  });

  it("retires a removed skill whose source folder uses underscores or mixed case (mt#1908)", async () => {
    const { fakeFs, compile } = await populated();
    const underscoreSource = `${sources}/local_folder/SKILL.md`;
    const underscoreOut = `${outputs}/local_folder/SKILL.md`;
    await fakeFs.writeFile(underscoreSource, SOURCE.replace("plan-work", "local-folder"));
    await compile();
    const compiled = fakeFs.files.get(underscoreOut);
    if (compiled === undefined) throw new Error(`expected ${underscoreOut} to be written`);
    expect(compiled).toContain("name: local-folder");

    await fakeFs.unlink(underscoreSource);
    expect(await compile(true)).toMatchObject({ stale: true, staleFile: underscoreOut });
    expect(fakeFs.files.get(underscoreOut)).toBe(compiled);

    await compile();
    expect(fakeFs.files.has(underscoreOut)).toBe(false);
    expect((await compile(true)).stale).toBe(false);
  });

  function createCaseInsensitiveFs(
    fakeFs: ReturnType<typeof createMockFs>,
    options: { includeInodes: boolean; refuseArchiveUnlink?: boolean }
  ) {
    // Simulate a case-insensitive, case-preserving filesystem (matching macOS APFS)
    // across both directories and files.
    const canonicalByLower = new Map<string, string>();
    const inodeByLower = new Map<string, number>();
    let nextIno = 100;

    const assignInode = (low: string) => {
      if (!inodeByLower.has(low)) inodeByLower.set(low, nextIno++);
      return inodeByLower.get(low) ?? 0;
    };

    const registerCanonical = (p: string): string => {
      const parts = p.split("/").filter(Boolean);
      let current = "";
      for (const part of parts) {
        const candidate = `${current}/${part}`;
        const low = candidate.toLowerCase();
        const existing = canonicalByLower.get(low);
        if (existing) {
          current = existing;
        } else {
          canonicalByLower.set(low, candidate);
          assignInode(low);
          current = candidate;
        }
      }
      return current || "/";
    };

    for (const d of fakeFs.directories) registerCanonical(d);
    for (const p of fakeFs.files.keys()) registerCanonical(p);

    const resolveExisting = (p: string) => canonicalByLower.get(p.toLowerCase()) ?? p;

    const unlinkCi = async (p: string) => {
      if (options.refuseArchiveUnlink && p.includes("/.minsky-skills/")) {
        throw Object.assign(new Error(`EACCES: permission denied, unlink '${p}'`), {
          code: "EACCES",
        });
      }
      const target = resolveExisting(p);
      await fakeFs.unlink(target);
      canonicalByLower.delete(p.toLowerCase());
      inodeByLower.delete(p.toLowerCase());
    };

    const removeEmptyDir = (dir: string) => {
      const target = resolveExisting(dir);
      fakeFs.directories.delete(target);
      canonicalByLower.delete(dir.toLowerCase());
      inodeByLower.delete(dir.toLowerCase());
    };

    const fs: MinskyCompileFsDeps = {
      readFile: (p, enc) => fakeFs.readFile(resolveExisting(p), enc),
      writeFile: async (p, data) => {
        const target = registerCanonical(p);
        await fakeFs.writeFile(target, data);
      },
      mkdir: async (p, opts) => {
        const target = registerCanonical(p);
        await fakeFs.mkdir(target, opts);
      },
      readdir: (p) => fakeFs.readdir(resolveExisting(p)),
      access: (p) => fakeFs.access(resolveExisting(p)),
      chmod: async () => {},
      unlink: unlinkCi,
      lstat: async (p) => {
        const target = resolveExisting(p);
        const s = await fakeFs.stat(target);
        if (!options.includeInodes) {
          return {
            isFile: () => s.isFile(),
            isDirectory: () => s.isDirectory(),
          };
        }
        return {
          isFile: () => s.isFile(),
          isDirectory: () => s.isDirectory(),
          dev: 1,
          ino: inodeByLower.get(p.toLowerCase()) ?? 0,
        };
      },
    };

    return { fs, unlinkCi, removeEmptyDir };
  }

  it("preserves, refreshes, and later retires a skill across a case-only folder rename on a case-insensitive fs (mt#1908)", async () => {
    const { fakeFs } = await populated();
    const {
      fs: ciFs,
      unlinkCi,
      removeEmptyDir,
    } = createCaseInsensitiveFs(fakeFs, {
      includeInodes: true,
    });
    const compileCi = (check = false) =>
      runMinskyCompile({ workspacePath: WORKSPACE, fsDeps: ciFs, check });

    const upperDir = `${sources}/LocalFolder`;
    const lowerDir = `${sources}/localfolder`;
    const upperSource = `${upperDir}/SKILL.md`;
    const lowerSource = `${lowerDir}/SKILL.md`;
    const skillBody = SOURCE.replace("plan-work", "local-folder");
    const editedBody = skillBody.replace("Body text.", UPDATED_RENAME_BODY);

    await ciFs.writeFile(upperSource, skillBody, "utf-8");
    await compileCi();

    // Case-only rename of the source folder without changing SKILL.md content.
    await unlinkCi(upperSource);
    removeEmptyDir(upperDir);
    await ciFs.writeFile(lowerSource, skillBody, "utf-8");

    expect((await compileCi(true)).stale).toBe(false);
    await compileCi();
    expect(await ciFs.readFile(`${outputs}/localfolder/SKILL.md`, "utf-8")).toContain(
      LOCAL_FOLDER_HEADER
    );

    // Edit the renamed skill, recompile so the recovery snapshot refreshes, then remove the source.
    await ciFs.writeFile(lowerSource, editedBody, "utf-8");
    expect((await compileCi(true)).stale).toBe(true);
    await compileCi();
    expect(await ciFs.readFile(`${outputs}/localfolder/SKILL.md`, "utf-8")).toContain(
      UPDATED_RENAME_BODY
    );
    expect((await compileCi(true)).stale).toBe(false);

    await unlinkCi(lowerSource);
    removeEmptyDir(lowerDir);

    // Because the recovery snapshot refreshed across the rename, --check flags the leftover
    // and compile retires the edited output cleanly.
    expect((await compileCi(true)).stale).toBe(true);
    await compileCi();
    await expect(ciFs.readFile(`${outputs}/localfolder/SKILL.md`, "utf-8")).rejects.toThrow();
    expect((await compileCi(true)).stale).toBe(false);
  });

  it("preserves, refreshes, and retires a case alias even when inode identity is absent and archive unlink is denied (mt#1908)", async () => {
    const { fakeFs } = await populated();
    // Predicate-only lstat (no dev/ino) AND archive unlink denied: snapshot refresh
    // must succeed in place without unlinking, active alias must never be deleted,
    // and removing the edited source must still retire the output.
    const {
      fs: ciFs,
      unlinkCi,
      removeEmptyDir,
    } = createCaseInsensitiveFs(fakeFs, {
      includeInodes: false,
      refuseArchiveUnlink: true,
    });
    const compileCi = (check = false) =>
      runMinskyCompile({ workspacePath: WORKSPACE, fsDeps: ciFs, check });

    const upperDir = `${sources}/LocalFolder`;
    const lowerDir = `${sources}/localfolder`;
    const upperSource = `${upperDir}/SKILL.md`;
    const lowerSource = `${lowerDir}/SKILL.md`;
    const skillBody = SOURCE.replace("plan-work", "local-folder");
    const editedBody = skillBody.replace("Body text.", UPDATED_RENAME_BODY);

    await ciFs.writeFile(upperSource, skillBody, "utf-8");
    await compileCi();

    await unlinkCi(upperSource);
    removeEmptyDir(upperDir);
    await ciFs.writeFile(lowerSource, skillBody, "utf-8");

    expect((await compileCi(true)).stale).toBe(false);
    await compileCi();
    expect(await ciFs.readFile(`${outputs}/localfolder/SKILL.md`, "utf-8")).toContain(
      LOCAL_FOLDER_HEADER
    );

    // Edit after rename while archive unlink is denied: snapshot must still refresh in place.
    await ciFs.writeFile(lowerSource, editedBody, "utf-8");
    expect((await compileCi(true)).stale).toBe(true);
    await compileCi();
    expect(await ciFs.readFile(`${outputs}/localfolder/SKILL.md`, "utf-8")).toContain(
      UPDATED_RENAME_BODY
    );
    expect((await compileCi(true)).stale).toBe(false);

    // Remove the edited source: --check must flag the leftover and compile must retire it.
    await unlinkCi(lowerSource);
    removeEmptyDir(lowerDir);
    expect((await compileCi(true)).stale).toBe(true);
    await compileCi();
    await expect(ciFs.readFile(`${outputs}/localfolder/SKILL.md`, "utf-8")).rejects.toThrow();
    expect((await compileCi(true)).stale).toBe(false);
  });

  it("still retires the old-cased skill after a case-only folder rename on a case-sensitive fs (mt#1908)", async () => {
    const { fakeFs } = await populated();
    const inodeByExact = new Map<string, number>();
    let nextIno = 500;
    const getIno = (p: string) => {
      const existing = inodeByExact.get(p);
      if (existing !== undefined) return existing;
      const assigned = nextIno++;
      inodeByExact.set(p, assigned);
      return assigned;
    };
    const csFs: MinskyCompileFsDeps = {
      ...(fakeFs as unknown as MinskyCompileFsDeps),
      lstat: async (p) => {
        const s = await fakeFs.stat(p);
        return {
          isFile: () => s.isFile(),
          isDirectory: () => s.isDirectory(),
          dev: 1,
          ino: getIno(p),
        };
      },
    };
    const compileCs = (check = false) =>
      runMinskyCompile({ workspacePath: WORKSPACE, fsDeps: csFs, check });

    const upperSource = `${sources}/LocalFolder/SKILL.md`;
    const lowerSource = `${sources}/localfolder/SKILL.md`;
    const upperOut = `${outputs}/LocalFolder/SKILL.md`;
    const lowerOut = `${outputs}/localfolder/SKILL.md`;
    const skillBody = SOURCE.replace("plan-work", "local-folder");

    await fakeFs.writeFile(upperSource, skillBody);
    await compileCs();
    expect(fakeFs.files.has(upperOut)).toBe(true);

    await fakeFs.unlink(upperSource);
    await fakeFs.writeFile(lowerSource, skillBody);

    await compileCs();
    expect(fakeFs.files.has(upperOut)).toBe(false);
    expect(fakeFs.files.get(lowerOut)).toContain(LOCAL_FOLDER_HEADER);
    expect((await compileCs(true)).stale).toBe(false);
  });

  it("does not retire a skill when discovery missed its differently named source", async () => {
    const { fakeFs, compile, before } = await populated();
    const alias = `${sources}/alias/SKILL.md`;
    await fakeFs.unlink(originalSource);
    await fakeFs.writeFile(alias, SOURCE);
    const fakeAccess = fakeFs.access;
    fakeFs.access = async (path) => {
      if (path === alias) throw new Error("source inaccessible");
      return fakeAccess(path);
    };

    await compile();

    expect(fakeFs.files.get(original)).toBe(before);
  });

  it("leaves a foreign recovery file and the unverified output alone", async () => {
    const { fakeFs, compile, before } = await populated();
    await fakeFs.writeFile(recovery, "Handwritten.");
    await compile();
    await fakeFs.unlink(originalSource);

    await compile();

    expect(fakeFs.files.get(recovery)).toBe("Handwritten.");
    expect(fakeFs.files.get(original)).toBe(before);
    expect((await compile(true)).stale).toBe(false);
  });

  it("never retires through a linked skill directory", async () => {
    const { fakeFs, compile, before } = await populated();
    await fakeFs.unlink(originalSource);
    const fakeStat = fakeFs.stat;
    fakeFs.stat = async (path) =>
      path === `${outputs}/plan-work`
        ? { isFile: () => false, isDirectory: () => false }
        : fakeStat(path);

    await compile();

    expect(fakeFs.files.get(original)).toBe(before);
  });

  it("cannot infer retirement from a failed source listing", async () => {
    const { fakeFs, compile, before } = await populated();
    const fakeReadDir = fakeFs.readdir;
    fakeFs.readdir = async (path) => {
      if (path === sources) throw new Error("source listing failed");
      return fakeReadDir(path);
    };

    await expect(compile()).rejects.toThrow("source listing failed");
    expect(fakeFs.files.get(original)).toBe(before);
  });

  it("preserves the previous output when a source is ambiguous", async () => {
    const { fakeFs, compile, before } = await populated();
    await fakeFs.writeFile(`${sources}/plan-work/skill.ts`, "ambiguous");

    await compile();

    expect(fakeFs.files.get(original)).toBe(before);
  });
});

describe("the list of skills harnesses", () => {
  it("holds every harness a registered skills target was made for", () => {
    const service = createMinskyCompileService();
    const skillsTargets = service
      .getAvailableTargets()
      .filter((id) => id.endsWith("-skills"))
      .sort();
    expect(SKILLS_HARNESSES.map((h) => h.id).sort()).toEqual(skillsTargets);
  });

  it("gives the output folders of those harnesses, and no others", () => {
    expect(compiledSkillDirs()).toEqual([".claude/skills", ".agents/skills"]);
  });
});
