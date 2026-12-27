/**
 * What the compile does with a source it cannot read, one test per kind of source (mt#6315,
 * mt#6318).
 *
 * Each test runs the checkout's real command line in its own made-up folder, through the one
 * compile call, and records three things: the exit code, the printed output, and the list the
 * call returns.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is what a real compile process does with a broken source file and what crosses the process boundary; each test has its own mkdtemp folder. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "fs";
import realFs from "fs/promises";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fixtureCompiler } from "../../../../src/utils/test-utils/compile-process";
import {
  LEFT_OUT_CONSEQUENCE,
  MINSKY_PACKAGE_NAME,
  compileCheckout,
  compileOutputs,
  describeCompileOutcome,
  type CompileResult,
  type ProcessResult,
} from "./run-checkout-compile";
import { loadAdaptedRules } from "./targets/rule-loader";
import type { MinskyCompileFsDeps } from "./types";

const REPO = join(import.meta.dir, "..", "..", "..", "..");
const LIMIT_MS = 60_000;
const TEST_LIMIT_MS = 90_000;
const CONFIG_PATH = ".minsky/config.yaml";
const RULE_PATH = ".minsky/rules/made-up-rule.mdc";
const BROKEN_MODULE = "export default {{{ made-up broken module\n";
const BROKEN_RULE = "---\ndescription: [unclosed\n---\n\n# Made-up rule\n";
const GOOD_RULE = "---\ndescription: A made-up rule\nalwaysApply: true\n---\n\n# Made-up rule\n";
const SCOPED_RULE_PATH = ".minsky/rules/scoped-rule.mdc";
const SCOPED_RULE =
  '---\ndescription: A scoped made-up rule\nglobs: ["**/*.ts"]\nalwaysApply: false\n---\n\n# Scoped\n';
const OTHER_RULE_PATH = ".minsky/rules/other-rule.mdc";
const SKILL_PATH = ".minsky/skills/made-up-skill/skill.ts";
const AGENT_PATH = ".minsky/agents/made-up-agent/agent.ts";
const CLAUDE_MD = "CLAUDE.md";
const AGENTS_MD = "AGENTS.md";
const SKILL_OUTPUT = ".claude/skills/made-up-skill/SKILL.md";
const AGENT_OUTPUT = ".claude/agents/made-up-agent.md";
const OTHER_RULE_OUTPUT = ".cursor/rules/other-rule.mdc";
const SCOPED_RULE_OUTPUT = ".claude/rules/scoped-rule.md";
/** Every file the four rule targets generate from the made-up sources. */
const RULE_OUTPUTS = [
  CLAUDE_MD,
  AGENTS_MD,
  SCOPED_RULE_OUTPUT,
  ".cursor/rules/scoped-rule.mdc",
  ".cursor/rules/made-up-rule.mdc",
  OTHER_RULE_OUTPUT,
];
const OUTPUTS = [SKILL_OUTPUT, AGENT_OUTPUT, ...RULE_OUTPUTS];
const RULE_TARGETS = ["cursor-rules-ts", "claude-rules", "claude.md", "agents.md"];
const ALL_KINDS_TARGETS = [...RULE_TARGETS, "claude-skills", "claude-agents"];
/** The line each rule target prints when it writes nothing, by what it names. */
const NOT_WRITING = [
  "not writing CLAUDE.md",
  "not writing AGENTS.md",
  "not writing .claude/rules/",
  "not writing .cursor/rules/",
];

function targetsConfig(targets: string[]): string {
  return `compile:\n  targets:\n${targets.map((name) => `    - ${name}\n`).join("")}`;
}

function otherRule(body: string): string {
  return `---\ndescription: Another made-up rule\nalwaysApply: true\n---\n\n# Other\n\n${body}\n`;
}

describe("a compile with a source it cannot read", () => {
  const runProcess = fixtureCompiler();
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

  /** The check the commit step runs: `compile --check`, which writes nothing. */
  function check(target?: string): ProcessResult {
    const one = target ? ["--target", target] : [];
    return runProcess("bun", ["run", "src/cli.ts", "compile", "--check", ...one], {
      cwd: root,
      timeout: LIMIT_MS,
    });
  }

  /** Good sources of every kind, with every kind's target declared. */
  function writeGoodSources(): void {
    const factories = JSON.stringify(
      join(REPO, "packages", "domain", "src", "definitions", "factories")
    );
    const description = "A made-up source for a test of the compile.";
    write(CONFIG_PATH, targetsConfig(ALL_KINDS_TARGETS));
    write(RULE_PATH, `${GOOD_RULE}\nALWAYS-BODY\n`);
    write(SCOPED_RULE_PATH, SCOPED_RULE);
    write(OTHER_RULE_PATH, otherRule("OTHER-V1"));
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
  }

  function snapshot(): Record<string, string | null> {
    return Object.fromEntries(OUTPUTS.map((path) => [path, read(path)]));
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

  // mt#6318. Until then a rule that broke was removed: its own files were deleted and CLAUDE.md
  // and AGENTS.md were written again without it. Now no file generated from rules is written
  // while a rule source cannot be read, so every one of them stays as the compile before left it.
  test.each([
    ["an always-loaded rule", RULE_PATH, "made-up-rule"],
    ["a path-scoped rule", SCOPED_RULE_PATH, "scoped-rule"],
  ])(
    "%s that broke: no file generated from rules is written, and the compile says so",
    (_label, path, name) => {
      writeGoodSources();
      const first = compile();
      expect(first.result).toEqual({ ok: true, detail: "" });
      const before = snapshot();
      expect(before[CLAUDE_MD]).toContain("ALWAYS-BODY");
      expect(before[AGENTS_MD]).toContain("ALWAYS-BODY");
      expect(before[CLAUDE_MD]).toContain("OTHER-V1");
      for (const output of OUTPUTS) expect(before[output]).not.toBeNull();

      write(path, BROKEN_RULE);
      // A good rule that changed in the same run: its new text is not written either.
      write(OTHER_RULE_PATH, otherRule("OTHER-V2"));
      const second = compile();

      expect(second.ended.status).toBe(0);
      expect(second.result.skipped?.map((source) => `${source.kind} ${source.name}`)).toEqual([
        `rule ${name}`,
      ]);
      expect(snapshot()).toEqual(before);
      for (const line of NOT_WRITING) expect(second.ended.stdout).toContain(line);
      expect(second.ended.stdout).toContain(`"${name}"`);

      // Repaired: the next compile writes the rule files again, with what changed meanwhile.
      write(path, path === RULE_PATH ? `${GOOD_RULE}\nALWAYS-BODY\n` : SCOPED_RULE);
      const third = compile();
      expect(third.result).toEqual({ ok: true, detail: "" });
      expect(read(CLAUDE_MD)).toContain("OTHER-V2");
      expect(read(AGENTS_MD)).toContain("OTHER-V2");
      expect(read(OTHER_RULE_OUTPUT)).toContain("OTHER-V2");
    },
    3 * TEST_LIMIT_MS
  );

  test.each([
    ["a skill", SKILL_PATH, "skill made-up-skill", SKILL_OUTPUT],
    ["an agent", AGENT_PATH, "agent made-up-agent", AGENT_OUTPUT],
  ])(
    "%s that broke: its earlier file is kept, and the rule files are written as usual",
    (_label, path, entry, output) => {
      writeGoodSources();
      // Exceed Bun's 4 KiB transpilation threshold. Replacing the module at the same
      // path, size and modification time must still expose the broken source.
      const moduleSize = 5 * 1024;
      const sourceTime = new Date("2026-01-01T00:00:00Z");
      function replaceModule(source: string): void {
        write(path, source.padEnd(moduleSize));
        utimesSync(join(root, path), sourceTime, sourceTime);
      }
      replaceModule(readFileSync(join(root, path), "utf-8"));
      compile();
      const before = snapshot();
      expect(before[output]).not.toBeNull();

      replaceModule(BROKEN_MODULE);
      write(OTHER_RULE_PATH, otherRule("OTHER-V2"));
      const second = compile();

      expect(second.ended.status).toBe(0);
      expect(second.result.skipped?.map((source) => `${source.kind} ${source.name}`)).toEqual([
        entry,
      ]);
      expect(read(output)).toBe(before[output] ?? "");
      expect(read(CLAUDE_MD)).toContain("OTHER-V2");
      expect(read(AGENTS_MD)).toContain("OTHER-V2");
      expect(read(OTHER_RULE_OUTPUT)).toContain("OTHER-V2");
      for (const line of NOT_WRITING) expect(second.ended.stdout).not.toContain(line);
    },
    2 * TEST_LIMIT_MS
  );

  test(
    "a fresh folder with a broken rule: no rule file is made, and the compile says so",
    () => {
      write(CONFIG_PATH, targetsConfig(RULE_TARGETS));
      write(RULE_PATH, BROKEN_RULE);
      write(SCOPED_RULE_PATH, SCOPED_RULE);
      write(OTHER_RULE_PATH, otherRule("OTHER-V1"));

      const { result, ended } = compile();

      expect(ended.status).toBe(0);
      expect(result.skipped?.map((source) => `${source.kind} ${source.name}`)).toEqual([
        "rule made-up-rule",
      ]);
      for (const output of RULE_OUTPUTS) expect(read(output)).toBeNull();
      for (const line of NOT_WRITING) expect(ended.stdout).toContain(line);
    },
    TEST_LIMIT_MS
  );

  test(
    "compile --check fails for a rule source that broke after its files were generated",
    () => {
      writeGoodSources();
      compile();
      expect(check().status).toBe(0);

      write(SCOPED_RULE_PATH, BROKEN_RULE);
      const ended = check();

      expect(ended.status).toBe(1);
      expect(ended.stdout).toContain("is STALE");
      expect(ended.stdout).toContain('rule source "scoped-rule" cannot be read');
    },
    2 * TEST_LIMIT_MS
  );

  test(
    "compile --check fails for a broken rule source that never had a generated file",
    () => {
      // Only the target whose outputs do not show it: a path-scoped rule that was never
      // compiled has no file under .claude/rules/ to compare with.
      write(CONFIG_PATH, targetsConfig(["claude-rules"]));
      write(SCOPED_RULE_PATH, BROKEN_RULE);

      const ended = check();

      expect(ended.status).toBe(1);
      expect(ended.stdout).toContain('Target "claude-rules" is STALE');
      expect(ended.stdout).toContain('rule source "scoped-rule" cannot be read');
      expect(read(SCOPED_RULE_OUTPUT)).toBeNull();
    },
    TEST_LIMIT_MS
  );

  test(
    "compile --check says one thing to do: repair the source, then compile",
    () => {
      write(CONFIG_PATH, targetsConfig(["claude-rules"]));
      write(SCOPED_RULE_PATH, BROKEN_RULE);

      const ended = check("claude-rules");

      expect(ended.status).toBe(1);
      expect(ended.stdout).toContain(
        'Stale file: rule source "scoped-rule" cannot be read. Repair that source, then compile.'
      );
      expect(ended.stdout).not.toContain("does not make this target current");
    },
    TEST_LIMIT_MS
  );

  test.each([
    ["claude.md", CLAUDE_MD],
    ["agents.md", AGENTS_MD],
  ])(
    "compile --check --target %s does not call a hand-written file stale for a broken rule",
    (target, output) => {
      // No generated-file banner: the file is the user's own and the compile never writes it.
      const handWritten = "# Made-up notes\n\nWritten by hand.\n";
      write(output, handWritten);
      write(RULE_PATH, BROKEN_RULE);

      const ended = check(target);

      expect(ended.stdout).not.toContain("is STALE");
      expect(ended.status).toBe(0);
      expect(read(output)).toBe(handWritten);
    },
    TEST_LIMIT_MS
  );

  test("every rule source of this repository can be read", async () => {
    const skips: string[] = [];
    const rules = await loadAdaptedRules(REPO, realFs as MinskyCompileFsDeps, (message) =>
      skips.push(message)
    );

    expect(skips).toEqual([]);
    expect(rules.length).toBeGreaterThan(0);
  });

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
    "the result of a session operation names the source and says the rule files were not written",
    async () => {
      write("package.json", JSON.stringify({ name: MINSKY_PACKAGE_NAME }));
      write(CONFIG_PATH, "compile:\n  targets:\n    - claude-rules\n");
      write(RULE_PATH, BROKEN_RULE);

      const outcome = await compileCheckout(root, { limitMs: LIMIT_MS });

      expect(outcome.status).toBe("compiled");
      expect(outcome.skippedSources?.map((source) => source.name)).toEqual(["made-up-rule"]);
      expect(outcome.warning).toContain("made-up-rule");
      expect(outcome.warning).toContain(LEFT_OUT_CONSEQUENCE.rule);
      expect(outcome.warning).toContain("No file generated from rules was written");
      expect(outcome.warning).not.toContain("The files generated from the other sources");
      expect(describeCompileOutcome(outcome)[0]).toBe(`Warning: ${outcome.warning}`);
    },
    TEST_LIMIT_MS
  );
});
