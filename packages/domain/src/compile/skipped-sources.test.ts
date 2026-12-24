/**
 * What the compile does with a source it cannot read, one test per kind of source (mt#6315).
 *
 * Each test runs the checkout's real command line in its own made-up folder, through the one
 * compile call, and records three things: the exit code, the printed output, and the list the
 * call returns.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is what a real compile process does with a broken source file and what crosses the process boundary; each test has its own mkdtemp folder. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import {
  MINSKY_PACKAGE_NAME,
  compileCheckout,
  compileOutputs,
  describeCompileOutcome,
  runProcess,
  type CompileResult,
  type ProcessResult,
} from "./run-checkout-compile";

const REPO = join(import.meta.dir, "..", "..", "..", "..");
const LIMIT_MS = 60_000;
const TEST_LIMIT_MS = 90_000;
const RULE_PATH = ".minsky/rules/made-up-rule.mdc";
const BROKEN_MODULE = "export default {{{ made-up broken module\n";
const BROKEN_RULE = "---\ndescription: [unclosed\n---\n\n# Made-up rule\n";
const GOOD_RULE = "---\ndescription: A made-up rule\nalwaysApply: true\n---\n\n# Made-up rule\n";
const SCOPED_RULE_PATH = ".minsky/rules/scoped-rule.mdc";
const SCOPED_RULE =
  '---\ndescription: A scoped made-up rule\nglobs: ["**/*.ts"]\nalwaysApply: false\n---\n\n# Scoped\n';
const SKILL_PATH = ".minsky/skills/made-up-skill/skill.ts";
const AGENT_PATH = ".minsky/agents/made-up-agent/agent.ts";
const CLAUDE_MD = "CLAUDE.md";
const AGENTS_MD = "AGENTS.md";
const SKILL_OUTPUT = ".claude/skills/made-up-skill/SKILL.md";
const AGENT_OUTPUT = ".claude/agents/made-up-agent.md";
const RULE_OUTPUTS = [
  ".claude/rules/scoped-rule.md",
  ".cursor/rules/scoped-rule.mdc",
  ".cursor/rules/made-up-rule.mdc",
];
const OUTPUTS = [CLAUDE_MD, AGENTS_MD, SKILL_OUTPUT, AGENT_OUTPUT, ...RULE_OUTPUTS];
const ALL_KINDS_TARGETS = [
  "cursor-rules-ts",
  "claude-rules",
  "claude.md",
  "agents.md",
  "claude-skills",
  "claude-agents",
];

describe("a compile with a source it cannot read", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mt6315-skip-"));
    // The folder's command line is this repository's, so the compile under test is this code.
    write("src/cli.ts", `import ${JSON.stringify(join(REPO, "src", "cli.ts"))};\n`);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function write(path: string, text: string): void {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }

  function read(path: string): string | null {
    return existsSync(join(root, path)) ? readFileSync(join(root, path), "utf-8") : null;
  }

  /** The one compile call, with the process's own result kept beside what the call returns. */
  function compile(): { result: CompileResult; ended: ProcessResult } {
    let ended: ProcessResult | undefined;
    const result = compileOutputs(root, LIMIT_MS, (command, args, options) => {
      ended = runProcess(command, args, options);
      return ended;
    });
    if (!ended) throw new Error("the compile process was not started");
    return { result, ended };
  }

  test.each([
    ["rule", RULE_PATH, BROKEN_RULE, "made-up-rule"],
    ["skill", ".minsky/skills/made-up-skill/skill.ts", BROKEN_MODULE, "made-up-skill"],
    ["agent", ".minsky/agents/made-up-agent/agent.ts", BROKEN_MODULE, "made-up-agent"],
  ])(
    "a broken %s source: exit code 0, a printed line, and the source in the returned list",
    (kind, path, text, name) => {
      write(path, text);

      const { result, ended } = compile();

      expect(ended.status).toBe(0);
      expect(ended.stdout).toContain(`skipping "${name}": `);
      expect(result.ok).toBe(true);
      expect(result.skipped?.map((source) => `${source.kind} ${source.name}`)).toEqual([
        `${kind} ${name}`,
      ]);
      expect(result.skipped?.[0]?.reason).toContain(path);
    },
    TEST_LIMIT_MS
  );

  test(
    "a broken rule and a broken skill of one name are two entries, each with its kind",
    () => {
      write(".minsky/rules/made-up.mdc", BROKEN_RULE);
      write(".minsky/skills/made-up/skill.ts", BROKEN_MODULE);

      const { result } = compile();

      const listed = result.skipped?.map((source) => `${source.kind} ${source.name}`);
      expect(listed?.sort()).toEqual(["rule made-up", "skill made-up"]);
    },
    TEST_LIMIT_MS
  );

  test(
    "the earlier output of a source that broke: a rule's is removed, a skill's and an agent's kept",
    () => {
      const factories = JSON.stringify(
        join(REPO, "packages", "domain", "src", "definitions", "factories")
      );
      const description = "A made-up source for a test of the compile.";
      write(
        ".minsky/config.yaml",
        `compile:\n  targets:\n${ALL_KINDS_TARGETS.map((name) => `    - ${name}\n`).join("")}`
      );
      write(RULE_PATH, `${GOOD_RULE}\nALWAYS-BODY\n`);
      write(SCOPED_RULE_PATH, SCOPED_RULE);
      write(
        SKILL_PATH,
        `import { defineSkill } from ${factories};\nexport default defineSkill({ name: ` +
          `"made-up-skill", description: "${description}", content: "SKILL-BODY" });\n`
      );
      write(
        AGENT_PATH,
        `import { defineAgent } from ${factories};\nexport default defineAgent({ name: ` +
          `"made-up-agent", description: "${description}", model: "sonnet", tools: ["Read"], ` +
          `prompt: "AGENT-BODY" });\n`
      );

      const first = compile();
      expect(first.result).toEqual({ ok: true, detail: "" });
      const before = Object.fromEntries(OUTPUTS.map((path) => [path, read(path)]));
      expect(before[CLAUDE_MD]).toContain("ALWAYS-BODY");
      expect(before[AGENTS_MD]).toContain("ALWAYS-BODY");
      expect(before[SKILL_OUTPUT]).toContain("SKILL-BODY");
      expect(before[AGENT_OUTPUT]).toContain("AGENT-BODY");
      for (const path of RULE_OUTPUTS) expect(before[path]).not.toBeNull();

      write(RULE_PATH, BROKEN_RULE);
      write(SCOPED_RULE_PATH, BROKEN_RULE);
      write(SKILL_PATH, BROKEN_MODULE);
      write(AGENT_PATH, BROKEN_MODULE);
      const second = compile();

      expect(second.ended.status).toBe(0);
      expect(
        second.result.skipped?.map((source) => `${source.kind} ${source.name}`).sort()
      ).toEqual([
        "agent made-up-agent",
        "rule made-up-rule",
        "rule scoped-rule",
        "skill made-up-skill",
      ]);
      // A rule: its own generated files are removed, and the always-loaded text is written
      // again without it.
      for (const path of RULE_OUTPUTS) expect(read(path)).toBeNull();
      expect(read(CLAUDE_MD)).not.toBeNull();
      expect(read(CLAUDE_MD)).not.toContain("ALWAYS-BODY");
      expect(read(AGENTS_MD)).not.toContain("ALWAYS-BODY");
      // A skill and an agent: the earlier generated file is kept, byte for byte.
      expect(read(SKILL_OUTPUT)).toBe(before[SKILL_OUTPUT] ?? "");
      expect(read(AGENT_OUTPUT)).toBe(before[AGENT_OUTPUT] ?? "");
    },
    2 * TEST_LIMIT_MS
  );

  test(
    "a broken hook source is not skipped: it is copied as it is, with exit code 0",
    () => {
      write(".minsky/hooks/made-up-hook.ts", BROKEN_MODULE);

      const { result, ended } = compile();

      expect(ended.status).toBe(0);
      expect(ended.stdout).not.toContain("skipping");
      expect(result).toEqual({ ok: true, detail: "" });
      expect(existsSync(join(root, ".claude", "hooks", "made-up-hook.ts"))).toBe(true);
    },
    TEST_LIMIT_MS
  );

  test(
    "sources that can all be read: exit code 0 and no list",
    () => {
      write(RULE_PATH, GOOD_RULE);

      const { result, ended } = compile();

      expect(ended.status).toBe(0);
      expect(ended.stdout).not.toContain("skipping");
      expect(result).toEqual({ ok: true, detail: "" });
    },
    TEST_LIMIT_MS
  );

  test(
    "the result of a session operation names the source and warns",
    async () => {
      write("package.json", JSON.stringify({ name: MINSKY_PACKAGE_NAME }));
      write(".minsky/config.yaml", "compile:\n  targets:\n    - claude-rules\n");
      write(RULE_PATH, BROKEN_RULE);

      const outcome = await compileCheckout(root, { limitMs: LIMIT_MS });

      expect(outcome.status).toBe("compiled");
      expect(outcome.skippedSources?.map((source) => source.name)).toEqual(["made-up-rule"]);
      expect(outcome.warning).toContain("made-up-rule");
      expect(describeCompileOutcome(outcome)[0]).toBe(`Warning: ${outcome.warning}`);
    },
    TEST_LIMIT_MS
  );
});
