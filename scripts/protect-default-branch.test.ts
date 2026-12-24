import { describe, expect, test } from "bun:test";
import type { ApplyResult, ProtectionMutation } from "@minsky/domain/doctor/default-branch-live";
import {
  PLAN_REFUSED_PHRASE,
  PROTECTION_EXIT_CODES,
  type BranchRules,
  type DefaultBranchRead,
  type RepositoryProfile,
} from "@minsky/domain/doctor/default-branch-standard";
import { USAGE_EXIT_CODE, parseArgs, runProtect, type ProtectDeps } from "./protect-default-branch";

const REPO = "edobry/peezombie.me";
const OTHER = "edobry/another";
const TOKEN = "script-token-never-shown";
const EXECUTE = "--execute";
const UPGRADE = "Upgrade to GitHub Pro or make this repository public to enable this feature.";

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

function readWith(rules: BranchRules | null, observedChecks: string[] = []): DefaultBranchRead {
  return {
    kind: "read",
    repo: REPO,
    repositoryId: "R_1",
    isPrivate: false,
    defaultBranch: "main",
    rules,
    ruleId: rules ? "BPR_1" : null,
    checkBindings: [],
    observedChecks,
    ruleSetCount: 0,
  };
}

const REFUSED: DefaultBranchRead = { kind: "plan-refused", repo: REPO, message: UPGRADE };

interface Harness {
  deps: ProtectDeps;
  reads: string[];
  applied: ProtectionMutation[];
}

/** Fakes for one run: the reads answer in order (the last one repeats). */
function harness(
  reads: DefaultBranchRead[],
  options: {
    apply?: ApplyResult;
    token?: string | null;
    project?: { ownerRepo: string | null; profile: RepositoryProfile };
  } = {}
): Harness {
  const seen: string[] = [];
  const applied: ProtectionMutation[] = [];
  let index = 0;
  return {
    reads: seen,
    applied,
    deps: {
      resolveToken: async () => (options.token === undefined ? TOKEN : options.token),
      readProject: () => options.project ?? { ownerRepo: null, profile: {} },
      read: async (ownerRepo) => {
        seen.push(ownerRepo);
        const read = reads[Math.min(index++, reads.length - 1)];
        if (!read) throw new Error("no read prepared");
        return read;
      },
      apply: async (mutation) => {
        applied.push(mutation);
        return options.apply ?? { kind: "applied" };
      },
    },
  };
}

describe("parseArgs", () => {
  test("a repository with what it is", () => {
    expect(parseArgs([REPO, "--cluster", "--require-check", "build", EXECUTE])).toEqual({
      repo: REPO,
      execute: true,
      json: false,
      flags: { clusterFollows: true, pullRequests: true, requiredChecks: ["build"] },
    });
  });

  test("refuses what it does not understand", () => {
    for (const argv of [
      ["--apply"],
      ["not-a-repository"],
      [REPO, OTHER],
      [REPO, "--require-check"],
      [REPO, "--token-source", "keychain"],
    ]) {
      expect(parseArgs(argv)).toHaveProperty("error");
    }
  });
});

describe("runProtect, preview", () => {
  test("an unprotected repository: lists what would be set, changes nothing, exits 1", async () => {
    const run = harness([readWith(null)]);
    const outcome = await runProtect([REPO], run.deps);
    expect(outcome.exitCode).toBe(PROTECTION_EXIT_CODES.drift);
    expect(outcome.lines.join("\n")).toContain("is not protected");
    expect(outcome.lines.join("\n")).toContain("forbid force pushes");
    expect(outcome.lines.at(-1)).toBe(
      `Preview only: nothing was changed. To apply: bun scripts/protect-default-branch.ts ${REPO} --execute`
    );
    expect(run.applied).toHaveLength(0);
  });

  test("the command to apply repeats what the repository was said to be", async () => {
    const run = harness([readWith(null)]);
    const outcome = await runProtect([REPO, "--cluster", "--require-check", "build"], run.deps);
    expect(outcome.lines.at(-1)).toContain(`${REPO} --require-check "build" --cluster --execute`);
  });

  test("a protected repository: no difference, exits 0", async () => {
    const outcome = await runProtect([REPO], harness([readWith(PROTECTED)]).deps);
    expect(outcome.exitCode).toBe(PROTECTION_EXIT_CODES.compliant);
    expect(outcome.lines.join("\n")).toContain("no difference");
  });

  test("refused by the plan: says so, with an exit code of its own", async () => {
    const run = harness([REFUSED]);
    const outcome = await runProtect([REPO, "--cluster", EXECUTE], run.deps);
    expect(outcome.exitCode).toBe(PROTECTION_EXIT_CODES["plan-refused"]);
    expect(outcome.exitCode).not.toBe(PROTECTION_EXIT_CODES.compliant);
    expect(outcome.lines.join("\n")).toContain(PLAN_REFUSED_PHRASE);
    expect(run.applied).toHaveLength(0);
  });

  test("could not be read: exits 2, never 0", async () => {
    const unreadable: DefaultBranchRead = { kind: "unreadable", repo: REPO, reason: "HTTP 401" };
    const outcome = await runProtect([REPO], harness([unreadable]).deps);
    expect(outcome.exitCode).toBe(PROTECTION_EXIT_CODES.undetermined);
  });

  test("no token: nothing is read", async () => {
    const run = harness([readWith(null)], { token: null });
    const outcome = await runProtect([REPO], run.deps);
    expect(outcome.exitCode).toBe(PROTECTION_EXIT_CODES.undetermined);
    expect(run.reads).toHaveLength(0);
  });

  test("with pull requests and no declared check, the checks seen are offered", async () => {
    const run = harness([readWith(null, ["build", "lint"])]);
    const outcome = await runProtect([REPO, "--pull-requests"], run.deps);
    expect(outcome.lines.join("\n")).toContain("build, lint");
  });

  test("wrong arguments, or no repository at all, exit 64 without reading", async () => {
    const run = harness([readWith(null)]);
    expect((await runProtect(["--apply"], run.deps)).exitCode).toBe(USAGE_EXIT_CODE);
    expect((await runProtect([], run.deps)).exitCode).toBe(USAGE_EXIT_CODE);
    expect(run.reads).toHaveLength(0);
  });
});

describe("runProtect, the project in the current directory", () => {
  const project = { ownerRepo: REPO, profile: { clusterFollows: true } };

  test("its declared profile applies when it is the repository asked about", async () => {
    const named = await runProtect([REPO], harness([readWith(PROTECTED)], { project }).deps);
    const implied = await runProtect([], harness([readWith(PROTECTED)], { project }).deps);
    for (const outcome of [named, implied]) {
      expect(outcome.exitCode).toBe(PROTECTION_EXIT_CODES.drift);
      expect(outcome.lines.join("\n")).toContain("require signed commits");
    }
  });

  test("it does not apply to another repository", async () => {
    const outcome = await runProtect([OTHER], harness([readWith(PROTECTED)], { project }).deps);
    expect(outcome.exitCode).toBe(PROTECTION_EXIT_CODES.compliant);
  });
});

describe("runProtect --execute", () => {
  test("creates the rule, reads again, and reports what is live", async () => {
    const run = harness([readWith(null), readWith(PROTECTED)]);
    const outcome = await runProtect([REPO, EXECUTE], run.deps);
    expect(run.applied).toHaveLength(1);
    expect(run.applied[0]).toMatchObject({
      kind: "create",
      input: { pattern: "main", allowsForcePushes: false, allowsDeletions: false },
    });
    expect(run.reads).toEqual([REPO, REPO]);
    expect(outcome.exitCode).toBe(PROTECTION_EXIT_CODES.compliant);
    expect(outcome.lines.at(-1)).toContain("no difference");
  });

  test("a write GitHub accepted that left the branch unchanged is not a success", async () => {
    const run = harness([readWith(null), readWith(null)]);
    const outcome = await runProtect([REPO, EXECUTE], run.deps);
    expect(run.applied).toHaveLength(1);
    expect(outcome.exitCode).toBe(PROTECTION_EXIT_CODES.drift);
  });

  test("a failed write exits 4 and does not claim anything was written", async () => {
    const run = harness([readWith(null)], { apply: { kind: "failed", reason: "HTTP 502" } });
    const outcome = await runProtect([REPO, EXECUTE], run.deps);
    expect(outcome.exitCode).toBe(PROTECTION_EXIT_CODES["apply-failed"]);
    expect(outcome.lines.join("\n")).not.toContain("Written");
    expect(run.reads).toHaveLength(1);
  });

  test("a plan refusal met only when writing still exits 3", async () => {
    const run = harness([readWith(null)], { apply: { kind: "plan-refused", message: UPGRADE } });
    const outcome = await runProtect([REPO, EXECUTE], run.deps);
    expect(outcome.exitCode).toBe(PROTECTION_EXIT_CODES["plan-refused"]);
  });

  test("a protected repository is not written to", async () => {
    const run = harness([readWith(PROTECTED)]);
    const outcome = await runProtect([REPO, EXECUTE], run.deps);
    expect(run.applied).toHaveLength(0);
    expect(outcome.exitCode).toBe(PROTECTION_EXIT_CODES.compliant);
  });
});

test("the token is in no output", async () => {
  for (const argv of [[REPO], [REPO, EXECUTE], [REPO, "--json"]]) {
    const outcome = await runProtect(argv, harness([readWith(null), readWith(PROTECTED)]).deps);
    expect(JSON.stringify(outcome)).not.toContain(TOKEN);
  }
});
