import { describe, expect, test } from "bun:test";
import type { ApplyResult, ProtectionMutation } from "@minsky/domain/doctor/default-branch-live";
import {
  PLAN_REFUSED_PHRASE,
  PROTECTION_EXIT_CODES,
  type BranchRules,
  type DefaultBranchRead,
} from "@minsky/domain/doctor/default-branch-standard";
import {
  USAGE_EXIT_CODE,
  parseArgs,
  readProjectFrom,
  runProtect,
  type ProjectIo,
  type ProjectRead,
  type ProtectDeps,
} from "./protect-default-branch";

const REPO = "edobry/peezombie.me";
const OTHER = "edobry/another";
const TOKEN = "script-token-never-shown";
const EXECUTE = "--execute";
const DECLARED_HERE = "[declared in this project's .minsky/config.yaml]";
const NO_PROJECT: ProjectRead = {
  ownerRepo: null,
  otherHost: false,
  profile: {},
  declaration: { kind: "none" },
};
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
    rulePattern: rules ? "main" : null,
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
    project?: ProjectRead;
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
      readProject: () => options.project ?? NO_PROJECT,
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
  const project: ProjectRead = {
    ownerRepo: REPO,
    otherHost: false,
    profile: { clusterFollows: true },
    declaration: { kind: "read" },
  };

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

describe("runProtect, a declaration that could not be used", () => {
  const unusable: ProjectRead = {
    ownerRepo: REPO,
    otherHost: false,
    profile: {},
    declaration: { kind: "unusable", reason: "clusterFollows: expected boolean" },
  };

  test("exits 2 without reading: the branch is not judged against the flags alone", async () => {
    // This rule meets the base standard, so judging it with an empty profile would exit 0.
    const run = harness([readWith(PROTECTED)], { project: unusable });
    for (const argv of [[], [REPO], [REPO, EXECUTE]]) {
      const outcome = await runProtect(argv, run.deps);
      expect(outcome.exitCode).toBe(PROTECTION_EXIT_CODES.undetermined);
      expect(outcome.lines.join("\n")).toContain("clusterFollows: expected boolean");
    }
    expect(run.reads).toHaveLength(0);
    expect(run.applied).toHaveLength(0);
  });

  test("another repository is not held up by this project's declaration", async () => {
    const run = harness([readWith(PROTECTED)], { project: unusable });
    expect((await runProtect([OTHER], run.deps)).exitCode).toBe(PROTECTION_EXIT_CODES.compliant);
  });

  test("the profile is said to be declared here only when a declaration was read", async () => {
    const none: ProjectRead = { ...unusable, declaration: { kind: "none" } };
    const read: ProjectRead = { ...unusable, declaration: { kind: "read" } };
    const without = await runProtect([], harness([readWith(PROTECTED)], { project: none }).deps);
    const withIt = await runProtect([], harness([readWith(PROTECTED)], { project: read }).deps);
    expect(without.lines[0]).not.toContain(DECLARED_HERE);
    expect(withIt.lines[0]).toContain(DECLARED_HERE);
  });
});

describe("readProjectFrom", () => {
  const TOP = "/work/app";
  const CONFIG = `${TOP}/.minsky/config.yaml`;
  const GITHUB_ORIGIN = "git@github.com:acme/app.git";

  /** A checkout at TOP with the given config text (null: no config file). */
  function io(config: string | null, origin: string | null = GITHUB_ORIGIN): ProjectIo {
    return {
      origin: () => origin,
      exists: (path) => path === `${TOP}/.git` || (config !== null && path === CONFIG),
      readText: (path) => {
        if (config === null || path !== CONFIG) throw new Error(`unexpected read of ${path}`);
        return config;
      },
    };
  }
  const declaring = (block: string) => `repository:\n  defaultBranchProtection:\n${block}`;

  test("from a subdirectory, the declaration at the top of the checkout is found", () => {
    const project = readProjectFrom(
      `${TOP}/scripts/lib`,
      io(declaring("    clusterFollows: true\n"))
    );
    expect(project).toEqual({
      ownerRepo: "acme/app",
      otherHost: false,
      profile: { clusterFollows: true },
      declaration: { kind: "read" },
    });
  });

  test("a wrong value is unusable, with the key named, and is not read as an empty profile", () => {
    const project = readProjectFrom(TOP, io(declaring('    clusterFollows: "yes"\n')));
    expect(project.declaration.kind).toBe("unusable");
    expect(JSON.stringify(project.declaration)).toContain("clusterFollows");
    expect(project.ownerRepo).toBe("acme/app");
  });

  test("a config that is not YAML is unusable", () => {
    const project = readProjectFrom(TOP, io("repository: [unclosed\n  x: {"));
    expect(project.declaration.kind).toBe("unusable");
  });

  test("no config, or no such block, declares nothing", () => {
    expect(readProjectFrom(TOP, io(null)).declaration).toEqual({ kind: "none" });
    const other = readProjectFrom(TOP, io("repository:\n  backend: github\n"));
    expect(other.declaration).toEqual({ kind: "none" });
  });

  test("a misspelled key is kept, so the run ends undetermined and names it", async () => {
    const project = readProjectFrom(`${TOP}/scripts`, io(declaring("    clusterFollow: true\n")));
    expect(project.declaration.kind).toBe("read");
    const outcome = await runProtect([], harness([readWith(PROTECTED)], { project }).deps);
    expect(outcome.exitCode).toBe(PROTECTION_EXIT_CODES.undetermined);
    expect(outcome.lines.join("\n")).toContain("`clusterFollow`");
  });

  test("an ssh:// origin names the repository, so its declaration applies", () => {
    for (const origin of [
      "ssh://git@github.com/acme/app.git",
      "ssh://git@github.com:22/acme/app",
    ]) {
      const project = readProjectFrom(TOP, io(declaring("    clusterFollows: true\n"), origin));
      expect(project).toMatchObject({
        ownerRepo: "acme/app",
        otherHost: false,
        profile: { clusterFollows: true },
      });
    }
  });

  test("an origin on another host names no GitHub repository", async () => {
    const project = readProjectFrom(TOP, io(null, "git@gitlab.com:acme/app.git"));
    expect(project).toMatchObject({ ownerRepo: null, otherHost: true });
    const run = harness([readWith(null)], { project });
    const outcome = await runProtect([EXECUTE], run.deps);
    expect(outcome.exitCode).toBe(USAGE_EXIT_CODE);
    expect(outcome.lines[0]).toContain("not on github.com");
    expect(run.reads).toHaveLength(0);
  });
});

describe("runProtect, a rule whose pattern covers other branches", () => {
  const wide: DefaultBranchRead = {
    ...readWith({ ...PROTECTED, allowsForcePushes: true }),
    rulePattern: "*",
  } as DefaultBranchRead;

  test("the preview says that --execute would leave it", async () => {
    const outcome = await runProtect([REPO], harness([wide]).deps);
    const text = outcome.lines.join("\n");
    expect(outcome.exitCode).toBe(PROTECTION_EXIT_CODES.drift);
    expect(text).toContain("`--execute` would leave as it is: forbid force pushes");
    expect(text).toContain('the pattern "*"');
    expect(outcome.lines.at(-1)).toContain("would write nothing here");
  });

  test("--execute writes nothing, and the exit code stays 'differs'", async () => {
    const run = harness([wide]);
    const outcome = await runProtect([REPO, EXECUTE], run.deps);
    expect(run.applied).toHaveLength(0);
    expect(outcome.exitCode).toBe(PROTECTION_EXIT_CODES.drift);
    expect(outcome.lines.join("\n")).toContain("Left as it is: forbid force pushes");
  });
});

describe("runProtect --json", () => {
  test("carries what was left unwritten and how the write ended", async () => {
    const wide = { ...readWith({ ...PROTECTED, allowsForcePushes: true }), rulePattern: "*" };
    const left = await runProtect([REPO, EXECUTE], harness([wide as DefaultBranchRead]).deps);
    expect(left.json?.left).toMatchObject([{ wanted: "forbid force pushes" }]);
    expect(left.json?.apply).toEqual({ kind: "nothing-to-write" });

    const failure: ApplyResult = { kind: "failed", reason: "HTTP 502" };
    const failed = await runProtect(
      [REPO, EXECUTE],
      harness([readWith(null)], { apply: failure }).deps
    );
    expect(failed.json).toMatchObject({ executed: false, apply: failure });
  });

  test("the outcomes that end before a read have a JSON form too", async () => {
    const usage = await runProtect(["--apply"], harness([readWith(null)]).deps);
    expect(usage.json).toEqual({ error: "unknown option --apply" });
    const noToken = await runProtect([REPO], harness([readWith(null)], { token: null }).deps);
    expect(noToken.json).toMatchObject({ repo: REPO, verdict: { kind: "undetermined" } });
  });
});

test("the token is in no output", async () => {
  for (const argv of [[REPO], [REPO, EXECUTE], [REPO, "--json"]]) {
    const outcome = await runProtect(argv, harness([readWith(null), readWith(PROTECTED)]).deps);
    expect(JSON.stringify(outcome)).not.toContain(TOKEN);
  }
});
