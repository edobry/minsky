/**
 * A prompt for a harness that needs skill text inline, generated where the compiled agent
 * definition or a compiled skill is not there (mt#6337): the prompt and the result say which
 * file was not read and the command that produces it. Loaders are in memory; names are made up.
 */
import { describe, test, expect } from "bun:test";
import {
  EMBEDDED_SKILLS_HEADER,
  RECOMMENDED_SKILLS_HEADER,
  SKILLS_NOT_EMBEDDED_LABEL,
  generateSubagentPrompt,
  type GeneratePromptParams,
  type SkillLoader,
} from "./prompt-generation";

const params: GeneratePromptParams = {
  sessionDir: "/made-up/session",
  sessionId: "made-up-session",
  taskId: "mt#1",
  type: "implementation",
  instructions: "Do the made-up thing.",
  harness: "standalone",
  workerStarting: () => {},
};

const loader = (names: string[] | null, bodies: Record<string, string>): SkillLoader => ({
  loadAgentSkillNames: () => names,
  loadSkillBody: (name) => bodies[name] ?? null,
});

describe("skill text that could not be embedded", () => {
  test("no agent definition: names the skills, the missing file and the command", () => {
    const result = generateSubagentPrompt({ ...params, skillLoader: loader(null, {}) });
    expect(result.skillsEmbedded).toEqual([]);
    expect(result.prompt).toContain(RECOMMENDED_SKILLS_HEADER);
    expect(result.prompt).toContain(SKILLS_NOT_EMBEDDED_LABEL);
    expect(result.prompt).toContain(".claude/agents/implementer.md");
    // Updating test expectation: the message now names what the loader can tell (a missing file,
    // or one with no complete header block), not "incomplete" in general.
    expect(result.prompt).toContain("is missing, or has no complete header block");
    expect(result.prompt).toContain("minsky compile");
    expect(result.skillsNotEmbedded).toContain(".claude/agents/implementer.md");
    expect(result.prompt).toContain(result.skillsNotEmbedded ?? "never");
  });

  test("an agent type without legacy references still says so", () => {
    const result = generateSubagentPrompt({
      ...params,
      type: "audit",
      skillLoader: loader(null, {}),
    });
    expect(result.prompt).toContain(SKILLS_NOT_EMBEDDED_LABEL);
    expect(result.prompt).toContain(".claude/agents/auditor.md");
  });

  test("some skills unreadable: embeds the rest and names each missing file", () => {
    const result = generateSubagentPrompt({
      ...params,
      skillLoader: loader(["alpha", "beta", "gamma"], { alpha: "Alpha body." }),
    });
    expect(result.skillsEmbedded).toEqual(["alpha"]);
    expect(result.prompt).toContain(EMBEDDED_SKILLS_HEADER);
    expect(result.prompt).toContain("Alpha body.");
    expect(result.skillsNotEmbedded).toContain(".claude/skills/beta/SKILL.md");
    expect(result.skillsNotEmbedded).toContain(".claude/skills/gamma/SKILL.md");
    expect(result.skillsNotEmbedded).not.toContain("alpha");
    expect(result.skillsNotEmbedded).toContain("minsky compile");
    expect(result.prompt).toContain(result.skillsNotEmbedded ?? "never");
  });

  test("no skill readable: references, and the missing files named", () => {
    const result = generateSubagentPrompt({ ...params, skillLoader: loader(["alpha"], {}) });
    expect(result.skillsEmbedded).toEqual([]);
    expect(result.prompt).toContain(RECOMMENDED_SKILLS_HEADER);
    expect(result.skillsNotEmbedded).toContain(".claude/skills/alpha/SKILL.md");
  });

  test("every batch of a batched prompt carries it", () => {
    const scope = Array.from({ length: 45 }, (_, i) => `/made-up/session/f${i}.ts`);
    const result = generateSubagentPrompt({ ...params, scope, skillLoader: loader(null, {}) });
    expect(result.batches?.length).toBe(2);
    for (const batch of result.batches ?? []) {
      expect(batch.prompt).toContain(SKILLS_NOT_EMBEDDED_LABEL);
      expect(batch.skillsNotEmbedded ?? "none").toBe(result.skillsNotEmbedded ?? "never");
    }
  });
});

describe("nothing is missing: no such line", () => {
  test("every skill read", () => {
    const result = generateSubagentPrompt({
      ...params,
      skillLoader: loader(["alpha"], { alpha: "Alpha body." }),
    });
    expect(result.skillsEmbedded).toEqual(["alpha"]);
    expect(result.prompt).not.toContain(SKILLS_NOT_EMBEDDED_LABEL);
    expect(result.skillsNotEmbedded).toBeUndefined();
  });

  test("an agent definition that names no skill", () => {
    const result = generateSubagentPrompt({ ...params, skillLoader: loader([], {}) });
    expect(result.prompt).toContain(RECOMMENDED_SKILLS_HEADER);
    expect(result.prompt).not.toContain(SKILLS_NOT_EMBEDDED_LABEL);
    expect(result.skillsNotEmbedded).toBeUndefined();
  });

  test("Claude Code loads skills itself, so nothing is read and nothing is said", () => {
    const result = generateSubagentPrompt({
      ...params,
      harness: "claude-code",
      nameSkills: true,
      skillLoader: loader(null, {}),
    });
    expect(result.prompt).not.toContain(SKILLS_NOT_EMBEDDED_LABEL);
    expect(result.skillsNotEmbedded).toBeUndefined();
  });
});
