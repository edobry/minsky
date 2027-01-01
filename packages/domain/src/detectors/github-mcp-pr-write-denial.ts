/**
 * Decision: should a GitHub MCP PR-write tool call be denied in favour of its
 * Minsky equivalent? (mt#1030)
 *
 * Lifted from `.minsky/hooks/block-github-mcp-pr-writes.ts` by mt#4374's first
 * extraction wave. The hook module is now parse → call → relay; this module is
 * the verdict.
 *
 * ADR-026 tier 2: a leaf function with no dependencies, so it takes no `deps`
 * parameter — there is nothing to inject. No `process.env` read, no filesystem
 * access, no clock read.
 *
 * @see docs/architecture/adr-026-dependency-injection-convention.md — rule 2
 * @see mt#1030 — ban GitHub MCP PR-write tools
 */

export interface ToolDenialRule {
  toolName: string;
  reason: string;
}

/**
 * The denial table. Each entry names the Minsky tool that routes through
 * TokenProvider, records provenance, and applies tier-aware routing — the
 * machinery the GitHub MCP write tools bypass.
 */
export const toolDenials: ToolDenialRule[] = [
  {
    toolName: "mcp__github__create_pull_request",
    reason:
      "Use `mcp__minsky__session_pr_create` instead. The Minsky tool routes through TokenProvider (bot identity), records provenance, and applies authorship labels. Using the GitHub MCP tool bypasses all of this. See mt#1030.",
  },
  {
    toolName: "mcp__github__update_pull_request",
    reason:
      "Use `mcp__minsky__session_pr_edit` (for title / body updates) or `mcp__minsky__session_pr_close` (for state-flip to closed; mt#1955) instead. The Minsky tools route through TokenProvider and keep provenance state consistent. See mt#1030.",
  },
  {
    toolName: "mcp__github__merge_pull_request",
    reason:
      "Use `mcp__minsky__session_pr_merge` instead. The Minsky tool applies tier-aware token routing (see mt#992) and updates authorship labels at merge time. If the Minsky merge path is failing with a permission error, that is a bug in the tier-routing logic — file it rather than working around it. See mt#1030.",
  },
  {
    toolName: "mcp__github__pull_request_review_write",
    reason:
      "Use `mcp__minsky__session_pr_review_submit` instead. The Minsky tool routes through TokenProvider so the review posts under the configured bot identity (or the user identity when appropriate). Using the GitHub MCP tool always uses the user PAT, producing the identity drift that motivated mt#1030.",
  },
];

// Connector writes carry their own destination. This project's PR policy must not
// follow the user to unrelated repositories. The original server rules above
// apply by tool name alone. When the connector omits a usable target, warn
// that the check is inconclusive without assuming which project it addresses.
const PROJECT = "edobry/minsky";
const REPOSITORY = "repository_full_name";
const CONNECTOR = "mcp__codex_apps__github__";

interface ConnectorRule {
  repositoryKey: typeof REPOSITORY | "repo_full_name";
  reason: string;
}

function viaMinsky(message: string): string {
  return `${message} If Minsky is unavailable, stop and report the missing tool.`;
}

const connectorRules = new Map<string, ConnectorRule>([
  [
    `${CONNECTOR}create_pull_request`,
    {
      repositoryKey: REPOSITORY,
      reason: viaMinsky(
        "Use mcp__minsky__session_pr_create with draft: false. The reviewer skips drafts. Only if the user asked for a draft, pass draft: true and draftReason explaining the request."
      ),
    },
  ],
  [
    `${CONNECTOR}convert_pull_request_to_draft`,
    {
      repositoryKey: REPOSITORY,
      reason:
        "Leave the pull request ready for review. The reviewer skips drafts and this conversion cannot record a draftReason.",
    },
  ],
  [
    `${CONNECTOR}update_pull_request`,
    {
      repositoryKey: REPOSITORY,
      reason: viaMinsky(
        "Use mcp__minsky__session_pr_edit for edits or mcp__minsky__session_pr_close to close the pull request."
      ),
    },
  ],
  [
    `${CONNECTOR}merge_pull_request`,
    {
      repositoryKey: REPOSITORY,
      reason: viaMinsky(
        "Use mcp__minsky__session_pr_merge so Minsky checks review and records the merge."
      ),
    },
  ],
  [
    `${CONNECTOR}add_review_to_pr`,
    {
      repositoryKey: "repo_full_name",
      reason: viaMinsky(
        "Use mcp__minsky__session_pr_review_submit so the review uses the configured identity."
      ),
    },
  ],
]);

type WriteDecision = { decision: "deny" | "warn"; reason: string } | { decision: "allow" };

export function assessGitHubPrWrite(
  toolName: string,
  input?: Readonly<Record<string, unknown>>
): WriteDecision {
  const serverRule = toolDenials.find((rule) => rule.toolName === toolName);
  if (serverRule) return { decision: "deny", reason: serverRule.reason };
  const rule = connectorRules.get(toolName);
  if (!rule) return { decision: "allow" };

  const value = input?.[rule.repositoryKey];
  const target = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (target === PROJECT) return { decision: "deny", reason: rule.reason };
  if (/^[a-z\d-]+\/[a-z\d._-]+$/.test(target)) return { decision: "allow" };
  return {
    decision: "warn",
    reason:
      "Minsky could not identify the repository for this GitHub write. Verify the target and the pull request policy before relying on this check.",
  };
}

/** Existing callers request a reason only when the operation must be denied. */
export function checkToolDenial(
  toolName: string,
  input?: Readonly<Record<string, unknown>>
): string | null {
  const result = assessGitHubPrWrite(toolName, input);
  return result.decision === "deny" ? result.reason : null;
}
