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
    expect(targets).not.toContain("codex-skills");
  });

  test("under Codex it compiles them to .agents/skills", async () => {
    const { targets } = await runInit("codex");
    expect(targets).toContain("codex-skills");
    expect(targets).not.toContain("claude-skills");
  });

  test("a skill listed under skills.disabled is left out, and init says so on a later run", async () => {
    const fs = createMockFs();
    await runInit("claude-code", fs);
    expect(fs.files.has(`${REPO}/.minsky/skills/git-safety/SKILL.md`)).toBe(true);

    const configPath = `${REPO}/.minsky/config.yaml`;
    fs.files.set(
      configPath,
      `${fs.files.get(configPath) ?? ""}\nskills:\n  disabled:\n    - git-safety\n`
    );
    const { notices } = await runInit("claude-code", fs, true);

    expect(fs.files.has(`${REPO}/.minsky/skills/git-safety/SKILL.md`)).toBe(false);
    expect(fs.files.has(`${REPO}/.minsky/skills/plan-task/SKILL.md`)).toBe(true);
    expect(notices.join("\n")).toContain("removed 1 skill(s)");
    expect(fs.files.get(configPath)).toContain("git-safety");
  });

  test("a failed skill compile is reported and does not fail init", async () => {
    const warnings: string[] = [];
    const result = await initializeProject(
      {
        repoPath: REPO,
        client: "codex",
        backend: "minsky",
        ruleFormat: "minsky",
        mcp: { enabled: false },
        overwrite: false,
      },
      createMockFs(),
      {
        compileForHarness: async (target) => {
          if (target === "codex-skills") throw new Error("disk full");
          return { definitionsIncluded: [], definitionsSkipped: [] };
        },
        info: () => {},
        warn: (m) => warnings.push(m),
      }
    );
    expect(result.notices.join("\n")).toContain("codex-skills");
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
