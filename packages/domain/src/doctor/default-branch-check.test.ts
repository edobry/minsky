import { describe, expect, test } from "bun:test";
import { defaultBranchProtectionConfigSchema } from "../configuration/schemas/backend";
import { PROTECT_COMMAND, defaultBranchCheck } from "./default-branch-check";
import {
  PLAN_REFUSED_PHRASE,
  type BranchRules,
  type DefaultBranchRead,
  type RepositoryProfile,
} from "./default-branch-standard";
import { PROJECT_CHECKS, type ProjectDoctorInput } from "./types";

const REPO = "edobry/example";
const TOKEN = "configured-token-never-shown";
const REASON = "Eugene, 2026-12-23: stays private on the free plan for now";

const PROTECTED: BranchRules = {
  allowsForcePushes: false,
  allowsDeletions: false,
  requiresPullRequest: false,
  dismissesStaleReviews: false,
  requiresStatusChecks: false,
  requiresStrictStatusChecks: false,
  requiredChecks: [],
  requiresCommitSignatures: false,
  isAdminEnforced: false,
};

function readWith(rules: BranchRules | null): DefaultBranchRead {
  return {
    kind: "read",
    repo: REPO,
    repositoryId: "R_1",
    isPrivate: false,
    defaultBranch: "main",
    rules,
    ruleId: rules ? "BPR_1" : null,
    rulePattern: rules ? "main" : null,
    checkBindings: [],
    observedChecks: [],
    ruleSetCount: 0,
  };
}

const REFUSED: DefaultBranchRead = {
  kind: "plan-refused",
  repo: REPO,
  message: "Upgrade to GitHub Pro or make this repository public to enable this feature.",
};

function input(profile?: RepositoryProfile, token: string | undefined = TOKEN): ProjectDoctorInput {
  return {
    workspacePath: "/ws/example",
    config: {
      github: { token },
      repository: profile ? { defaultBranchProtection: profile } : undefined,
    },
  };
}

function reading(read: DefaultBranchRead, origin: string | null = `git@github.com:${REPO}.git`) {
  const asked: Array<{ repo: string; token: string }> = [];
  return {
    asked,
    deps: {
      readOriginUrl: () => origin,
      readDefaultBranch: async (repo: string, token: string) => {
        asked.push({ repo, token });
        return read;
      },
    },
  };
}

describe("defaultBranchCheck", () => {
  test("a protected branch passes, read with the configured token", async () => {
    const { deps, asked } = reading(readWith(PROTECTED));
    const diagnostic = await defaultBranchCheck(input(), deps, REPO);
    expect(diagnostic).toMatchObject({
      check: PROJECT_CHECKS.defaultBranch,
      status: "pass",
      scope: "project",
    });
    expect(asked).toEqual([{ repo: REPO, token: TOKEN }]);
  });

  test("a project whose repository has no protection is listed as an error, with the command", async () => {
    const diagnostic = await defaultBranchCheck(input(), reading(readWith(null)).deps, REPO);
    expect(diagnostic.status).toBe("error");
    expect(diagnostic.message).toContain("is not protected");
    expect(diagnostic.message).toContain("forbid force pushes");
    expect(diagnostic.suggestion).toContain(`${PROTECT_COMMAND} ${REPO}`);
  });

  test("after protection the same project is no longer listed", async () => {
    const before = await defaultBranchCheck(input(), reading(readWith(null)).deps, REPO);
    const after = await defaultBranchCheck(input(), reading(readWith(PROTECTED)).deps, REPO);
    expect([before.status, after.status]).toEqual(["error", "pass"]);
  });

  test("less than the declared standard is an error naming what is missing", async () => {
    const profile = { clusterFollows: true };
    const diagnostic = await defaultBranchCheck(
      input(profile),
      reading(readWith(PROTECTED)).deps,
      REPO
    );
    expect(diagnostic.status).toBe("error");
    expect(diagnostic.message).toContain("require signed commits");
    expect(diagnostic.message).toContain("apply the rules to administrators too");
  });

  test("a plan refusal is an error that says so, not 'not protected'", async () => {
    const diagnostic = await defaultBranchCheck(input(), reading(REFUSED).deps, REPO);
    expect(diagnostic.status).toBe("error");
    expect(diagnostic.message).toContain(PLAN_REFUSED_PHRASE);
    expect(diagnostic.message).not.toContain("is not protected");
    expect(diagnostic.suggestion).toContain("notProtectedReason");
  });

  test("a recorded reason turns a refusal or a gap into a warning that shows the reason", async () => {
    const profile = { notProtectedReason: REASON };
    const refused = await defaultBranchCheck(input(profile), reading(REFUSED).deps, REPO);
    const gap = await defaultBranchCheck(input(profile), reading(readWith(null)).deps, REPO);
    for (const diagnostic of [refused, gap]) {
      expect(diagnostic.status).toBe("warning");
      expect(diagnostic.message).toContain(REASON);
    }
  });

  test("a recorded reason does not hide a branch that IS protected", async () => {
    const profile = { notProtectedReason: REASON };
    const diagnostic = await defaultBranchCheck(
      input(profile),
      reading(readWith(PROTECTED)).deps,
      REPO
    );
    expect(diagnostic.status).toBe("pass");
  });

  test("a misspelled key in the declaration is a warning that names it, never a pass", async () => {
    // The base standard alone would pass this branch; the declaration meant more than that.
    const misspelled = defaultBranchProtectionConfigSchema.parse({ clusterFollow: true });
    const deps = reading(readWith(PROTECTED)).deps;
    const diagnostic = await defaultBranchCheck(input(misspelled), deps, REPO);
    expect(diagnostic.status).toBe("warning");
    expect(diagnostic.message).toContain("`clusterFollow`");
  });

  test("could not be read is a warning, never a pass and never an error about protection", async () => {
    const unreadable: DefaultBranchRead = { kind: "unreadable", repo: REPO, reason: "HTTP 401" };
    const diagnostic = await defaultBranchCheck(input(), reading(unreadable).deps, REPO);
    expect(diagnostic.status).toBe("warning");
    expect(diagnostic.message).toContain("could not be determined");
  });

  test("a reader that throws is a warning with the cause", async () => {
    const deps = {
      readOriginUrl: () => null,
      readDefaultBranch: async (): Promise<DefaultBranchRead> => {
        throw new Error("boom");
      },
    };
    const diagnostic = await defaultBranchCheck(input(), deps, REPO);
    expect(diagnostic).toMatchObject({ status: "warning" });
    expect(diagnostic.message).toContain("boom");
  });

  test("without a token or a repository nothing is read", async () => {
    const { deps, asked } = reading(readWith(null));
    const noToken = await defaultBranchCheck(input(undefined, ""), deps, REPO);
    const noRepo = await defaultBranchCheck(input(), deps, null);
    expect([noToken.status, noRepo.status]).toEqual(["warning", "warning"]);
    expect(asked).toHaveLength(0);
  });

  test("a project hosted elsewhere is not looked up on GitHub under the same name", async () => {
    const { deps, asked } = reading(readWith(PROTECTED), `git@gitlab.com:${REPO}.git`);
    const diagnostic = await defaultBranchCheck(input(), deps, REPO);
    expect(asked).toHaveLength(0);
    expect(diagnostic.status).toBe("warning");
    expect(diagnostic.message).toContain("not on github.com");
  });

  // Updating the behaviour (mt#6362): an alias was "not on github.com" and is now read, because
  // the address does not say which host it is.
  test("an SSH host alias is read: its host cannot be known", async () => {
    const { deps, asked } = reading(readWith(PROTECTED), `git@github-work:${REPO}.git`);
    const diagnostic = await defaultBranchCheck(input(), deps, REPO);
    expect(asked).toEqual([{ repo: REPO, token: TOKEN }]);
    expect(diagnostic.status).toBe("pass");
  });

  test("the token is in no diagnostic", async () => {
    for (const read of [readWith(null), readWith(PROTECTED), REFUSED]) {
      const diagnostic = await defaultBranchCheck(input(), reading(read).deps, REPO);
      expect(JSON.stringify(diagnostic)).not.toContain(TOKEN);
    }
  });
});
