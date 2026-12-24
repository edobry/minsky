/* eslint-disable custom/no-real-fs-in-tests -- this test is the one that runs the production loader (the default `SkillLoader`: a real file read and the real header parse) against folders on disk; an injected loader would check the fake again, which `prompt-generation.absent-generated.test.ts` already does. Each test has its own made-up project under the system's temporary directory, removed after the test. */
/**
 * Prompt generation through the filesystem loader, in a made-up project on disk whose generated
 * agent definition or skill file is missing or was not written whole (mt#6337). No `skillLoader`
 * is passed, so the default one reads `<workspacePath>/.claude`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EMBEDDED_SKILLS_HEADER,
  RECOMMENDED_SKILLS_HEADER,
  SKILLS_NOT_EMBEDDED_LABEL,
  generateSubagentPrompt,
  type GeneratePromptParams,
} from "./prompt-generation";

const AGENT_FILE = ".claude/agents/implementer.md";
const ALPHA_FILE = ".claude/skills/alpha/SKILL.md";
const BETA_FILE = ".claude/skills/beta/SKILL.md";
const AGENT = "---\nname: implementer\nskills:\n  - alpha\n  - beta\n---\nA made-up agent.\n";
const ALPHA = "---\nname: alpha\ndescription: made up\n---\nAlpha body, made up.\n";

const made: string[] = [];

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "minsky-prompt-generation-"));
  made.push(root);
  for (const [relativePath, text] of Object.entries(files)) {
    const path = join(root, relativePath);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  }
  return root;
}

const generate = (workspacePath: string) => {
  const params: GeneratePromptParams = {
    sessionDir: "/made-up/session",
    sessionId: "made-up-session",
    taskId: "mt#1",
    type: "implementation",
    instructions: "Do the made-up thing.",
    harness: "standalone",
    workspacePath,
    workerStarting: () => {},
  };
  return generateSubagentPrompt(params);
};

afterEach(() => {
  for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("the filesystem loader in a project on disk", () => {
  test("no .claude folder at all: the prompt names the agent file and the command", () => {
    const result = generate(project({}));
    expect(result.skillsEmbedded).toEqual([]);
    expect(result.prompt).toContain(RECOMMENDED_SKILLS_HEADER);
    expect(result.prompt).toContain(SKILLS_NOT_EMBEDDED_LABEL);
    expect(result.skillsNotEmbedded).toContain(AGENT_FILE);
    expect(result.skillsNotEmbedded).toContain("minsky compile");
  });

  test("an agent file whose header block was not closed reads as not there", () => {
    const result = generate(project({ [AGENT_FILE]: "---\nname: implementer\nskills:\n  - al" }));
    expect(result.skillsEmbedded).toEqual([]);
    expect(result.skillsNotEmbedded).toContain(AGENT_FILE);
  });

  test("an empty agent file reads as not there", () => {
    const result = generate(project({ [AGENT_FILE]: "" }));
    expect(result.skillsNotEmbedded).toContain(AGENT_FILE);
  });

  test("a skill file that is missing: the other is embedded and the missing one named", () => {
    const result = generate(project({ [AGENT_FILE]: AGENT, [ALPHA_FILE]: ALPHA }));
    expect(result.skillsEmbedded).toEqual(["alpha"]);
    expect(result.prompt).toContain(EMBEDDED_SKILLS_HEADER);
    expect(result.prompt).toContain("Alpha body, made up.");
    expect(result.skillsNotEmbedded).toContain(BETA_FILE);
    expect(result.skillsNotEmbedded).not.toContain(ALPHA_FILE);
  });

  test("a skill file cut off inside its header, and one with no text after it, are named", () => {
    const result = generate(
      project({
        [AGENT_FILE]: AGENT,
        [ALPHA_FILE]: "---\nname: alpha\ndescr",
        [BETA_FILE]: "---\nname: beta\n---\n",
      })
    );
    expect(result.skillsEmbedded).toEqual([]);
    expect(result.skillsNotEmbedded).toContain(ALPHA_FILE);
    expect(result.skillsNotEmbedded).toContain(BETA_FILE);
  });

  test("every file whole: embedded, and no such line", () => {
    const beta = "---\nname: beta\n---\nBeta body, made up.\n";
    const result = generate(
      project({ [AGENT_FILE]: AGENT, [ALPHA_FILE]: ALPHA, [BETA_FILE]: beta })
    );
    expect(result.skillsEmbedded).toEqual(["alpha", "beta"]);
    expect(result.prompt).not.toContain(SKILLS_NOT_EMBEDDED_LABEL);
    expect(result.skillsNotEmbedded).toBeUndefined();
  });
});
