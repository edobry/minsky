/**
 * Compiling again in the same process must see what the definition files say now (mt#6002).
 *
 * The Minsky server compiles for hours in one process, and a process keeps every module it has
 * imported. So the files here are real and go through the real `import`: a fake one cannot show it.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is how a real file is loaded again */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createMinskyCompileService } from "./compile-service";

const AGENT = ".minsky/agents/probe/agent.ts";
const PROMPT = ".minsky/agents/probe/prompt.md";
const RULE = ".minsky/rules/probe/rule.ts";
const COMPILED_AGENT = ".claude/agents/probe.md";

let workspacePath: string;

beforeEach(() => {
  workspacePath = mkdtempSync(join(tmpdir(), "minsky-recompile-"));
});

afterEach(() => {
  rmSync(workspacePath, { recursive: true, force: true });
});

function write(file: string, text: string): void {
  const path = join(workspacePath, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

async function compile(target: string, output: string): Promise<string> {
  await createMinskyCompileService().compile(target, { workspacePath });
  return readFileSync(join(workspacePath, output), "utf8");
}

/** An agent described by `text`, whose prompt comes from a Markdown file. */
const agent = (text: string) => `
  import { readFileSync } from "node:fs";
  export default {
    name: "probe", description: "${text}",
    prompt: readFileSync(import.meta.dir + "/prompt.md", "utf8"),
  };`;
const rule = (text: string) =>
  `export default { name: "probe", description: "A probe", alwaysApply: true, content: "${text}" };`;

describe("compiling again in the same process", () => {
  test.each([
    ["claude-agents", AGENT, agent, COMPILED_AGENT],
    ["codex-agents", AGENT, agent, ".codex/agents/probe.toml"],
    ["cursor-rules-ts", RULE, rule, ".cursor/rules/probe.mdc"],
    ["claude.md", RULE, rule, "CLAUDE.md"],
    ["agents.md", RULE, rule, "AGENTS.md"],
  ])("%s sees a changed definition", async (target, source, definition, output) => {
    write(PROMPT, "Do it");
    write(source, definition("first-text"));
    expect(await compile(target, output)).toContain("first-text");

    write(source, definition("second-text"));
    const again = await compile(target, output);
    expect(again).toContain("second-text");
    expect(again).not.toContain("first-text");
  });

  test("an agent sees its changed Markdown file", async () => {
    write(AGENT, agent("A probe"));
    write(PROMPT, "The first prompt");
    await compile("claude-agents", COMPILED_AGENT);

    write(PROMPT, "The second prompt");
    expect(await compile("claude-agents", COMPILED_AGENT)).toContain("second prompt");
  });

  test("a skill sees a changed file that it imports", async () => {
    write(
      ".minsky/skills/probe/skill.ts",
      `import { TEXT } from "./helper";
       export default { name: "probe", description: "A probe", content: TEXT };`
    );
    write(".minsky/skills/probe/helper.ts", `export const TEXT = "The first text";`);
    await compile("claude-skills", ".claude/skills/probe/SKILL.md");

    write(".minsky/skills/probe/helper.ts", `export const TEXT = "The second text";`);
    expect(await compile("claude-skills", ".claude/skills/probe/SKILL.md")).toContain(
      "The second text"
    );
  });

  test("a check notices a changed definition", async () => {
    const service = createMinskyCompileService();
    write(PROMPT, "Do it");
    write(AGENT, agent("first-text"));
    await service.compile("claude-agents", { workspacePath });

    write(AGENT, agent("second-text"));
    const { stale } = await service.compile("claude-agents", { workspacePath, check: true });
    expect(stale).toBe(true);
  });
});
