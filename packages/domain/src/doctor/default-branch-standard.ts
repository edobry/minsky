/**
 * The standard for a repository's default branch (mt#6327), as parts.
 *
 * Until this module the practice existed only as the live settings of one
 * repository. A second repository (`edobry/Minsky-Infra`, 2026-12-22) was
 * created and pushed to for a day with no rule at all, and a third
 * (`edobry/peezombie.me`) had been unprotected since it became a project.
 *
 * Three parts, each a function of what the repository IS:
 *
 *   every repository          — no force pushes, no deletion of the branch
 *   one that uses pull requests — a pull request is required, stale approvals
 *                                 are dismissed, and its OWN checks (declared
 *                                 by name) are required with the branch up to date
 *   one that a cluster follows — signed commits are required, and the rules
 *                                 apply to administrators too
 *
 * Why the last clause: GitHub exempts administrators from a branch rule unless
 * that is switched off, and the owner is the only person who pushes to such a
 * repository, so a signature rule with the exemption binds nobody. Every other
 * repository keeps the exemption unless it declares otherwise.
 *
 * A repository's own check names are never copied from another repository: a
 * required check that no job produces blocks every pull request.
 *
 * Pure: no I/O, no clock. `default-branch-live.ts` reads and writes GitHub.
 */

import type { DefaultBranchProtectionConfig } from "../configuration/schemas/backend";

/** What a repository is, as declared under `repository.defaultBranchProtection`. */
export type RepositoryProfile = DefaultBranchProtectionConfig;

/** The parts of a live branch rule the standard takes a position on. */
export interface BranchRules {
  allowsForcePushes: boolean;
  allowsDeletions: boolean;
  requiresPullRequest: boolean;
  dismissesStaleReviews: boolean;
  requiresStatusChecks: boolean;
  requiresStrictStatusChecks: boolean;
  requiredChecks: string[];
  requiresCommitSignatures: boolean;
  isAdminEnforced: boolean;
}

/** What the standard wants. An absent key means the standard takes no position. */
export interface WantedRules {
  allowsForcePushes: false;
  allowsDeletions: false;
  requiresPullRequest?: true;
  dismissesStaleReviews?: true;
  requiresStatusChecks?: true;
  requiresStrictStatusChecks?: true;
  requiredChecks?: string[];
  requiresCommitSignatures?: true;
  isAdminEnforced?: true;
}

export type RuleName = keyof BranchRules;

export interface RuleDifference {
  rule: RuleName;
  /** What applying the standard would do, e.g. "forbid force pushes". */
  wanted: string;
  /** What is live, e.g. "allowed". */
  live: string;
  /** For `requiredChecks`: the declared names the live rule lacks. */
  missingChecks?: string[];
}

/** What reading a repository gave. Three outcomes that must never be merged. */
export type DefaultBranchRead =
  | {
      kind: "read";
      repo: string;
      repositoryId: string;
      isPrivate: boolean;
      /** Null for a repository with no commit yet. */
      defaultBranch: string | null;
      /** Null when no classic rule covers the default branch. */
      rules: BranchRules | null;
      ruleId: string | null;
      /**
       * The pattern of the rule that covers the default branch. A classic rule
       * is pattern based, so it can cover other branches too (`*`, `ma*`).
       */
      rulePattern: string | null;
      /** The live required checks with the App each is bound to, kept on update. */
      checkBindings: Array<{ context: string; appId: string | null }>;
      /** Check names seen on the newest commit: candidates to declare, not a declaration. */
      observedChecks: string[];
      /** Active branch rule sets; seen, not compared. Null when the list could not be read. */
      ruleSetCount: number | null;
    }
  | { kind: "plan-refused"; repo: string; message: string }
  | { kind: "unreadable"; repo: string; reason: string };

export type ProtectionVerdict =
  | { kind: "compliant" }
  | { kind: "drift"; unprotected: boolean; differences: RuleDifference[] }
  | { kind: "plan-refused"; message: string }
  | { kind: "undetermined"; reason: string };

export const PLAN_REFUSED_PHRASE = "GitHub refuses this on the current plan";

/**
 * Exit codes of the command, so a caller can tell "protected" from "refused"
 * from "could not tell" without reading text.
 */
export const PROTECTION_EXIT_CODES = {
  compliant: 0,
  drift: 1,
  undetermined: 2,
  "plan-refused": 3,
  "apply-failed": 4,
} as const;

function declaredChecks(profile: RepositoryProfile): string[] {
  if (profile.pullRequests !== true) return [];
  return [...new Set((profile.requiredChecks ?? []).map((c) => c.trim()).filter(Boolean))];
}

const PROFILE_KEYS: readonly string[] = [
  "pullRequests",
  "requiredChecks",
  "clusterFollows",
  "adminsExempt",
  "notProtectedReason",
];

/**
 * What is wrong with a declaration. Each of these would otherwise LOWER the
 * standard the branch is judged against without anybody being told, so a
 * declaration with a problem is not judged at all (`undetermined`).
 */
export function profileProblems(profile: RepositoryProfile): string[] {
  const problems: string[] = [];
  const unknown = Object.keys(profile).filter((key) => !PROFILE_KEYS.includes(key));
  if (unknown.length > 0) {
    problems.push(
      `the declaration has ${unknown.length === 1 ? "an unknown key" : "unknown keys"} (${unknown
        .map((key) => `\`${key}\``)
        .join(", ")}); the known keys are ${PROFILE_KEYS.join(", ")}`
    );
  }
  if (profile.pullRequests !== true && (profile.requiredChecks ?? []).length > 0) {
    problems.push("the declaration has `requiredChecks` without `pullRequests: true`");
  }
  return problems;
}

/** True when the rules must bind administrators too. */
export function appliesToAdministrators(profile: RepositoryProfile): boolean {
  return profile.adminsExempt === undefined
    ? profile.clusterFollows === true
    : profile.adminsExempt === false;
}

export function wantedRules(profile: RepositoryProfile): WantedRules {
  const wanted: WantedRules = { allowsForcePushes: false, allowsDeletions: false };
  if (profile.pullRequests === true) {
    wanted.requiresPullRequest = true;
    wanted.dismissesStaleReviews = true;
    const checks = declaredChecks(profile);
    if (checks.length > 0) {
      wanted.requiresStatusChecks = true;
      wanted.requiresStrictStatusChecks = true;
      wanted.requiredChecks = checks;
    }
  }
  if (profile.clusterFollows === true) wanted.requiresCommitSignatures = true;
  if (appliesToAdministrators(profile)) wanted.isAdminEnforced = true;
  return wanted;
}

const NO_RULE = "no rule";

/**
 * What the live rule lacks. A live rule that has MORE than the standard is not
 * a difference: the standard is a floor.
 */
export function compareRules(wanted: WantedRules, live: BranchRules | null): RuleDifference[] {
  const differences: RuleDifference[] = [];
  const lacks = (rule: RuleName, action: string, liveText: string): void => {
    differences.push({ rule, wanted: action, live: live ? liveText : NO_RULE });
  };

  if (!live || live.allowsForcePushes) lacks("allowsForcePushes", "forbid force pushes", "allowed");
  if (!live || live.allowsDeletions) {
    lacks("allowsDeletions", "forbid deleting the branch", "allowed");
  }
  if (wanted.requiresPullRequest && !live?.requiresPullRequest) {
    lacks("requiresPullRequest", "require a pull request", "not required");
  }
  if (wanted.dismissesStaleReviews && !live?.dismissesStaleReviews) {
    lacks("dismissesStaleReviews", "dismiss stale approvals on a new commit", "kept");
  }
  if (wanted.requiresStatusChecks && !live?.requiresStatusChecks) {
    lacks("requiresStatusChecks", "require status checks", "not required");
  }
  const missingChecks = (wanted.requiredChecks ?? []).filter(
    (name) => !live?.requiredChecks.includes(name)
  );
  if (missingChecks.length > 0) {
    differences.push({
      rule: "requiredChecks",
      wanted: `require the checks ${missingChecks.map((c) => `"${c}"`).join(", ")}`,
      live: live ? "not required" : NO_RULE,
      missingChecks,
    });
  }
  if (wanted.requiresStrictStatusChecks && !live?.requiresStrictStatusChecks) {
    lacks(
      "requiresStrictStatusChecks",
      "require the branch to be up to date before merging",
      "not required"
    );
  }
  if (wanted.requiresCommitSignatures && !live?.requiresCommitSignatures) {
    lacks("requiresCommitSignatures", "require signed commits", "not required");
  }
  if (wanted.isAdminEnforced && !live?.isAdminEnforced) {
    lacks("isAdminEnforced", "apply the rules to administrators too", "administrators exempt");
  }
  return differences;
}

export function evaluateProtection(
  read: DefaultBranchRead,
  profile: RepositoryProfile
): ProtectionVerdict {
  const problems = profileProblems(profile);
  if (problems.length > 0) return { kind: "undetermined", reason: problems.join("; ") };
  if (read.kind === "plan-refused") return { kind: "plan-refused", message: read.message };
  if (read.kind === "unreadable") return { kind: "undetermined", reason: read.reason };
  if (!read.defaultBranch) {
    return {
      kind: "undetermined",
      reason: "the repository has no commit yet, so it has no default branch to protect",
    };
  }
  const differences = compareRules(wantedRules(profile), read.rules);
  if (differences.length === 0) return { kind: "compliant" };
  if (read.ruleSetCount !== 0) {
    const ruleSets =
      read.ruleSetCount === null
        ? "the repository's rule sets could not be read"
        : `the repository has ${read.ruleSetCount} rule set(s), which are not compared`;
    const lacks = differences.map((d) => d.wanted).join("; ");
    return {
      kind: "undetermined",
      reason: `${ruleSets}; the classic branch rule alone would still need to: ${lacks}`,
    };
  }
  return { kind: "drift", unprotected: read.rules === null, differences };
}

/** One line for the verdict, then one line per difference. Shared by the command and the check. */
export function describeVerdict(
  repo: string,
  branch: string | null,
  verdict: ProtectionVerdict
): string[] {
  const target = branch ? `${repo} (${branch})` : repo;
  switch (verdict.kind) {
    case "compliant":
      return [`${target}: no difference. The default branch meets the standard.`];
    case "drift":
      return [
        verdict.unprotected
          ? `${target}: the default branch is not protected. The standard would:`
          : `${target}: the default branch has less than the standard. The standard would:`,
        ...verdict.differences.map((d) => `  - ${d.wanted} (now: ${d.live})`),
      ];
    case "plan-refused":
      return [`${target}: ${PLAN_REFUSED_PHRASE}. GitHub's answer: "${verdict.message}"`];
    case "undetermined":
      return [`${target}: could not be determined: ${verdict.reason}.`];
  }
}
