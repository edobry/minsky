/**
 * `init` installs the skills its own rules name, and compiles them for the
 * harness the project runs under.
 */

import { describe, expect, test } from "bun:test";

import { initializeProject } from "./init";
import type { InitializeProjectDeps, InitializeProjectOptions } from "./init";
import { createMockFs } from "./interfaces/mock-fs";
import { shippedSkillNames } from "./skills/shipped-skills";

const REPO = "/tmp/skills-repo";
const CONFIG_PATH = `${REPO}/.minsky/config.yaml`;
const AGENTS_TARGET = "agents.md";
const CODEX_SKILLS = "codex-skills";
const CODEX_PROJECT = {
  repoPath: REPO,
  client: "codex",
  backend: "minsky",
  ruleFormat: "minsky",
  mcp: { enabled: false },
} satisfies InitializeProjectOptions;

async function runInit(
  client: NonNullable<InitializeProjectOptions["client"]>,
  fs = createMockFs(),
  overwrite = false
): Promise<{ fs: ReturnType<typeof createMockFs>; targets: string[]; notices: string[] }> {
  const targets: string[] = [];
  const deps: InitializeProjectDeps = {
    compileForHarness: async (target) => {
      targets.push(target);
      return { definitionsIncluded: [], definitionsSkipped: [] };
    },
    info: () => {},
    warn: () => {},
  };
  const result = await initializeProject(
    {
      repoPath: REPO,
      client,
      backend: "minsky",
      ruleFormat: "minsky",
      mcp: { enabled: false },
      overwrite,
    },
    fs,
    deps
  );
  return { fs, targets, notices: result.notices };
}

describe("init installs the shipped skills", () => {
  test("writes every shipped skill to .minsky/skills", async () => {
    const { fs, notices } = await runInit("claude-code");

    const missing = shippedSkillNames().filter(
      (name) => !fs.files.has(`${REPO}/.minsky/skills/${name}/SKILL.md`)
    );
    expect(missing).toEqual([]);
    expect(notices.join("\n")).toContain("skill(s) to .minsky/skills");
  });

  test("under Claude Code it compiles them to .claude/skills", async () => {
    const { targets } = await runInit("claude-code");
    expect(targets).toContain("claude-skills");
    expect(targets).not.toContain(CODEX_SKILLS);
  });

  test("under Codex it compiles them to .agents/skills", async () => {
    const { targets } = await runInit("codex");
    expect(targets).toContain(CODEX_SKILLS);
    expect(targets).not.toContain("claude-skills");
  });

  test("unreadable AGENTS.md stops even --overwrite before the selection flags write", async () => {
    const file = `${REPO}/AGENTS.md`;
    const fakeFs = createMockFs({ [file]: "protected" });
    const unreadable = {
      ...fakeFs,
      async readFile(name: string, encoding: BufferEncoding) {
        if (name === file) throw Object.assign(new Error("unreadable"), { code: "EACCES" });
        return fakeFs.readFile(name, encoding);
      },
    };
    let selectionApplied = false;

    const result = initializeProject({ ...CODEX_PROJECT, overwrite: true }, unreadable, {
      applyRuleSelection: async () => {
        selectionApplied = true;
      },
      compileForHarness: async () => ({ definitionsIncluded: [], definitionsSkipped: [] }),
    });

    await expect(result).rejects.toThrow(/AGENTS\.md could not be read.*permissions/);
    expect(selectionApplied).toBe(false);
    expect(fakeFs.files.has(CONFIG_PATH)).toBe(false);
    expect(fakeFs.files.get(file)).toBe("protected");
  });

  test("the first Codex config retains selections made by --disable before scaffolding", async () => {
    const fakeFs = createMockFs();
    const seenByCompiler: string[] = [];

    await initializeProject(CODEX_PROJECT, fakeFs, {
      applyRuleSelection: async () => {
        await fakeFs.writeFile(CONFIG_PATH, "rules:\n  disabled: [git-safety]\n");
      },
      compileForHarness: async (target) => {
        if (target === AGENTS_TARGET)
          seenByCompiler.push(await fakeFs.readFile(CONFIG_PATH, "utf8"));
        return { definitionsIncluded: [], definitionsSkipped: [] };
      },
      info: () => {},
      warn: () => {},
    });

    expect(seenByCompiler).toHaveLength(1);
    expect(seenByCompiler[0]).toContain("git-safety");
    expect(seenByCompiler[0]).toContain(AGENTS_TARGET);
  });

  test("a prior Codex list excludes rules from both the compile and the saved list", async () => {
    const fs = createMockFs({ [CONFIG_PATH]: "compile:\n  targets: [codex-skills]\n" });

    const result = await runInit("codex", fs, true);

    expect(result.targets).toEqual([CODEX_SKILLS]);
    expect(fs.files.get(CONFIG_PATH)).not.toContain(AGENTS_TARGET);
    expect(result.notices.join("\n")).toContain("compile.targets");
    expect(result.notices.join("\n")).toContain(AGENTS_TARGET);
  });

  for (const client of ["codex", "claude-code"] as const) {
    test(`${client} re-init rejects invalid shortText before any side effects`, async () => {
      const fs = createMockFs({ [CONFIG_PATH]: "compile:\n  shortText: both\n" });
      const filesBefore = new Map(fs.files);
      const directoriesBefore = new Set(fs.directories);
      const effects: string[] = [];

      const result = initializeProject({ ...CODEX_PROJECT, client, overwrite: true }, fs, {
        applyRuleSelection: async () => {
          effects.push("selection");
        },
        compileForHarness: async (target) => {
          effects.push(target);
          return { definitionsIncluded: [], definitionsSkipped: [] };
        },
        info: () => {},
        warn: () => {},
      });

      await expect(result).rejects.toThrow(/compile\.shortText/);
      expect(effects).toEqual([]);
      expect(fs.files).toEqual(filesBefore);
      expect(fs.directories).toEqual(directoriesBefore);
    });
  }

  test("re-initializing Codex keeps an existing short guide selection", async () => {
    const fs = createMockFs({
      [CONFIG_PATH]: "compile:\n  targets: [agents.md]\n  shortText: codex\n",
    });

    const result = await runInit("codex", fs, true);

    expect(result.targets).toEqual([AGENTS_TARGET]);
    expect(fs.files.get(CONFIG_PATH)).toContain("shortText: codex");
  });

  test("a rules-only Codex list excludes skills from the compile and declaration", async () => {
    const fs = createMockFs({ [CONFIG_PATH]: "compile:\n  targets: [agents.md]\n" });

    const result = await runInit("codex", fs, true);

    expect(result.targets).toEqual([AGENTS_TARGET]);
    expect(fs.files.get(CONFIG_PATH)).not.toContain(CODEX_SKILLS);
  });

  test("a skill listed under skills.disabled is left out, and init says so on a later run", async () => {
    const fs = createMockFs();
    await runInit("claude-code", fs);
    expect(fs.files.has(`${REPO}/.minsky/skills/git-safety/SKILL.md`)).toBe(true);

    fs.files.set(
      CONFIG_PATH,
      `${fs.files.get(CONFIG_PATH) ?? ""}\nskills:\n  disabled:\n    - git-safety\n`
    );
    const { notices } = await runInit("claude-code", fs, true);

    expect(fs.files.has(`${REPO}/.minsky/skills/git-safety/SKILL.md`)).toBe(false);
    expect(fs.files.has(`${REPO}/.minsky/skills/plan-task/SKILL.md`)).toBe(true);
    expect(notices.join("\n")).toContain("removed 1 skill(s)");
    expect(fs.files.get(CONFIG_PATH)).toContain("git-safety");
  });

  test("an explicit Cursor output augments the declared targets without adding Codex rules", async () => {
    const fs = createMockFs({ [CONFIG_PATH]: "compile:\n  targets: [claude-rules]\n" });
    const compiled: string[] = [];
    const result = await initializeProject(
      { ...CODEX_PROJECT, ruleFormat: "cursor", overwrite: true },
      fs,
      {
        compileForHarness: async (target) => {
          compiled.push(target);
          return { definitionsIncluded: [], definitionsSkipped: [] };
        },
        info: () => {},
        warn: () => {},
      }
    );

    expect(result.declaredTargets).toEqual(["cursor-rules-ts", "claude-rules"]);
    expect(compiled).toEqual(result.declaredTargets);
  });

  test("a failed skill compile is reported and does not fail init", async () => {
    const warnings: string[] = [];
    const result = await initializeProject({ ...CODEX_PROJECT, overwrite: false }, createMockFs(), {
      compileForHarness: async (target) => {
        if (target === CODEX_SKILLS) throw new Error("disk full");
        return { definitionsIncluded: [], definitionsSkipped: [] };
      },
      info: () => {},
      warn: (m) => warnings.push(m),
    });
    expect(result.notices.join("\n")).toContain(CODEX_SKILLS);
    expect(warnings.join("\n")).toContain("disk full");
  });

  test("a failed skill install names the command that retries it", async () => {
    const warnings: string[] = [];
    const fs = createMockFs();
    const writeThrough = fs.writeFile.bind(fs);
    fs.writeFile = async (file, ...rest) => {
      if (String(file).includes("/.minsky/skills/")) throw new Error("disk full");
      return writeThrough(file, ...rest);
    };
    await initializeProject(
      {
        repoPath: REPO,
        client: "claude-code",
        backend: "minsky",
        ruleFormat: "minsky",
        mcp: { enabled: false },
        overwrite: false,
      },
      fs,
      {
        compileForHarness: async () => ({ definitionsIncluded: [], definitionsSkipped: [] }),
        info: () => {},
        warn: (m) => warnings.push(m),
      }
    );

    const warning = warnings.find((w) => w.includes("could not install the shipped skills"));
    expect(warning).toContain("disk full");
    // A plain `minsky init` returns early once the config exists, so the plain
    // command would retry nothing.
    expect(warning).toContain("`minsky init --overwrite`");
  });
});
