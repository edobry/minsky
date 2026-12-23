import { describe, expect, test } from "bun:test";
import { FILE_KINDS, type LintConfigs } from "./enforcement-audit";
import { getEnforcement } from "./enforcement-mapping";
import { bundleStatus, RULE_BUNDLES, type BundleClient } from "./rule-bundles";
import { buildContent, DEFAULT_AGENTS_MD_SECTIONS } from "../compile/targets/agents-md";
import { buildClaudeRulesContent } from "../compile/targets/claude-rules";
import type { Rule } from "./types";

const PRESERVE = "preserve-active-tests";
const CANONICAL = "edit-canonical-source";
const BATCH = "batch-owner-lookups";
const NOT_INSTALLED = "not installed";
const GUARD = ".claude/hooks/check-generated-file-edit.ts";

const registered = (event: string, command: string) => ({
  hooks: { [event]: [{ matcher: "Edit", hooks: [{ type: "command", command }] }] },
});
const GUARDED = registered("PreToolUse", `$CLAUDE_PROJECT_DIR/${GUARD}`);

/** The skipped-test rule, on for exactly the named file kinds. */
const lint = (...on: string[]) =>
  Object.fromEntries(
    FILE_KINDS.map((kind) => [
      kind,
      { rules: { "custom/no-skipped-tests": on.includes(kind) ? [2] : [0] } },
    ])
  ) as unknown as LintConfigs;

function status(
  id: string,
  {
    client = "claude" as BundleClient,
    claudeSettings = [] as unknown[],
    lintConfigs = undefined as LintConfigs | undefined,
    ruleBodies = {} as Record<string, string>,
    compiled = {} as Record<string, string>,
  } = {}
) {
  const found = bundleStatus({
    settings: { claudeSettings, lintConfigs },
    ruleBodies,
    compiled,
  }).find((s) => s.id === id && s.client === client);
  if (!found) throw new Error(`no status for ${id}`);
  return found;
}

const states = (...args: Parameters<typeof status>) => status(...args).checks.map((c) => c.state);

describe("rule bundles", () => {
  test("are three, and name checks that are on the list", () => {
    expect(RULE_BUNDLES.map((b) => b.id)).toEqual([PRESERVE, CANONICAL, BATCH]);
    for (const bundle of RULE_BUNDLES) {
      for (const { entry } of bundle.checks) {
        const backed = getEnforcement(entry)?.backs.rules ?? [];
        expect(
          backed.filter((rule) => (bundle.rules as readonly string[]).includes(rule))
        ).not.toEqual([]);
      }
    }
  });

  test("are plain data, so listing them runs nothing of theirs", () => {
    expect(JSON.parse(JSON.stringify(RULE_BUNDLES))).toEqual(RULE_BUNDLES);
  });
});

describe("Claude hook checks", () => {
  test("a registered guard that covers part of the rule is partial, and says it did not run", () => {
    const [check] = status(CANONICAL, { claudeSettings: [GUARDED] }).checks;
    expect(check?.state).toBe("partial");
    expect(check?.misses).toEqual(["edits made by shell commands are not checked"]);
    expect(check?.detail).toContain("does not show that it has run");
  });

  test("is found in any of the settings files supplied", () => {
    expect(states(CANONICAL, { claudeSettings: [{}, GUARDED] })).toEqual(["partial"]);
  });

  test("is not installed without a registration", () => {
    expect(states(CANONICAL, { claudeSettings: [{ hooks: {} }] })).toEqual([NOT_INSTALLED]);
    // A guidance or hook file being there changes nothing.
    expect(states(CANONICAL, { compiled: { [GUARD]: "guard source" } })).toEqual([NOT_INSTALLED]);
  });

  test("is not installed when registered on the wrong event or all hooks are off", () => {
    const late = registered("PostToolUse", `$CLAUDE_PROJECT_DIR/${GUARD}`);
    expect(states(CANONICAL, { claudeSettings: [late] })).toEqual([NOT_INSTALLED]);
    const off = [GUARDED, { disableAllHooks: true }];
    expect(states(CANONICAL, { claudeSettings: off })).toEqual([NOT_INSTALLED]);
  });

  test.each([
    ['{"hooks":{"PreToolUse":{}}}'],
    ['{"hooks":{"PreToolUse":[null]}}'],
    ['{"hooks":{"PreToolUse":[{"hooks":{}}]}}'],
    ['{"hooks":{"PreToolUse":[{"hooks":[null]}]}}'],
    ['{"hooks":[]}'],
    ["null"],
    ['"hooks"'],
  ])("reads %s as nothing registered, without throwing", (content) => {
    expect(states(CANONICAL, { claudeSettings: [JSON.parse(content)] })).toEqual([NOT_INSTALLED]);
    expect(states(CANONICAL, { claudeSettings: [JSON.parse(content), GUARDED] })).toEqual([
      "partial",
    ]);
  });

  test("is not installed for Codex whatever Claude's settings say", () => {
    const codex = { client: "codex" as const, claudeSettings: [GUARDED] };
    expect(states(CANONICAL, codex)).toEqual([NOT_INSTALLED]);
  });
});

describe("lint checks", () => {
  test("are not checked without a lint configuration", () => {
    expect(states(PRESERVE)).toEqual(["not checked"]);
  });

  test("are active when on for both kinds of test file", () => {
    expect(states(PRESERVE, { lintConfigs: lint("test-ts", "test-tsx") })).toEqual(["active"]);
  });

  test("name the file kinds they miss", () => {
    const [check] = status(PRESERVE, { lintConfigs: lint("test-ts") }).checks;
    expect(check).toMatchObject({ state: "partial", misses: ["test-tsx"] });
  });

  test("are not reported as active when turned off", () => {
    expect(states(PRESERVE, { lintConfigs: lint() })).toEqual([NOT_INSTALLED]);
  });
});

describe("the database bundle's lint checks", () => {
  const on = Object.fromEntries(
    FILE_KINDS.map((kind) => [
      kind,
      {
        rules: {
          "custom/no-db-call-in-loop": [2],
          "custom/no-unguarded-bulk-upsert": [2],
        },
      },
    ])
  ) as unknown as LintConfigs;

  test("cover part of the rule even when switched on, and say what they miss", () => {
    for (const client of ["claude", "codex"] as const) {
      const { checks } = status(BATCH, { client, lintConfigs: on });
      expect(checks.map((c) => [c.entry, c.state])).toEqual([
        ["db-call-in-loop", "partial"],
        ["unguarded-bulk-upsert", "partial"],
      ]);
      for (const check of checks) expect(check.misses.join()).toContain("scripts/");
    }
  });
});

describe("guidance delivery", () => {
  const rule: Rule = {
    id: "testing-standards",
    format: "minsky",
    path: ".minsky/rules/testing-standards.mdc",
    name: "Testing Standards",
    content: "# Testing Standards\n\nKeep tests active.",
    globs: ["**/*.test.ts"],
    alwaysApply: false,
  };
  const ruleBodies = { [rule.id]: rule.content };

  test("names the compiled file that carries each rule", () => {
    const { files } = buildClaudeRulesContent([rule], ".claude/rules");
    const compiled = Object.fromEntries(files.map((f) => [f.path, f.content]));
    const found = status(PRESERVE, { ruleBodies, compiled }).guidance;
    expect(found[0]).toEqual({
      kind: "rule",
      name: rule.id,
      file: ".claude/rules/testing-standards.md",
    });
    expect(found.slice(1).map((g) => g.file)).toEqual([null, null]);
  });

  test("delivers a path-scoped rule to Claude by its file, and not to Codex", () => {
    const scoped: Rule = {
      ...rule,
      id: "efficient-database-queries",
      globs: ["packages/domain/src/**"],
    };
    const { files } = buildClaudeRulesContent([scoped], ".claude/rules");
    const input = {
      ruleBodies: { [scoped.id]: scoped.content },
      compiled: Object.fromEntries(files.map((f) => [f.path, f.content])),
    };
    expect(status(BATCH, input).guidance[0]?.file).toBe(
      ".claude/rules/efficient-database-queries.md"
    );
    expect(status(BATCH, { ...input, client: "codex" }).guidance[0]?.file).toBeNull();
  });

  test("reads Codex guidance from AGENTS.md, and reports a rule that is not in it", () => {
    const always = { ...rule, alwaysApply: true, globs: undefined };
    const agents = buildContent([always], DEFAULT_AGENTS_MD_SECTIONS).content;
    const codex = { client: "codex" as const, ruleBodies };
    expect(
      status(PRESERVE, { ...codex, compiled: { "AGENTS.md": agents } }).guidance[0]?.file
    ).toBe("AGENTS.md");
    const without = { "AGENTS.md": "# Project Instructions" };
    expect(status(PRESERVE, { ...codex, compiled: without }).guidance[0]?.file).toBeNull();
  });
});
