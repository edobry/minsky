#!/usr/bin/env bun
// Read-only audit of edobry/minsky main. Use --check for a nonzero exit on drift.
// See docs/pr-workflow.md for the narrowly scoped rollout and rollback procedure.

const OWNER = "edobry";
const REPO = "minsky";
const BRANCH = "main";

// Desired branch-protection config. Mirrors the GitHub PUT /branches/<b>/protection
// schema. Required contexts are the CI job names that branch protection enforces.
//
const GITHUB_ACTIONS_APP = 15368;
const REVIEWER_APP = 3470137;
const APPROVAL = { context: "minsky-reviewer/approval", app_id: REVIEWER_APP };
const AUDIT_NOTICE =
  "Reviewer approval is audit-only here. Verify deployment and use the check-only rollout in docs/pr-workflow.md.";
const DESIRED_CONFIG_BASE = {
  required_status_checks: {
    strict: true,
    // GitHub accepts checks or contexts. Only checks preserve App identities.
    checks: [
      ...["build", "Prevent Placeholder Tests", "cold-start-migrate"].map((context) => ({
        context,
        app_id: GITHUB_ACTIONS_APP,
      })),
      APPROVAL,
    ],
  },
  enforce_admins: false,
  required_pull_request_reviews: {
    dismiss_stale_reviews: true,
    require_code_owner_reviews: false,
    require_last_push_approval: false,
    required_approving_review_count: 0,
  },
  restrictions: null,
  required_linear_history: false,
  allow_force_pushes: false,
  allow_deletions: false,
  required_conversation_resolution: false,
  lock_branch: false,
  allow_fork_syncing: false,
};

export function buildDesiredConfig(enforceAdmins: boolean): typeof DESIRED_CONFIG_BASE {
  return { ...DESIRED_CONFIG_BASE, enforce_admins: enforceAdmins };
}

function readLiveProtection(): unknown {
  const result = Bun.spawnSync({
    cmd: ["gh", "api", `repos/${OWNER}/${REPO}/branches/${BRANCH}/protection`],
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    const stderr = new TextDecoder().decode(result.stderr);
    throw new Error(`gh api exited ${result.exitCode}: ${stderr || "(no stderr)"}`);
  }
  const stdout = new TextDecoder().decode(result.stdout);
  return JSON.parse(stdout);
}

export function isLiveCompliant(
  live: unknown,
  desired: typeof DESIRED_CONFIG_BASE
): { compliant: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!live || typeof live !== "object") {
    return { compliant: false, reasons: ["live response is not an object"] };
  }
  const l = live as {
    required_status_checks?: {
      strict?: boolean;
      checks?: { context: string; app_id?: number | null }[];
    };
    enforce_admins?: { enabled?: boolean } | boolean;
    required_pull_request_reviews?: { dismiss_stale_reviews?: boolean };
  };

  // enforce_admins: drift is anything that doesn't match the chosen desired
  // value (default false; --enforce-admins flips to true). Compliance is
  // value-equality, not "true is always required."
  const liveEnforceAdmins =
    typeof l.enforce_admins === "boolean" ? l.enforce_admins : l.enforce_admins?.enabled;
  if (liveEnforceAdmins !== desired.enforce_admins) {
    reasons.push(`enforce_admins: live=${liveEnforceAdmins}, desired=${desired.enforce_admins}`);
  }

  if (l.required_pull_request_reviews?.dismiss_stale_reviews !== true) {
    reasons.push("Stale approval dismissal is missing or disabled");
  }
  const checks = l.required_status_checks?.checks ?? [];
  for (const required of desired.required_status_checks.checks) {
    if (!checks.some((c) => c.context === required.context && c.app_id === required.app_id)) {
      reasons.push(`Missing "${required.context}" from GitHub App ${required.app_id}`);
    }
  }
  if (l.required_status_checks?.strict !== true) {
    reasons.push(
      "required_status_checks.strict: false (should be true — require branch up-to-date)"
    );
  }

  return { compliant: reasons.length === 0, reasons };
}

export function auditProtection(
  live: unknown,
  desired: typeof DESIRED_CONFIG_BASE,
  writeRequested: boolean
) {
  if (writeRequested) throw new Error(AUDIT_NOTICE);
  return isLiveCompliant(live, desired);
}

function main(): void {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const desired = buildDesiredConfig(args.includes("--enforce-admins"));
  const live = readLiveProtection();
  const verdict = auditProtection(
    live,
    desired,
    args.includes("--apply") || args.includes("--execute")
  );

  if (check) {
    process.stdout.write(`Live branch protection for ${OWNER}/${REPO}:${BRANCH}:\n`);
    process.stdout.write(`${JSON.stringify(live, null, 2)}\n\n`);
    if (verdict.compliant) {
      process.stdout.write("Verdict: COMPLIANT with desired config.\n");
      process.exit(0);
    } else {
      process.stdout.write("Verdict: DRIFT detected. Reasons:\n");
      for (const r of verdict.reasons) process.stdout.write(`  - ${r}\n`);
      process.exit(1);
    }
  }

  process.stdout.write(`DRY RUN — no changes will be applied.\n${AUDIT_NOTICE}\n`);
  process.stdout.write("\nDesired config:\n");
  process.stdout.write(`${JSON.stringify(desired, null, 2)}\n\n`);
  if (verdict.compliant) {
    process.stdout.write("Live state is already COMPLIANT — no PUT needed.\n");
  } else {
    process.stdout.write("Live state has DRIFT from desired:\n");
    for (const r of verdict.reasons) process.stdout.write(`  - ${r}\n`);
  }
}

if (import.meta.main) main();
