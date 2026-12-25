import { describe, expect, test } from "bun:test";
import { defaultBranchProtectionConfigSchema } from "../configuration/schemas/backend";
import {
  PLAN_REFUSED_PHRASE,
  PROTECTION_EXIT_CODES,
  compareRules,
  describeVerdict,
  evaluateProtection,
  profileProblems,
  wantedRules,
  type BranchRules,
  type DefaultBranchRead,
  type RepositoryProfile,
} from "./default-branch-standard";

const REVIEWER_CHECK = "minsky-reviewer/approval";
const ACTIONS_CHECKS = ["build", "Prevent Placeholder Tests", "cold-start-migrate"];
const MINSKY_CHECKS = [...ACTIONS_CHECKS, REVIEWER_CHECK];

/** The Minsky repository's declaration, as written in its `.minsky/config.yaml`. */
const MINSKY_PROFILE: RepositoryProfile = {
  pullRequests: true,
  requiredChecks: [...MINSKY_CHECKS],
};

/** The Minsky repository's live rule for `main`, read from GitHub on 2026-12-23. */
const MINSKY_LIVE: BranchRules = {
  allowsForcePushes: false,
  allowsDeletions: false,
  requiresPullRequest: true,
  dismissesStaleReviews: true,
  requiresStatusChecks: true,
  requiresStrictStatusChecks: true,
  requiredChecks: [...MINSKY_CHECKS],
  requiresCommitSignatures: false,
  isAdminEnforced: false,
};

function readOf(rules: BranchRules | null, extra: Partial<DefaultBranchRead> = {}) {
  return {
    kind: "read",
    repo: "edobry/example",
    repositoryId: "R_1",
    isPrivate: false,
    defaultBranch: "main",
    rules,
    ruleId: rules ? "BPR_1" : null,
    rulePattern: rules ? "main" : null,
    checkBindings: [],
    observedChecks: [],
    ruleSetCount: 0,
    ...extra,
  } as DefaultBranchRead;
}

describe("wantedRules", () => {
  test("every repository: no force pushes, no deletion, and nothing else", () => {
    expect(wantedRules({})).toEqual({ allowsForcePushes: false, allowsDeletions: false });
  });

  test("a repository with pull requests gets its own declared checks, strict", () => {
    expect(
      wantedRules({ pullRequests: true, requiredChecks: ["build", " build ", "lint"] })
    ).toEqual({
      allowsForcePushes: false,
      allowsDeletions: false,
      requiresPullRequest: true,
      dismissesStaleReviews: true,
      requiresStatusChecks: true,
      requiresStrictStatusChecks: true,
      requiredChecks: ["build", "lint"],
    });
  });

  test("pull requests without declared checks require no status checks", () => {
    const wanted = wantedRules({ pullRequests: true });
    expect(wanted.requiresPullRequest).toBe(true);
    expect(wanted.requiresStatusChecks).toBeUndefined();
    expect(wanted.requiredChecks).toBeUndefined();
  });

  test("a cluster-followed repository gets signed commits, binding administrators", () => {
    expect(wantedRules({ clusterFollows: true })).toEqual({
      allowsForcePushes: false,
      allowsDeletions: false,
      requiresCommitSignatures: true,
      isAdminEnforced: true,
    });
  });

  test("the administrator exemption can be declared either way", () => {
    expect(
      wantedRules({ clusterFollows: true, adminsExempt: true }).isAdminEnforced
    ).toBeUndefined();
    expect(wantedRules({ adminsExempt: false }).isAdminEnforced).toBe(true);
  });

  // Updating test expectation: such a declaration used to be a note beside the verdict
  // (profileNotes); it is now a problem that stops the branch from being judged (profileProblems).
  test("checks declared without pull requests are not wanted, and the declaration is a problem", () => {
    const profile = { requiredChecks: ["build"] };
    expect(wantedRules(profile).requiredChecks).toBeUndefined();
    expect(profileProblems(profile)).toHaveLength(1);
    expect(profileProblems({ pullRequests: true, requiredChecks: ["build"] })).toEqual([]);
  });
});

describe("compareRules", () => {
  test("the Minsky repository's live rule has no difference from its own declaration", () => {
    expect(compareRules(wantedRules(MINSKY_PROFILE), MINSKY_LIVE)).toEqual([]);
  });

  test("more than the standard is not a difference", () => {
    const stricter = { ...MINSKY_LIVE, requiresCommitSignatures: true, isAdminEnforced: true };
    expect(compareRules(wantedRules({}), stricter)).toEqual([]);
  });

  test("no rule at all: every wanted part is listed against 'no rule'", () => {
    const differences = compareRules(wantedRules({ clusterFollows: true }), null);
    expect(differences.map((d) => d.rule)).toEqual([
      "allowsForcePushes",
      "allowsDeletions",
      "requiresCommitSignatures",
      "isAdminEnforced",
    ]);
    expect(differences.every((d) => d.live === "no rule")).toBe(true);
  });

  test("a rule that allows force pushes and lacks one declared check", () => {
    const live = {
      ...MINSKY_LIVE,
      allowsForcePushes: true,
      requiredChecks: [...ACTIONS_CHECKS],
    };
    const differences = compareRules(wantedRules(MINSKY_PROFILE), live);
    expect(differences.map((d) => d.rule)).toEqual(["allowsForcePushes", "requiredChecks"]);
    expect(differences[1]?.missingChecks).toEqual([REVIEWER_CHECK]);
  });

  test("a rule without the strict setting, stale dismissal or a required pull request", () => {
    const live = {
      ...MINSKY_LIVE,
      requiresPullRequest: false,
      dismissesStaleReviews: false,
      requiresStrictStatusChecks: false,
    };
    expect(compareRules(wantedRules(MINSKY_PROFILE), live).map((d) => d.rule)).toEqual([
      "requiresPullRequest",
      "dismissesStaleReviews",
      "requiresStrictStatusChecks",
    ]);
  });
});

describe("evaluateProtection keeps the outcomes apart", () => {
  test("protected as wanted", () => {
    expect(evaluateProtection(readOf(MINSKY_LIVE), MINSKY_PROFILE)).toEqual({ kind: "compliant" });
  });

  test("protected with less", () => {
    const verdict = evaluateProtection(readOf({ ...MINSKY_LIVE, allowsDeletions: true }), {});
    expect(verdict).toMatchObject({ kind: "drift", unprotected: false });
  });

  test("not protected", () => {
    expect(evaluateProtection(readOf(null), {})).toMatchObject({
      kind: "drift",
      unprotected: true,
    });
  });

  test("refused by the plan is its own verdict, not 'not protected'", () => {
    const read: DefaultBranchRead = {
      kind: "plan-refused",
      repo: "edobry/Minsky-Infra",
      message: "Upgrade to GitHub Pro or make this repository public to enable this feature.",
    };
    expect(evaluateProtection(read, { clusterFollows: true })).toEqual({
      kind: "plan-refused",
      message: read.message,
    });
  });

  test("could not be read is undetermined, never a pass and never 'not protected'", () => {
    const read: DefaultBranchRead = { kind: "unreadable", repo: "o/r", reason: "HTTP 401" };
    expect(evaluateProtection(read, {})).toEqual({ kind: "undetermined", reason: "HTTP 401" });
  });

  test("an empty repository has no branch to judge", () => {
    expect(evaluateProtection(readOf(null, { defaultBranch: null }), {}).kind).toBe("undetermined");
  });

  test("rule sets are not compared: no classic rule plus a rule set is undetermined", () => {
    expect(evaluateProtection(readOf(null, { ruleSetCount: 1 }), {}).kind).toBe("undetermined");
    expect(evaluateProtection(readOf(MINSKY_LIVE, { ruleSetCount: 1 }), {}).kind).toBe("compliant");
  });

  test("each verdict has its own exit code", () => {
    const codes = Object.values(PROTECTION_EXIT_CODES);
    expect(new Set(codes).size).toBe(codes.length);
    expect(PROTECTION_EXIT_CODES.compliant).toBe(0);
  });
});

describe("describeVerdict", () => {
  test("no difference", () => {
    expect(describeVerdict("edobry/minsky", "main", { kind: "compliant" })[0]).toContain(
      "no difference"
    );
  });

  test("lists what would be set", () => {
    const lines = describeVerdict("o/r", "main", evaluateProtection(readOf(null), {}));
    expect(lines).toEqual([
      "o/r (main): the default branch is not protected. The standard would:",
      "  - forbid force pushes (now: no rule)",
      "  - forbid deleting the branch (now: no rule)",
    ]);
  });

  test("the plan refusal says so in the agreed words", () => {
    const lines = describeVerdict("o/r", "main", { kind: "plan-refused", message: "Upgrade." });
    expect(lines[0]).toContain(PLAN_REFUSED_PHRASE);
    expect(lines[0]).toContain("Upgrade.");
  });
});

describe("a declaration with a problem", () => {
  // Through the schema, as a project's config reaches the check: the unknown key is kept.
  const misspelled = defaultBranchProtectionConfigSchema.parse({ clusterFollow: true });

  test("an unknown key is named, with the keys that are known", () => {
    const problems = profileProblems(misspelled).join(" ");
    expect(problems).toContain("`clusterFollow`");
    expect(problems).toContain("clusterFollows");
    expect(profileProblems(MINSKY_PROFILE)).toEqual([]);
  });

  test("the branch is not judged: a misspelled key must not lower the standard into a pass", () => {
    // Without the key the base standard alone would apply, and this rule meets it.
    expect(evaluateProtection(readOf(MINSKY_LIVE), {})).toEqual({ kind: "compliant" });
    const verdict = evaluateProtection(readOf(MINSKY_LIVE), misspelled);
    expect(verdict).toMatchObject({ kind: "undetermined" });
    expect(describeVerdict("edobry/example", "main", verdict).join(" ")).toContain("clusterFollow");
  });

  test("checks declared without pull requests are not judged either", () => {
    const verdict = evaluateProtection(readOf(MINSKY_LIVE), { requiredChecks: ["build"] });
    expect(verdict).toMatchObject({ kind: "undetermined" });
  });
});
