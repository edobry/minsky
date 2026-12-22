/**
 * The lint half of the rule-to-check list. Tested against the ESLint configuration
 * in force by ./enforcement-mapping-lint.test.ts.
 */

import type {
  EnforcementMapping,
  LintMechanism,
  LintSeverity,
  RuleBacking,
  SetAsideLintRule,
} from "./enforcement-types";

const ESLINT_CONFIG = "eslint.config.js";

/** One of this repo's own rules, implemented in eslint-rules/. */
function custom(rule: string, severity: LintSeverity, description: string): LintMechanism {
  return {
    type: "eslint",
    name: `custom/${rule}`,
    eslintRuleId: `custom/${rule}`,
    severity,
    description,
    configPath: `eslint-rules/${rule}.js`,
    portability: "portable",
  };
}

function entry(id: string, backs: RuleBacking, ...mechanisms: LintMechanism[]): EnforcementMapping {
  return { id, backs, mechanisms };
}

const DI_RULES: RuleBacking = { rules: ["key-architecture"] };
const CUSTOM_RULE_DOC: RuleBacking = { rules: ["eslint-custom-rules"] };

export const LINT_MAPPINGS: EnforcementMapping[] = [
  entry(
    "underscore-prefix-naming",
    { none: "no rule file states anything about underscore prefixes" },
    custom(
      "no-underscore-prefix-mismatch",
      "error",
      "Errors on declaration/usage mismatches caused by an underscore prefix"
    )
  ),
  entry(
    "ensure-ascii-code-symbols",
    { rules: ["ensure-ascii-code-symbols"] },
    custom("no-non-ascii-identifiers", "error", "Errors on non-ASCII characters in identifiers")
  ),
  entry(
    "bun-test-patterns",
    { rules: ["bun-test-patterns"] },
    custom("no-jest-patterns", "error", "Errors on Jest imports and API usage"),
    custom(
      "no-unreliable-factory-mocks",
      "warn",
      "Warns on async factory mock patterns that can race"
    )
  ),
  entry(
    "no-spy-patching",
    { rules: ["testing-standards", "bun-test-patterns"] },
    custom("no-spy-patching", "error", "Errors on spyOn-style in-place collaborator patching")
  ),
  entry(
    "no-skipped-tests",
    { rules: ["testing-standards", "testing-boundaries", "tests"] },
    custom("no-skipped-tests", "error", "Errors on skipped and todo tests")
  ),
  entry(
    "testing-boundaries",
    { rules: ["testing-boundaries"] },
    custom(
      "no-real-fs-in-tests",
      "warn",
      "Warns on real filesystem operations and related patterns in test files"
    )
  ),
  entry(
    "test-infrastructure",
    { rules: ["test-infrastructure", "bun-test-patterns"] },
    custom(
      "no-global-module-mocks",
      "error",
      "Errors on mock.module() calls; only tests/setup.ts is exempt"
    )
  ),
  entry(
    "no-cli-execution-in-tests",
    { rules: ["testing-boundaries", "bun-test-patterns"] },
    custom(
      "no-cli-execution-in-tests",
      "warn",
      "Warns when test files execute the CLI instead of calling domain functions"
    )
  ),
  entry(
    "unwaited-async-factory",
    { none: "no rule file states that async factories must be awaited" },
    custom(
      "no-unwaited-async-factory",
      "error",
      "Errors when a listed async factory (createSessionProvider) is called without await"
    )
  ),
  entry(
    "constants-management",
    { rules: ["constants-management"] },
    custom(
      "no-magic-string-duplication",
      "warn",
      "Warns when a string of 15+ characters appears 3+ times in one file"
    )
  ),
  entry(
    "bun_over_node",
    { rules: ["bun_over_node"] },
    {
      type: "eslint",
      name: "no-restricted-imports",
      eslintRuleId: "no-restricted-imports",
      severity: "error",
      description:
        "Errors on imports of node:child_process (use Bun APIs), of the retired v1 MCP SDK, and of local files with an explicit extension",
      configPath: ESLINT_CONFIG,
      portability: "portable",
    }
  ),
  entry(
    "code-formatting",
    { rules: ["code-style"] },
    {
      type: "eslint",
      name: "prettier/prettier",
      eslintRuleId: "prettier/prettier",
      severity: "error",
      description:
        "Errors on formatting that differs from the project Prettier config. CI turns this rule off and runs format:check instead",
      configPath: ESLINT_CONFIG,
      portability: "portable",
    }
  ),
  entry(
    "test-colocation",
    { rules: ["testing-standards"] },
    custom("no-tests-directories", "warn", "Warns on test files inside __tests__ directories")
  ),
  entry(
    "git-safety",
    { rules: ["git-safety", "key-architecture"] },
    custom("no-unsafe-git-exec", "error", "Errors on git commands run without timeout handling")
  ),
  entry(
    "direct-service-construction",
    DI_RULES,
    custom(
      "no-direct-service-construction",
      "error",
      "Errors on constructing domain services in the adapter layer, and on `x ?? createX()` fallbacks"
    )
  ),
  entry(
    "domain-singleton",
    DI_RULES,
    custom("no-domain-singleton", "error", "Errors on exported singletons in domain code")
  ),
  entry(
    "require-injectable",
    DI_RULES,
    custom(
      "require-injectable",
      "error",
      "Errors on domain Service/Storage/Adapter classes without @injectable()"
    )
  ),
  entry(
    "from-params-in-adapters",
    DI_RULES,
    custom("no-from-params-in-adapters", "error", "Errors on *FromParams imports in adapters")
  ),
  entry(
    "ignored-command-context",
    DI_RULES,
    custom(
      "no-ignored-command-context",
      "error",
      "Errors when a command needing injected dependencies ignores its context"
    )
  ),
  entry(
    "singleton-reach-in",
    DI_RULES,
    custom(
      "no-singleton-reach-in",
      "warn",
      "Warns on reaching for a provider singleton outside composition roots"
    )
  ),
  entry(
    "escape-deploy-context",
    { rules: ["code-style"] },
    custom(
      "no-escape-deploy-context",
      "error",
      "Errors on relative imports that leave a separately deployed package"
    )
  ),
  entry(
    "excessive-as-unknown",
    { none: "no rule file states anything about `as unknown` assertions" },
    custom("no-excessive-as-unknown", "warn", "Warns on excessive `as unknown` assertions")
  ),
  entry(
    "cockpit-web-node-imports",
    { none: "no rule file states that cockpit web code must avoid Node-only imports" },
    custom(
      "no-node-import-in-cockpit-web",
      "error",
      "Errors on value imports of Node-only modules from cockpit web files"
    )
  ),
  entry(
    "cockpit-raw-colors",
    { none: "no rule file states the cockpit color tokens; see docs/design-system.md" },
    custom("no-raw-colors-in-cockpit", "error", "Errors on raw color values in cockpit web files")
  ),
  entry(
    "raw-console",
    { none: "no rule file requires the structured logger over console" },
    custom("no-raw-console", "error", "Errors on console.* outside the exempt paths")
  ),
  entry(
    "unsafe-string-truncation",
    { none: "no rule file states anything about surrogate-safe truncation" },
    custom(
      "no-unsafe-string-truncation",
      "warn",
      "Warns on slice/substring truncation that can split surrogate pairs"
    )
  ),
  entry(
    "validation-error-in-execute",
    { none: "no rule file states it; the decision is ADR-004" },
    custom(
      "no-validation-error-in-execute",
      "error",
      "Errors on throwing ValidationError inside execute()"
    )
  ),
  entry(
    "unregistered-minsky-env-var",
    CUSTOM_RULE_DOC,
    custom("no-unregistered-minsky-env-var", "error", "Errors on unregistered MINSKY_* env vars")
  ),
  entry(
    "loggable-error-summary",
    { rules: ["eslint-custom-rules", "code-style"] },
    custom(
      "prefer-loggable-error-summary",
      "error",
      "Errors on logging a caught error as bare err.message, which drops its cause"
    )
  ),
  entry(
    "hand-rolled-command-params",
    CUSTOM_RULE_DOC,
    custom(
      "no-hand-rolled-command-params",
      "error",
      "Errors on command handlers that hand-roll their param types"
    )
  ),
  entry(
    "entity-id-param-drift",
    CUSTOM_RULE_DOC,
    custom(
      "no-entity-id-param-drift",
      "error",
      "Errors on a params map declaring an alias entity-id name without the canonical one"
    )
  ),
  entry(
    "hook-domain-bootstrap",
    CUSTOM_RULE_DOC,
    custom(
      "require-hook-domain-bootstrap",
      "error",
      "Errors on an entry point that reaches persistence without bootstrapping the domain"
    )
  ),
  entry(
    "guard-outcome-in-fire-log",
    CUSTOM_RULE_DOC,
    custom(
      "require-guard-outcome-in-fire-log",
      "error",
      "Errors on a hook that writes fire-log records and never sets guardOutcome"
    )
  ),
  entry(
    "registered-cockpit-loop",
    CUSTOM_RULE_DOC,
    custom(
      "require-registered-cockpit-loop",
      "error",
      "Errors on a cockpit daemon loop not registered with sweep liveness"
    )
  ),
];

export const SET_ASIDE_LINT_RULES: SetAsideLintRule[] = [
  {
    eslintRuleId: "custom/no-silent-catch",
    reason: "registered off until the existing violations are cleaned up (mt#3312)",
  },
  {
    eslintRuleId: "custom/require-subprocess-network-timeout",
    reason: "registered off until the existing violations are cleaned up (mt#3313)",
  },
];
