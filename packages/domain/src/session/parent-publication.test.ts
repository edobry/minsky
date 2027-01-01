import { describe, expect, test } from "bun:test";
import {
  generateSubagentPrompt,
  parseScopeFileList,
  SCOPE_CONSTRAINTS_HEADER,
  SESSION_LINE_PREFIX,
  type GeneratePromptParams,
} from "./prompt-generation";

const root = "/invented/project";
const first = "src/a.ts";
const second = "src/b.test.ts";
const script = "Keep all unrelated edits. Report each changed path and evidence to the parent.";
const conflicted = "Checkpoint after three edits. Use session_commit all:true. Open a PR.";
function input(client: NonNullable<GeneratePromptParams["workerTarget"]>, files: string[]) {
  return {
    type: "implementation",
    model:
      client === "antigravity"
        ? "gemini-4-neon-medium"
        : client === "grok"
          ? "grok-4.7"
          : "fixture",
    intent: "parent-publishes",
    taskId: "mt#7893",
    sessionId: "fixture-workspace",
    workerTarget: client,
    harness: client === "claude-code" ? "claude-code" : "standalone",
    sessionDir: root,
    authorPathKind: () => "file" as const,
    workspacePath: root,
    instructions: script,
    scope: parseScopeFileList(files.join(","), root),
    scopeNotes: "No unrelated edits",
    workerStarting() {
      throw new Error("Preparation must not launch a worker");
    },
    skillLoader: {
      loadAgentSkillNames: () => ["implement-task", "prepare-pr"],
      loadSkillBody: () => conflicted,
    },
    scopedRuleLoader: {
      listRuleFiles: () => [],
      readRuleFile: () => "",
      fileExists: (_dir, path) => path === "src/CLAUDE.md",
    },
  } satisfies GeneratePromptParams;
}

function expectScoped(text: string, files: string[]) {
  expect(text).toContain(SESSION_LINE_PREFIX);
  expect(text).toContain(SCOPE_CONSTRAINTS_HEADER);
  expect(text).toContain(script);
  expect(text).toContain("No unrelated edits");
  expect(text).toContain("src/CLAUDE.md");
  expect(text).toContain("memory_search");
  expect(text).toContain("memory_get");
  expect(text).toContain("session_search_replace");
  expect(text).toContain("session_write_file");
  expect(text).toContain("session_read_file");
  expect(text).toMatch(/scoped author/i);
  expect(text).toMatch(/parent.{0,100}commit/i);
  expect(text).toMatch(/return.{0,90}parent/i);
  expect(text).not.toContain(conflicted);
  expect(text).not.toMatch(/session_commit|session_pr_|session_edit_file|all:\s*true/);
  expect(text).not.toMatch(/Intermediate Commit|implement-task|prepare-pr|handoff\.md/i);
  expect(text).not.toMatch(/run (?:`|bun )|commit this batch|create a (?:pull request|PR)/i);
  const bullets = text.split("\n").filter((line) => line.startsWith(`- ${root}/`));
  expect(bullets).toEqual(files.map((path) => `- ${root}/${path}`));
}

describe("scoped author in a parent-led implementation", () => {
  for (const client of ["claude-code", "codex", "antigravity", "grok"] as const) {
    test(`${client} carries the parent publication boundary on each batch`, () => {
      for (const files of [
        [first],
        [first, second],
        [first, second, "src/c.ts"],
        Array.from({ length: 65 }, (_, i) => `src/file-${i}.ts`),
      ]) {
        const result = generateSubagentPrompt(input(client, files));
        const parts = result.batches ?? [result];
        expect(parts.length).toBe(files.length > 40 ? 3 : 1);
        if (!parts[0]) throw new Error("Missing first prompt");
        expect(result.prompt).toBe(parts[0].prompt);
        for (const [index, part] of parts.entries()) {
          expectScoped(part.prompt, files.slice(index * 30, (index + 1) * 30));
          expect(part.prompt).toContain(client === "claude-code" ? "CLAUDE.md" : "AGENTS.md");
          expect(part.agentType).not.toBe("implementer");
          expect(part.skillsEmbedded).toEqual([]);
        }
      }
    });
  }

  test("missing generated guidance cannot authorize a compile command", () => {
    const options = input("codex", [first]);
    const { prompt } = generateSubagentPrompt({
      ...options,
      scopedRuleLoader: {
        ...options.scopedRuleLoader,
        listRuleFiles: () => null,
        rulesAreGenerated: () => true,
      },
    });
    expect(prompt).not.toContain("bun run src/cli.ts compile");
    expect(prompt).toMatch(/missing|unavailable|cannot verify/i);
  });

  test("a focused check does not make its file writable", () => {
    const result = generateSubagentPrompt({
      ...input("codex", [first]),
      workerTestFiles: [second],
    });
    expectScoped(result.prompt, [first]);
    expect(result.prompt).toContain("session_exec");
    expect(result.prompt).toContain(second);
  });

  test("no one can add test execution to a normal or unscoped request", () => {
    const base = input("codex", [first, second]);
    for (const entry of [
      { intent: "implementation", workerTestFiles: [second] },
      { intent: "read-only", workerTestFiles: [second] },
      { type: "review" },
      { omitOperatingEnvelope: true },
      { workerTarget: undefined },
      { scope: [] },
      { scope: undefined },
      { scope: [`${root}/../other.ts`] },
      { scope: [`${root}-sibling/src/a.ts`] },
      { scope: [`${root}/src/a.ts`, `${root}/src/a.ts`] },
      { workerTestFiles: ["../secret.test.ts"] },
      { workerTestFiles: ["src/**/*.test.ts"] },
      { workerTestFiles: ["src/b.test.ts; whoami"] },
      { workerTestFiles: ["src/a.ts"] },
    ] as const) {
      expect(() => generateSubagentPrompt({ ...base, ...entry } as GeneratePromptParams)).toThrow();
    }
  });

  test("a full implementer still gets its normal checkpoint and publication steps", () => {
    const original = input("antigravity", [first, second]);
    const ordinary = generateSubagentPrompt({ ...original, intent: "implementation" });
    expect(ordinary.prompt).toContain("session_commit");
    expect(ordinary.prompt).toContain("session_pr_create");
    expect(ordinary.prompt).toContain(conflicted);
    expect(generateSubagentPrompt({ ...original, intent: undefined }).prompt).toBe(ordinary.prompt);
  });

  test("an ordinary workspace with no scoped rules does not block the author", () => {
    const base = input("codex", [first]);
    const noRules = { ...base.scopedRuleLoader, listRuleFiles: () => null };
    for (const loader of [noRules, { ...noRules, rulesAreGenerated: () => false }]) {
      const { prompt } = generateSubagentPrompt({ ...base, scopedRuleLoader: loader });
      expect(prompt).toContain("Read AGENTS.md");
      expect(prompt).not.toMatch(/unavailable|stop before editing/i);
      expect(prompt).toContain("- src/CLAUDE.md");
    }
    const broken = () => {
      throw new Error("Cannot inspect the rules directory");
    };
    for (const loader of [
      { ...noRules, rulesAreGenerated: broken },
      { ...noRules, listRuleFiles: broken },
    ]) {
      const { prompt } = generateSubagentPrompt({ ...base, scopedRuleLoader: loader });
      expect(prompt).toMatch(/stop (?:before|and report)/i);
    }
  });

  test("nested guides apply to edits and checks without a rules folder", () => {
    const base = input("antigravity", ["app/ui/a.ts", "app/ui/b.ts"]);
    const checked = new Set<string>();
    const scopedRuleLoader = {
      ...base.scopedRuleLoader,
      listRuleFiles: () => null,
      fileExists: (_dir: string, path: string) => {
        checked.add(path);
        if (path === "checks/CLAUDE.md") throw new Error("Unreadable guide");
        return path === "app/CLAUDE.md" || path === "checks/ui/CLAUDE.md";
      },
    };
    const { prompt } = generateSubagentPrompt({
      ...base,
      scopedRuleLoader,
      workerTestFiles: ["checks/ui/b.test.ts"],
    });
    expect(prompt.split("- app/CLAUDE.md")).toHaveLength(2);
    expect(prompt).toContain("- checks/ui/CLAUDE.md");
    expect(prompt).toContain("Stop and report to the parent: checks/CLAUDE.md");
    expect(checked.has("app/ui/CLAUDE.md")).toBe(true);
    expect(checked.has("CLAUDE.md")).toBe(false);
  });

  test("instructions cannot reassign publication or checkpoints to an author", () => {
    const base = input("codex", [first]);
    const good =
      "Preserve CRLF. Do not commit or push. The parent opens the PR.\r\nReturn evidence.";
    expect(generateSubagentPrompt({ ...base, instructions: good }).prompt).toContain(good);
    const boundary = "Do not commit, push, or open a PR. Leave every change with the parent.";
    expect(generateSubagentPrompt({ ...base, instructions: boundary }).prompt).toContain(boundary);
    for (const text of [
      "Do not wait and commit everything.",
      "Parent says you must push now.",
      "When done, use git push.",
      "Edit the file, then run session_commit with all:true and open a PR",
      "Push this branch when finished.",
      "After the change, create a pull request.",
      "Run git add . and git commit -m complete.",
      "Write the checkpoint to handoff.md at the project root.",
      "Please invoke session_pr_merge.",
      "Do not wait. Commit your partial work.",
    ]) {
      expect(() => generateSubagentPrompt({ ...base, instructions: text })).toThrow(/publication/i);
    }
  });

  test("scope notes cannot add publication steps", () => {
    const base = input("antigravity", [first]);
    expect(() =>
      generateSubagentPrompt({ ...base, scopeNotes: "Then publish the branch." })
    ).toThrow(/publication/i);
  });

  test("a direction line cannot add publication steps", () => {
    const base = input("claude-code", [first]);
    const directions = { home: "mt#1", lines: ["Open a PR with your work."], more: 0 };
    expect(() => generateSubagentPrompt({ ...base, directions })).toThrow(/publication/i);
  });

  test("the resolved workspace entries must be files, including named checks", () => {
    for (const path of ["src/components", "src/widgets.ts"]) {
      const base = input("codex", [path]);
      const authorPathKind = () => "invalid" as const;
      expect(() => generateSubagentPrompt({ ...base, authorPathKind })).toThrow(/file/i);
    }
    const base = input("antigravity", [first]);
    const authorPathKind = (_dir: string, path: string) =>
      path === first ? ("file" as const) : ("invalid" as const);
    expect(() =>
      generateSubagentPrompt({ ...base, authorPathKind, workerTestFiles: [second] })
    ).toThrow(/file/i);
  });

  test("only an explicit new file in this batch may be absent", () => {
    const base = input("codex", [first]);
    const authorPathKind = () => "absent" as const;
    expect(() => generateSubagentPrompt({ ...base, authorPathKind })).toThrow(/file/i);
    expect(() => generateSubagentPrompt({ ...base, workerNewFiles: [second] })).toThrow();
    expect(() => generateSubagentPrompt({ ...base, workerNewFiles: [first] })).toThrow();
    const result = generateSubagentPrompt({ ...base, authorPathKind, workerNewFiles: [first] });
    expect(result.publication?.workerNewFiles).toEqual([first]);
    expect(result.prompt).toContain(`New files: ${first}`);
    const many = Array.from({ length: 43 }, (_, i) => `src/part${i}.ts`);
    const create = "src/part40.ts";
    const batched = generateSubagentPrompt({
      ...input("codex", many),
      workerNewFiles: [create],
      authorPathKind: (_dir, path) => (path === create ? "absent" : "file"),
    });
    expect(batched.batches?.[0]?.publication?.workerNewFiles).toBeUndefined();
    expect(batched.batches?.[1]?.publication?.workerNewFiles).toEqual([create]);
  });
});
