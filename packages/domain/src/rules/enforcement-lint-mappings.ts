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
function custom(
  rule: string,
  severity: LintSeverity,
  description: string,
  notCovered?: string
): LintMechanism {
  return {
    type: "eslint",
    name: `custom/${rule}`,
    eslintRuleId: `custom/${rule}`,
    severity,
    description,
    ...(notCovered ? { notCovered } : {}),
    configPath: `eslint-rules/${rule}.js`,
    portability: "portable",
  };
}

function entry(id: string, backs: RuleBacking, ...mechanisms: LintMechanism[]): EnforcementMapping {
  return { id, backs, mechanisms };
}

const CUSTOM_RULE_DOC: RuleBacking = { rules: ["eslint-custom-rules"] };

/** Backing for a dependency-injection rule that no rule file states. */
function onlyIn(record: string): RuleBacking {
  return { none: `no rule file states it; the decision record is ${record}` };
}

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
    "no-jest-patterns",
    { rules: ["bun-test-patterns"] },
    custom("no-jest-patterns", "error", "Errors on Jest imports and API usage in test files")
  ),
  entry(
    "bun-test-patterns",
    { rules: ["bun-test-patterns"] },
    custom(
      "no-unreliable-factory-mocks",
      "warn",
      "Warns on async factory mock patterns in test files that can race"
    )
  ),
  entry(
    "no-spy-patching",
    { rules: ["testing-standards", "bun-test-patterns"] },
    custom(
      "no-spy-patching",
      "error",
      "In test files, errors on spyOn, and on a spy with no paired restore"
    )
  ),
  entry(
    "no-skipped-tests",
    { rules: ["testing-standards", "testing-boundaries", "tests"] },
    custom(
      "no-skipped-tests",
      "error",
      "Errors on .skip() and .todo() in *.test.* and *.spec.* files"
    )
  ),
  entry(
    "no-real-time-verdict",
    { rules: ["testing-standards", "eslint-custom-rules"] },
    custom(
      "no-real-time-verdict",
      "error",
      "In *.test.* and *.spec.* files, errors on a lower bound on a count or an expected call after a fixed real wait, on a connection cut after one, and on real elapsed time limited to under a second",
      "a short limit handed to the code under test, a wait in another file, and an exact claim after a fixed wait"
    )
  ),
  entry(
    "testing-boundaries",
    { rules: ["testing-boundaries"] },
    custom(
      "no-real-fs-in-tests",
      "warn",
      "In test files, warns on real filesystem imports and operations, timestamp and counter patterns and dynamic imports"
    )
  ),
  entry(
    "test-infrastructure",
    { rules: ["test-infrastructure", "bun-test-patterns"] },
    custom(
      "no-global-module-mocks",
      "error",
      "In test files, errors on mock.module() and mockModule(); tests/setup.ts is exempt"
    )
  ),
  entry(
    "no-cli-execution-in-tests",
    { rules: ["testing-boundaries"] },
    custom(
      "no-cli-execution-in-tests",
      "warn",
      "In test files, warns on running cli.ts or `bun run` instead of calling domain functions"
    )
  ),
  entry(
    "unwaited-async-factory",
    { none: "no rule file states that async factories must be awaited" },
    custom(
      "no-unwaited-async-factory",
      "error",
      "Errors when a listed async factory (createSessionProvider) is called without await or a .then chain"
    )
  ),
  entry(
    "constants-management",
    { rules: ["constants-management"] },
    custom(
      "no-magic-string-duplication",
      "warn",
      "In test files, warns when a string of more than 15 characters appears 3+ times"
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
    "file-size",
    { rules: ["code-style"] },
    {
      type: "eslint",
      name: "max-lines",
      eslintRuleId: "max-lines",
      severity: "error",
      description:
        "Errors on files of more than 1500 lines, not counting blank ones, nor comments in .ts and .js files. The configured warnings at 400 (800 for TSX) never show, because the error setting for the same files replaces them",
      configPath: ESLINT_CONFIG,
      portability: "portable",
    }
  ),
  entry(
    "test-colocation",
    { rules: ["testing-standards"] },
    custom("no-tests-directories", "warn", "Warns on any linted file inside a __tests__ directory")
  ),
  entry(
    "git-exec-timeouts",
    { none: "git-safety only says this lint rule exists; no rule file asks for git timeouts" },
    custom(
      "no-unsafe-git-exec",
      "error",
      "Errors on git commands run through a plain exec call with no timeout handling, test files included"
    )
  ),
  entry(
    "direct-service-construction",
    onlyIn("ADR-026"),
    custom(
      "no-direct-service-construction",
      "error",
      "Outside test and ESLint rule files, errors on constructing named domain services in src/adapters/, and on `x ?? createY()` fallbacks in src/ and packages/domain/src/, except allowlisted files"
    )
  ),
  entry(
    "domain-singleton",
    onlyIn("ADR-026"),
    custom(
      "no-domain-singleton",
      "error",
      "In domain source, errors on exported singletons, except allowlisted names"
    )
  ),
  entry(
    "require-injectable",
    onlyIn("ADR-026"),
    custom(
      "require-injectable",
      "error",
      "In domain source, errors on Service/Storage/Adapter classes without @injectable(), except allowlisted classes"
    )
  ),
  entry(
    "from-params-in-adapters",
    onlyIn("mt#788"),
    custom("no-from-params-in-adapters", "error", "Errors on *FromParams imports in src/adapters/")
  ),
  entry(
    "ignored-command-context",
    onlyIn("mt#929"),
    custom(
      "no-ignored-command-context",
      "error",
      "In src/adapters/shared/commands/, errors when a command needing injected dependencies ignores its context"
    )
  ),
  entry(
    "singleton-reach-in",
    onlyIn("ADR-026"),
    custom(
      "no-singleton-reach-in",
      "warn",
      "Outside test files and allowlisted composition roots, warns on reaching for a provider singleton"
    )
  ),
  entry(
    "escape-deploy-context",
    onlyIn("mt#1680"),
    custom(
      "no-escape-deploy-context",
      "error",
      "In the reviewer and MCP service packages, errors on relative imports that leave the package; their railway.config.ts is exempt"
    )
  ),
  entry(
    "excessive-as-unknown",
    { none: "no rule file states anything about `as unknown` assertions" },
    custom(
      "no-excessive-as-unknown",
      "warn",
      "Warns on excessive `as unknown` assertions; test files and listed patterns are allowed"
    )
  ),
  entry(
    "cockpit-web-node-imports",
    { none: "no rule file states that cockpit web code must avoid Node-only imports" },
    custom(
      "no-node-import-in-cockpit-web",
      "error",
      "In cockpit web files other than tests, errors on value imports of Node-only modules; type imports and listed modules are allowed"
    )
  ),
  entry(
    "cockpit-raw-colors",
    { none: "no rule file states the cockpit color tokens; see docs/design-system.md" },
    custom(
      "no-raw-colors-in-cockpit",
      "error",
      "In cockpit web files other than tests, errors on raw hex and Tailwind palette colors; listed files may use palette classes"
    )
  ),
  entry(
    "raw-console",
    { none: "no rule file requires the structured logger over console" },
    custom(
      "no-raw-console",
      "error",
      "Errors on console.* outside tests, scripts, hooks and the other exempt paths"
    )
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
      "Errors on `throw new ValidationError` inside an execute function"
    )
  ),
  entry(
    "unregistered-minsky-env-var",
    CUSTOM_RULE_DOC,
    custom(
      "no-unregistered-minsky-env-var",
      "error",
      "In .ts files under src/, scripts/ and the hook trees, errors on unregistered MINSKY_* env vars; services/ is exempt"
    )
  ),
  entry(
    "loggable-error-summary",
    { rules: ["eslint-custom-rules", "code-style"] },
    custom(
      "prefer-loggable-error-summary",
      "error",
      "Errors on logging a caught error as bare err.message, which drops its cause; tests/fixtures/ and eslint-rules/ are exempt"
    )
  ),
  entry(
    "direct-front-matter-import",
    CUSTOM_RULE_DOC,
    custom(
      "no-direct-front-matter-import",
      "error",
      "Errors on an import of gray-matter outside the front-matter wrapper, which reads YAML only",
      "a specifier built at run time; .mjs and .cjs files; packages that bring gray-matter in themselves"
    )
  ),
  entry(
    "hand-rolled-command-params",
    CUSTOM_RULE_DOC,
    custom(
      "no-hand-rolled-command-params",
      "error",
      "In shared commands other than tests, errors on handlers that hand-roll their param types"
    )
  ),
  entry(
    "entity-id-param-drift",
    CUSTOM_RULE_DOC,
    custom(
      "no-entity-id-param-drift",
      "error",
      "In the tasks and session commands other than tests, errors on an alias entity-id param declared without the canonical one"
    )
  ),
  entry(
    "hook-domain-bootstrap",
    CUSTOM_RULE_DOC,
    custom(
      "require-hook-domain-bootstrap",
      "error",
      "In hooks and scripts other than tests, errors on reaching persistence without bootstrapping the domain"
    )
  ),
  entry(
    "guard-outcome-in-fire-log",
    CUSTOM_RULE_DOC,
    custom(
      "require-guard-outcome-in-fire-log",
      "error",
      "In hooks other than tests, errors on writing fire-log records without ever setting guardOutcome"
    )
  ),
  entry(
    "registered-cockpit-loop",
    CUSTOM_RULE_DOC,
    custom(
      "require-registered-cockpit-loop",
      "error",
      "In cockpit server files, errors on a daemon loop not registered with sweep liveness"
    )
  ),
  entry(
    "isolated-service-start",
    CUSTOM_RULE_DOC,
    custom(
      "require-isolated-service-start",
      "error",
      "In scripts and tests/, errors on starting a Minsky service with this machine's configuration"
    )
  ),
  entry(
    "db-call-in-loop",
    { rules: ["efficient-database-queries"] },
    custom(
      "no-db-call-in-loop",
      "error",
      "In service code, errors on a database call per item of a loop, also through a function of the same file; not across files",
      "scripts/, tests and the Cockpit's web code; a query behind another file, in a while loop or in a function passed by name"
    )
  ),
  entry(
    "drizzle-sql-any-jsarray",
    CUSTOM_RULE_DOC,
    custom(
      "no-drizzle-sql-any-jsarray",
      "error",
      "Errors on JavaScript arrays used directly in ANY(...) in a Drizzle sql template",
      "Imported arrays and opaque return types when lint runs without a TypeScript checker"
    )
  ),
  entry(
    "unguarded-bulk-upsert",
    { rules: ["efficient-database-queries", "eslint-custom-rules"] },
    custom(
      "no-unguarded-bulk-upsert",
      "error",
      "In service code, errors on a Drizzle upsert of many rows that would write unchanged rows again",
      "scripts/, tests and the Cockpit's web code; raw SQL, a loop in another file, a wrong condition, and deleting and inserting again"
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
  {
    eslintRuleId: "custom/no-unquoted-git-argument",
    reason: "on only in packages/domain/src, which no file-kind sample sits in (mt#6348)",
  },
];
