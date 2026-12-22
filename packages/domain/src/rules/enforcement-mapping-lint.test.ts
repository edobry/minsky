/**
 * The rule-to-check list against the ESLint configuration in force and the files on
 * disk. The Claude-hook half is checked in ./enforcement-mapping.test.ts.
 */

import { describe, expect, it } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- the subject is the real committed tree; a fixture could not show the list drifting from it
import { existsSync, readdirSync } from "fs";
import { join, resolve } from "path";
import { ESLint } from "eslint";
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

const RULE_NAMES = new Set(
  // eslint-disable-next-line custom/no-real-fs-in-tests -- real tree, see import note
  readdirSync(join(REPO_ROOT, ".minsky/rules"))
    .filter((f) => f.endsWith(".mdc"))
    .map((f) => f.slice(0, -".mdc".length))
);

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
    expect(registeredCustomRules(configs).length).toBeGreaterThan(20);
  });

  it("agrees with the configuration", () => {
    expect(auditLintList(ENFORCEMENT_MAPPINGS, SET_ASIDE_LINT_RULES, configs)).toEqual([]);
  });

  it("names a listed rule that does not exist", () => {
    const problems = auditLintList(
      [...ENFORCEMENT_MAPPINGS, lintEntry({})],
      SET_ASIDE_LINT_RULES,
      configs
    );
    expect(problems).toEqual(["custom/made-up-rule: listed, but off for every file kind"]);
  });

  it("fails when a listed rule is turned off", () => {
    const problems = auditLintList(
      ENFORCEMENT_MAPPINGS,
      SET_ASIDE_LINT_RULES,
      withRuleOff(configs, SKIPPED_TESTS_RULE)
    );
    expect(problems).toEqual([`${SKIPPED_TESTS_RULE}: listed, but off for every file kind`]);
  });

  it("fails on a wrong severity", () => {
    const problems = auditLintList(
      [lintEntry({ eslintRuleId: SKIPPED_TESTS_RULE, severity: "warn" })],
      [],
      configs
    );
    expect(problems).toContain(
      `${SKIPPED_TESTS_RULE}: listed as warn, but differs on test-ts, test-tsx`
    );
  });

  it("names an active custom rule that was removed from the list", () => {
    const without = ENFORCEMENT_MAPPINGS.filter((m) => m.id !== "no-skipped-tests");
    expect(auditLintList(without, SET_ASIDE_LINT_RULES, configs)).toEqual([
      `${SKIPPED_TESTS_RULE}: neither listed nor set aside`,
    ]);
  });

  it("fails on a set-aside rule that is on", () => {
    const without = ENFORCEMENT_MAPPINGS.filter((m) => m.id !== "no-skipped-tests");
    const aside = [{ eslintRuleId: SKIPPED_TESTS_RULE, reason: "made up" }];
    expect(auditLintList(without, [...SET_ASIDE_LINT_RULES, ...aside], configs)).toEqual([
      `${SKIPPED_TESTS_RULE}: set aside, but it is on`,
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
