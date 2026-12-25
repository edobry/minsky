/**
 * The rule-to-check list against the ESLint configuration in force and the files on
 * disk. The Claude-hook half is checked in ./enforcement-mapping.test.ts.
 */

import { describe, expect, it } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- the subject is the real committed tree; a fixture could not show the list drifting from it
import { existsSync, readdirSync } from "fs";
import { join, resolve } from "path";
import { ESLint } from "eslint";
import eslintConfig from "../../../../eslint.config";
import {
  auditLintList,
  auditReferences,
  FILE_KIND_SAMPLES,
  FILE_KINDS,
  lintCoverage,
  registeredCustomRules,
  withCoverage,
  type LintConfigs,
} from "./enforcement-audit";
import {
  ENFORCEMENT_MAPPINGS,
  getChecksForRule,
  SET_ASIDE_LINT_RULES,
  type EnforcementMapping,
  type LintMechanism,
} from "./enforcement-mapping";

/**
 * Written as a path literal with a slash so scripts/find-related-tests.ts draws a
 * data-read edge from eslint.config.js to this test (mt#4224, same reason as the
 * settings.json constant in ./enforcement-mapping.test.ts).
 */
const ESLINT_CONFIG_RELATIVE_PATH = "./eslint.config.js";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");

const fileExists = (path: string): boolean =>
  // eslint-disable-next-line custom/no-real-fs-in-tests -- real tree, see import note
  existsSync(join(REPO_ROOT, path));

const ruleNamesIn = (dir: string): string[] =>
  // eslint-disable-next-line custom/no-real-fs-in-tests -- real tree, see import note
  readdirSync(join(REPO_ROOT, dir))
    .filter((f) => f.endsWith(".mdc"))
    .map((f) => f.slice(0, -".mdc".length));

// `backs` may name a rule of this repo or one Minsky ships to other projects.
const RULE_NAMES = new Set([
  ...ruleNamesIn(".minsky/rules"),
  ...ruleNamesIn("packages/domain/src/rules/corpus"),
]);

// Loading the configuration is the slow part, so it happens once for the file.
const eslint = new ESLint({
  cwd: REPO_ROOT,
  overrideConfigFile: join(REPO_ROOT, ESLINT_CONFIG_RELATIVE_PATH),
});
const configs = Object.fromEntries(
  await Promise.all(
    FILE_KINDS.map(
      async (kind) => [kind, await eslint.calculateConfigForFile(FILE_KIND_SAMPLES[kind])] as const
    )
  )
) as LintConfigs;

const SKIPPED_TESTS_RULE = "custom/no-skipped-tests";

const audit = (
  mappings: EnforcementMapping[],
  setAside = SET_ASIDE_LINT_RULES,
  resolved = configs,
  blocks: readonly unknown[] = eslintConfig
) => auditLintList(mappings, setAside, resolved, blocks);

function lintEntry(overrides: Partial<LintMechanism>): EnforcementMapping {
  return {
    id: "made-up",
    backs: { rules: ["testing-standards"] },
    mechanisms: [
      {
        type: "eslint",
        name: "custom/made-up-rule",
        eslintRuleId: "custom/made-up-rule",
        severity: "error",
        description: "made up",
        portability: "portable",
        ...overrides,
      },
    ],
  };
}

function withRuleOff(source: LintConfigs, ruleId: string): LintConfigs {
  return Object.fromEntries(
    FILE_KINDS.map((kind) => [
      kind,
      { ...source[kind], rules: { ...source[kind].rules, [ruleId]: "off" } },
    ])
  ) as LintConfigs;
}

describe("lint list against the ESLint configuration in force", () => {
  it("resolves every sample file, and the samples are real", () => {
    for (const kind of FILE_KINDS) {
      expect(fileExists(FILE_KIND_SAMPLES[kind])).toBe(true);
      expect(Object.keys(configs[kind].rules ?? {}).length).toBeGreaterThan(0);
    }
    expect(registeredCustomRules(eslintConfig).length).toBeGreaterThan(20);
  });

  it("agrees with the configuration", () => {
    expect(audit(ENFORCEMENT_MAPPINGS)).toEqual([]);
  });

  it("names a listed rule that does not exist", () => {
    expect(audit([...ENFORCEMENT_MAPPINGS, lintEntry({})])).toEqual([
      "custom/made-up-rule: listed, but off for every file kind",
    ]);
  });

  it("fails when a listed rule is turned off", () => {
    const off = withRuleOff(configs, SKIPPED_TESTS_RULE);
    expect(audit(ENFORCEMENT_MAPPINGS, SET_ASIDE_LINT_RULES, off)).toEqual([
      `${SKIPPED_TESTS_RULE}: listed, but off for every file kind`,
    ]);
  });

  it("fails on a wrong severity", () => {
    const wrong = lintEntry({ eslintRuleId: SKIPPED_TESTS_RULE, severity: "warn" });
    expect(audit([wrong], [])).toContain(
      `${SKIPPED_TESTS_RULE}: listed as warn, but differs on test-ts, test-tsx`
    );
  });

  it("finds a rule registered only for a folder no sample sits in", () => {
    const block = {
      files: ["unsampled/**"],
      plugins: { custom: { rules: { "only-elsewhere": {} } } },
      rules: { "custom/only-elsewhere": "error" },
    };
    const blocks = [...eslintConfig, block];
    expect(audit(ENFORCEMENT_MAPPINGS, SET_ASIDE_LINT_RULES, configs, blocks)).toEqual([
      "custom/only-elsewhere: neither listed nor set aside",
    ]);
  });

  const withoutSkippedTests = ENFORCEMENT_MAPPINGS.filter((m) => m.id !== "no-skipped-tests");
  const asideWith = (reason: string) => [
    ...SET_ASIDE_LINT_RULES,
    { eslintRuleId: SKIPPED_TESTS_RULE, reason },
  ];

  it("names an active custom rule that was removed from the list", () => {
    expect(audit(withoutSkippedTests)).toEqual([
      `${SKIPPED_TESTS_RULE}: neither listed nor set aside`,
    ]);
  });

  it("accepts an active rule set aside with a reason", () => {
    expect(audit(withoutSkippedTests, asideWith("made up"))).toEqual([]);
  });

  it("rejects a set-aside rule with a blank reason", () => {
    expect(audit(withoutSkippedTests, asideWith(" "))).toEqual([
      `${SKIPPED_TESTS_RULE}: set aside without a reason`,
    ]);
  });
});

describe("coverage by file kind", () => {
  it("shows which .tsx files a rule misses", () => {
    expect(lintCoverage(configs, "prettier/prettier")).toMatchObject({ ts: "error", tsx: "off" });
    expect(lintCoverage(configs, "custom/no-raw-console")).toMatchObject({ tsx: "error" });
  });

  it("answers which checks back a rule and what each covers", () => {
    const found = withCoverage(getChecksForRule("testing-standards"), configs);
    const skipped = found.find((f) => f.check.name === SKIPPED_TESTS_RULE);
    expect(skipped?.coverage).toMatchObject({ "test-ts": "error", "test-tsx": "error", ts: "off" });
    expect(found.find((f) => f.check.name === "CI: test")?.coverage).toBeNull();
  });
});

describe("rules and files the list points at", () => {
  it("all exist", () => {
    expect(auditReferences(ENFORCEMENT_MAPPINGS, RULE_NAMES, fileExists)).toEqual([]);
  });

  it("fails on a missing file, an unknown rule and a blank reason", () => {
    const bad: EnforcementMapping[] = [
      lintEntry({ configPath: "src/domain/configuration/guard.ts" }),
      { id: "unknown", backs: { rules: ["no-such-rule"] }, mechanisms: [] },
      { id: "blank", backs: { none: " " }, mechanisms: [] },
    ];
    expect(auditReferences(bad, RULE_NAMES, fileExists)).toEqual([
      "made-up: missing file src/domain/configuration/guard.ts",
      "unknown: no rule named no-such-rule",
      "blank: backs no rule and gives no reason",
    ]);
  });
});

describe("checks behind the rules Minsky ships", () => {
  const paths = (rule: string) => getChecksForRule(rule).map((c) => c.configPath);

  it("links the session workflow rule to the three guards behind it", () => {
    expect(paths("minsky-session-workflow").sort()).toEqual([
      ".claude/hooks/require-review-before-merge.ts",
      ".claude/hooks/require-session-for-main-workspace-edits.ts",
      ".claude/hooks/tasks-status-set-guard.ts",
    ]);
  });

  it("links the rule-selection rule to the generated-file guard", () => {
    expect(paths("minsky-rule-selection")).toEqual([".claude/hooks/check-generated-file-edit.ts"]);
  });

  it("says what a partial check does not cover", () => {
    const gaps = getChecksForRule("minsky-session-workflow").map((c) => c.notCovered ?? "");
    expect(gaps.join(" ")).toContain("DONE from IN-REVIEW or READY");
    expect(gaps.join(" ")).toContain("not only an approval");
    // Both hooks see only their MCP tool (mt#6067).
    expect(gaps.join(" ")).toContain("merges run with the minsky command line");
    expect(gaps.join(" ")).toContain("status changes made with the minsky command line");
  });

  it("follows the text of the rules it names", () => {
    const lint = (rule: string) => getChecksForRule(rule).map((c) => c.name);
    // code-style states the limit; the other two no longer mention these bans (mt#6067).
    expect(lint("code-style")).toContain("max-lines");
    expect(lint("bun-test-patterns")).not.toContain("custom/no-cli-execution-in-tests");
    expect(lint("test-infrastructure")).not.toContain("custom/no-jest-patterns");
  });

  it("gives every Claude hook behind a rule a plain sentence a stranger can read", () => {
    const hooks = ENFORCEMENT_MAPPINGS.filter((m) => m.backs.rules)
      .flatMap((m) => m.mechanisms)
      .filter((c) => c.type === "claude-code-hook");
    expect(hooks.filter((c) => !c.enforces).map((c) => c.name)).toEqual([]);
    for (const hook of hooks) {
      expect(`${hook.enforces} ${hook.notCovered ?? ""}`).not.toMatch(/mt#|mem#|ADR-/);
    }
  });
});
