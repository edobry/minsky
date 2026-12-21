#!/usr/bin/env bun
//
// scripts/set-branch-protection.ts — apply the mt#1938 branch-protection config to
// `edobry/minsky:main`. Default behavior is dry-run (preview the desired config and
// the diff against the live state); pass `--apply` to actually call the API.
//
// Why this script exists:
//   The originating incident (PR #1163 / mt#1927, 2026-05-19) merged with a failing
//   required `build` check. This script audits GitHub's protection settings.
//   The repository owner explicitly retains the administrator exemption.
//
// Usage:
//   bun scripts/set-branch-protection.ts                    # dry-run (preview + diff vs live)
//   bun scripts/set-branch-protection.ts --check            # print live state + drift verdict
//   bun scripts/set-branch-protection.ts --apply            # apply default desired (enforce_admins=false)
//   bun scripts/set-branch-protection.ts --enforce-admins   # dry-run with enforce_admins=true
//   bun scripts/set-branch-protection.ts --enforce-admins --apply  # opt-in flip to enforce_admins=true
//
// Defaults follow the user's operational-safety-dry-run-first principle (CLAUDE.md).

import { spawnSync as nodeSpawnSync } from "child_process";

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
    // The full protection PUT requires contexts. Use checks for all App bindings.
    contexts: [],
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
    const hint = desired.enforce_admins
      ? "mt#1938 LOAD-BEARING — pass --enforce-admins --apply to flip"
      : "run without --enforce-admins to match";
    reasons.push(
      `enforce_admins: live=${liveEnforceAdmins}, desired=${desired.enforce_admins} (${hint})`
    );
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

/** The historical full replacement must never enable, rebind or drop a reviewer check. */
export function planFullApply(live: unknown, desired: typeof DESIRED_CONFIG_BASE) {
  const state = live as {
    required_status_checks?: {
      contexts?: string[];
      checks?: { context: string; app_id?: number | null }[];
    };
  };
  const current = state?.required_status_checks;
  const checks = current?.checks ?? [];
  if (!checks.some((c) => c.context === APPROVAL.context && c.app_id === APPROVAL.app_id)) {
    throw new Error(AUDIT_NOTICE);
  }
  const next = desired.required_status_checks.checks;
  if (
    checks.some((c) => !next.some((d) => d.context === c.context && d.app_id === c.app_id)) ||
    current?.contexts?.some((name) => !next.some((c) => c.context === name))
  ) {
    throw new Error("Refusing to replace unrelated live checks. Review the current protection.");
  }
  return desired;
}

function applyProtection(desired: typeof DESIRED_CONFIG_BASE): void {
  // gh api PUT expects the body via stdin with `--input -`. spawnSync pipes
  // the body buffer into the child's stdin. inherit stdout/stderr so gh's
  // response prints directly to the operator's terminal.
  //
  // Uses node:child_process.spawnSync (not Bun.spawnSync) — see mt#3088
  // spec: bun-types@1.2.12's Bun.spawnSync stdin type is hardcoded to
  // "ignore" on both overloads, with no cast-free way to pass a real stdin
  // value (and the custom no-excessive-as-unknown ESLint rule correctly
  // flags a cast-based workaround). node's `input` option is properly typed
  // for this and has identical synchronous semantics.
  const body = JSON.stringify(desired);
  const result = nodeSpawnSync(
    "gh",
    ["api", "-X", "PUT", `repos/${OWNER}/${REPO}/branches/${BRANCH}/protection`, "--input", "-"],
    {
      input: body,
      stdio: ["pipe", "inherit", "inherit"],
    }
  );
  if (result.status !== 0) {
    throw new Error(`gh api PUT exited ${result.status}`);
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const check = args.includes("--check");
  const enforceAdmins = args.includes("--enforce-admins");

  if (apply && check) {
    process.stderr.write("--apply and --check are mutually exclusive\n");
    process.exit(2);
  }

  const desired = buildDesiredConfig(enforceAdmins);
  const live = readLiveProtection();
  const verdict = isLiveCompliant(live, desired);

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

  if (!apply) {
    process.stdout.write(`DRY RUN — no changes will be applied.\n${AUDIT_NOTICE}\n`);
    process.stdout.write("\nDesired config:\n");
    process.stdout.write(`${JSON.stringify(desired, null, 2)}\n\n`);
    if (verdict.compliant) {
      process.stdout.write("Live state is already COMPLIANT — no PUT needed.\n");
    } else {
      process.stdout.write("Live state has DRIFT from desired:\n");
      for (const r of verdict.reasons) process.stdout.write(`  - ${r}\n`);
    }
    return;
  }

  // --apply path
  const plan = planFullApply(readLiveProtection(), desired);
  process.stdout.write(`Applying branch protection to ${OWNER}/${REPO}:${BRANCH} ...\n`);
  if (enforceAdmins) {
    process.stdout.write(
      "WARNING: --enforce-admins is set. Admin-authenticated `gh api PUT /merge` " +
        "calls will be subject to required-status-checks after this writes. " +
        "Reverse with `bun scripts/set-branch-protection.ts --apply` (without the flag).\n"
    );
  }
  applyProtection(plan);
  process.stdout.write("\nVerifying post-apply state ...\n");
  const live2 = readLiveProtection();
  const verdict2 = isLiveCompliant(live2, desired);
  if (verdict2.compliant) {
    process.stdout.write("SUCCESS — branch protection now matches desired config.\n");
    process.exit(0);
  } else {
    process.stderr.write("APPLIED but post-verify FAILED. Reasons:\n");
    for (const r of verdict2.reasons) process.stderr.write(`  - ${r}\n`);
    process.exit(1);
  }
}

if (import.meta.main) main();
