/**
 * Reads lint coverage out of the ESLint configuration in force, and finds where the
 * rule-to-check list disagrees with it or with the files on disk.
 *
 * Nothing here loads ESLint. A caller resolves one configuration per file kind
 * (`ESLint.calculateConfigForFile` on `FILE_KIND_SAMPLES`) and passes the results in.
 */

import type {
  EnforcementMapping,
  EnforcementMechanism,
  LintSeverity,
  SetAsideLintRule,
} from "./enforcement-types";

/**
 * One tracked file per kind. A rule scoped to particular directories is reported
 * for a kind only when that kind's sample sits inside them, so "on for ts" means
 * "on for this .ts file", not for every .ts file.
 */
export const FILE_KIND_SAMPLES = {
  ts: "src/adapters/shared/commands/session/pr-create-command.ts",
  "test-ts": "src/adapters/shared/commands/session/pr-create-command.test.ts",
  tsx: "src/cockpit/web/widgets/Agents.tsx",
  "test-tsx": "src/cockpit/web/components/ConversationDisclosure.test.tsx",
  hook: ".minsky/hooks/check-branch-fresh.ts",
  cockpit: "src/cockpit/db-providers.ts",
} as const;

export type FileKind = keyof typeof FILE_KIND_SAMPLES;

export const FILE_KINDS = Object.keys(FILE_KIND_SAMPLES) as FileKind[];

/** The parts of a resolved ESLint flat config that are read here. */
export interface ResolvedLintConfig {
  rules?: Record<string, unknown>;
  plugins?: Record<string, unknown>;
}

export type LintConfigs = Record<FileKind, ResolvedLintConfig>;

export type LintCoverage = Record<FileKind, LintSeverity | "off">;

function severityOf(setting: unknown): LintSeverity | "off" {
  const level: unknown = Array.isArray(setting) ? setting[0] : setting;
  if (level === 2 || level === "error") return "error";
  if (level === 1 || level === "warn") return "warn";
  return "off";
}

export function lintCoverage(configs: LintConfigs, eslintRuleId: string): LintCoverage {
  return Object.fromEntries(
    FILE_KINDS.map((kind) => [kind, severityOf(configs[kind].rules?.[eslintRuleId])])
  ) as LintCoverage;
}

/**
 * Attach coverage to checks, e.g. those from `getChecksForRule(rule)`. Coverage is
 * null for checks that are not lint rules.
 */
export function withCoverage(
  checks: EnforcementMechanism[],
  configs: LintConfigs
): { check: EnforcementMechanism; coverage: LintCoverage | null }[] {
  return checks.map((check) => ({
    check,
    coverage: check.type === "eslint" ? lintCoverage(configs, check.eslintRuleId) : null,
  }));
}

/** Ids of every `custom/*` rule registered in any of the configurations, on or off. */
export function registeredCustomRules(configs: LintConfigs): string[] {
  const ids = new Set<string>();
  for (const kind of FILE_KINDS) {
    const plugin = configs[kind].plugins?.["custom"] as { rules?: object } | undefined;
    for (const rule of Object.keys(plugin?.rules ?? {})) ids.add(`custom/${rule}`);
  }
  return [...ids].sort();
}

/** Disagreements between the listed lint checks and the configuration. */
export function auditLintList(
  mappings: EnforcementMapping[],
  setAside: SetAsideLintRule[],
  configs: LintConfigs
): string[] {
  const problems: string[] = [];
  const listed = new Set<string>();

  for (const check of mappings.flatMap((m) => m.mechanisms)) {
    if (check.type !== "eslint") continue;
    listed.add(check.eslintRuleId);
    const coverage = lintCoverage(configs, check.eslintRuleId);
    const on = FILE_KINDS.filter((kind) => coverage[kind] !== "off");
    if (on.length === 0) {
      problems.push(`${check.eslintRuleId}: listed, but off for every file kind`);
    }
    const wrong = on.filter((kind) => coverage[kind] !== check.severity);
    if (wrong.length > 0) {
      problems.push(
        `${check.eslintRuleId}: listed as ${check.severity}, but differs on ${wrong.join(", ")}`
      );
    }
  }

  const registered = registeredCustomRules(configs);
  const aside = new Set(setAside.map((s) => s.eslintRuleId));
  for (const id of registered) {
    if (!listed.has(id) && !aside.has(id)) {
      problems.push(`${id}: neither listed nor set aside`);
    }
  }
  for (const { eslintRuleId, reason } of setAside) {
    if (!reason.trim()) problems.push(`${eslintRuleId}: set aside without a reason`);
    if (listed.has(eslintRuleId)) problems.push(`${eslintRuleId}: both listed and set aside`);
    if (!registered.includes(eslintRuleId)) {
      problems.push(`${eslintRuleId}: set aside, but no such rule is registered`);
    }
    const coverage = lintCoverage(configs, eslintRuleId);
    if (FILE_KINDS.some((kind) => coverage[kind] !== "off")) {
      problems.push(`${eslintRuleId}: set aside, but it is on`);
    }
  }

  return problems;
}

/** Entries that name a missing file, an unknown rule, or no rule without saying why. */
export function auditReferences(
  mappings: EnforcementMapping[],
  ruleNames: ReadonlySet<string>,
  fileExists: (repoRelativePath: string) => boolean
): string[] {
  const problems: string[] = [];
  for (const { id, backs, mechanisms } of mappings) {
    if (backs.rules) {
      for (const rule of backs.rules) {
        if (!ruleNames.has(rule)) problems.push(`${id}: no rule named ${rule}`);
      }
    } else if (!backs.none?.trim()) {
      problems.push(`${id}: backs no rule and gives no reason`);
    }
    for (const { configPath } of mechanisms) {
      if (configPath && !fileExists(configPath)) {
        problems.push(`${id}: missing file ${configPath}`);
      }
    }
  }
  return problems;
}
