/**
 * Types for the rule-to-check list (see ./enforcement-mapping.ts).
 */

export type CheckType =
  | "eslint"
  | "git-hook"
  | "ci-check"
  | "test"
  | "script"
  | "claude-code-hook"
  | "mcp-tool-logic";

interface CheckBase {
  /** Display name. For lint checks it may differ from the ESLint rule id. */
  name: string;
  description: string;
  /** Repo-relative file that implements or configures the check. */
  configPath?: string;
  /**
   * "portable"        — fires regardless of agent harness (git hooks, ESLint, CI, MCP tool logic)
   * "harness-trapped" — only fires when running inside the Claude Code harness
   */
  portability: "portable" | "harness-trapped";
}

export type LintSeverity = "error" | "warn";

export interface LintMechanism extends CheckBase {
  type: "eslint";
  /** The id ESLint itself uses, e.g. "custom/no-jest-patterns". */
  eslintRuleId: string;
  /** Severity wherever the rule is on. Which files it covers is read from ESLint. */
  severity: LintSeverity;
}

export interface OtherMechanism extends CheckBase {
  type: Exclude<CheckType, "eslint">;
}

export type EnforcementMechanism = LintMechanism | OtherMechanism;

/**
 * The agent rules (file names in `.minsky/rules/`, without `.mdc`) whose text the
 * entry's checks enforce or describe, or the reason there is none.
 */
export type RuleBacking =
  | { rules: readonly [string, ...string[]]; none?: never }
  | { none: string; rules?: never };

export interface EnforcementMapping {
  /** Unique entry key. Not necessarily a rule name; see `backs`. */
  id: string;
  backs: RuleBacking;
  mechanisms: EnforcementMechanism[];
}

export interface NonEnforcementHook {
  /** Path as it appears in a settings.json "command" value, e.g. ".claude/hooks/foo.ts". */
  configPath: string;
  /** Why this hook is deliberately excluded from ENFORCEMENT_MAPPINGS. */
  reason: string;
}

/** A custom lint rule deliberately left out of the list. */
export interface SetAsideLintRule {
  eslintRuleId: string;
  reason: string;
}
