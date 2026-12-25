import { describe, expect, it } from "bun:test";

import { createMockFs } from "../../interfaces/mock-fs";
import { COMPILE_GENERATED_BANNER } from "../../rules/compile/banner-constants";
import { createMinskyCompileService } from "../compile-service";
import type { MinskyCompileFsDeps } from "../types";
import { makeClaudeSkillsTarget, makeSkillsTarget } from "./claude-skills";
import { CODEX_SKILLS_HARNESS } from "./codex-skills";
import { SKILLS_HARNESSES, compiledSkillDirs } from "./skills-harnesses";

const WORKSPACE = "/ws";
const SOURCE = "---\nname: plan-work\ndescription: Plans work.\n---\n\nBody text.\n";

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
