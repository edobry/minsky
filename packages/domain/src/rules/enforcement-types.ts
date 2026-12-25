/**
 * Types for the rule-to-check list (see ./enforcement-mapping.ts).
 */

type CheckType =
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
  /**
   * Plain words for what the check does, completing "a check that ...". Shown to
   * people who have never seen this repository; set on every Claude hook that
   * backs a rule. No task numbers or internal guard ids.
   */
  enforces?: string;
  /** Plain words for what the check lets through. Set only when it covers part of a rule. */
  notCovered?: string;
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

interface OtherMechanism extends CheckBase {
  type: Exclude<CheckType, "eslint">;
  /**
   * For a Claude hook that is not a settings command of its own but one guard of a
   * guard dispatcher: the guard's name in the dispatcher's table. `configPath` is
   * then the dispatcher's script. Whether the table names the guard is read from
   * the table (./guard-tables.ts), never written here.
   */
  dispatcherGuard?: string;
  /**
   * For a git hook that is one step of the pre-commit pipeline: the name the
   * pipeline gives the step. `configPath` is then the pipeline's file.
   */
  pipelineStep?: string;
}

export type EnforcementMechanism = LintMechanism | OtherMechanism;

/**
 * The agent rules (file names in `.minsky/rules/`, or in the shipped set at
 * `./corpus/`, without `.mdc`) the entry backs,
 * or the reason it backs none. An entry backs a rule only if the rule's own text
 * tells an agent to do, or not do, the thing the check enforces; being listed or
 * described in the guard index (`hook-files`) is not enough.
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

/** A custom lint rule deliberately left out of the list, on or off. */
export interface SetAsideLintRule {
  eslintRuleId: string;
  reason: string;
}
