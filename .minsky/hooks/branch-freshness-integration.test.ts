import { describe, expect, test } from "bun:test";
import {
  commitRefusal,
  requestsAllFiles,
  verifyIntegration,
  refusalHeading,
} from "./branch-freshness-integration";
import { computeDiffOverlap, readLocalHistory } from "./check-branch-fresh";
import type { ExecResult, ToolHookInput } from "./types";
import type { FreshnessReason } from "./fire-log";

const MISSING_MAIN = "main-not-integrated";
const DEADLINE = "deadline-reached";
const BRANCH = "task/correction";
const MAIN = "origin/main";
const DESTINATION = `origin/${BRANCH}`;
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const TIP = "c".repeat(40);
const REFS = [HEAD, BASE, TIP].join("\n");
const PENDING = "A  staged\0 M working\0?? new\0";
const PUBLISHED = [
  "ref: refs/heads/main\tHEAD",
  `${BASE}\tHEAD`,
  `${BASE}\trefs/heads/main`,
  `${TIP}\trefs/heads/${BRANCH}`,
].join("\n");
const success = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: "" });
const failure: ExecResult = { exitCode: 128, stdout: "", stderr: "lookup failed" };

function fixture() {
  const marker: string[][] = [];
  const ancestry: string[][] = [];
  const request = {
    repoDir: "/fixture",
    result: {
      currentBranch: BRANCH,
      branchRef: DESTINATION,
      mainRef: MAIN,
      comparisonRan: true,
      blocked: true,
      aheadCount: 2,
      aheadSubjects: [],
      reason: "shared",
      overlap: { overlaps: true, sharedFiles: ["working"] },
    },
    refreshed: true,
    checkedPush: true,
    gitTimeout: 1000,
    fetchTimeout: 1000,
    // The exhausted-budget test overrides this deadline. Other cases use no elapsed-time assumption.
    deadline: Number.MAX_SAFE_INTEGER,
    identifyFile: (file: string) => `stable:${file}`,
    remember: (ref: string, sha: string) => {
      marker.push([ref, sha]);
      return true;
    },
  };
  function read(cmd: string[]): ExecResult {
    const [, , , , operation, first] = cmd;
    switch (operation) {
      case "rev-parse":
        if (first === "--git-dir") return success(".git");
        if (first === "--symbolic-full-name") {
          return success(`refs/remotes/${MAIN}\nrefs/remotes/${DESTINATION}`);
        }
        return success(REFS);
      case "diff-index":
        return success(`:000000 100644 ${HEAD} ${TIP} A\0staged\0`);
      case "status":
        return success(PENDING);
      case "remote":
        return success("file:///fixture/origin");
      case "symbolic-ref":
        return success(`refs/heads/${BRANCH}`);
      case "ls-remote":
        return success(PUBLISHED);
      case "merge-base":
        ancestry.push(cmd.slice(-2));
        return success("");
      default:
        throw new Error("Unexpected command in the read-only proof");
    }
  }
  return { request, read, marker, ancestry };
}

describe("an earlier local integration with pending corrections", () => {
  test("checks both advertised revisions against the same head and retains that exact base", () => {
    const { request, read, marker, ancestry } = fixture();
    expect(verifyIntegration(request, read)).toEqual({ verified: true });
    expect(ancestry).toEqual([
      [BASE, HEAD],
      [TIP, HEAD],
    ]);
    expect(marker).toEqual([[MAIN, BASE]]);
  });

  test("an incomplete comparison, lost budget or uncertain fetch cannot supply proof", () => {
    const { request, read, marker } = fixture();
    for (const changed of [
      { refreshed: false },
      { checkedPush: false },
      { deadline: 0 },
      { result: { ...request.result, comparisonRan: false } },
      {
        result: {
          ...request.result,
          overlap: { ...request.result.overlap, undetermined: "failed" },
        },
      },
      { result: { ...request.result, branchRef: MAIN } },
    ]) {
      expect(verifyIntegration({ ...request, ...changed }, read).verified).toBe(false);
    }
    expect(marker).toEqual([]);
  });

  test("retaining the exact base is required for a commit", () => {
    const { request, read } = fixture();
    expect(verifyIntegration({ ...request, remember: () => false }, read).verified).toBe(false);
  });

  const faults: Array<[string, (cmd: string[]) => ExecResult]> = [
    [
      "remote branch advanced",
      (cmd) =>
        cmd.includes("merge-base") && cmd.includes(TIP) ? { ...failure, exitCode: 1 } : success(""),
    ],
    ["ancestry error", () => failure],
    ["ancestry timeout", () => ({ ...success(""), timedOut: true })],
  ];
  for (const [name, fault] of faults) {
    test(name, () => {
      const { request, read, marker } = fixture();
      const result = verifyIntegration(request, (cmd) =>
        cmd.includes("merge-base") ? fault(cmd) : read(cmd)
      );
      expect(result.verified).toBe(false);
      expect(marker).toEqual([]);
    });
  }

  for (const [label, command, output] of [
    ["conflicted index", "status", "UU conflict\0"],
    ["working and staged versions", "status", "MM same\0"],
    ["staged deletion and a replacement", "status", "D  same\0?? same\0"],
    ["ambiguous destination", "remote", "one\ntwo"],
    ["wrong branch", "symbolic-ref", "refs/heads/another"],
    ["missing remote branch", "ls-remote", PUBLISHED.split("\n").slice(0, 3).join("\n")],
    ["different advertised tip", "ls-remote", PUBLISHED.replace(TIP, HEAD)],
    ["changed default", "ls-remote", PUBLISHED.replace("heads/main", "heads/another")],
  ] as const) {
    test(`refuses ${label}`, () => {
      const { request, read, marker } = fixture();
      expect(
        verifyIntegration(request, (cmd) => (cmd.includes(command) ? success(output) : read(cmd)))
          .verified
      ).toBe(false);
      expect(marker).toEqual([]);
    });
  }

  test("a different staged object alone invalidates the proof", () => {
    const { request, read, marker, ancestry } = fixture();
    const result = verifyIntegration(request, (cmd) => {
      const original = read(cmd);
      return ancestry.length && cmd.includes("diff-index")
        ? success(original.stdout.replace(TIP, BASE))
        : original;
    });
    expect(result.verified).toBe(false);
    expect(marker).toEqual([]);
  });

  test("an unreadable file or index never yields an integration marker", () => {
    const { request, read, marker } = fixture();
    expect(verifyIntegration({ ...request, identifyFile: () => null }, read).verified).toBe(false);
    expect(
      verifyIntegration(request, (cmd) => (cmd.includes("diff-index") ? failure : read(cmd)))
        .verified
    ).toBe(false);
    expect(marker).toEqual([]);
  });

  test("a ref moving during the proof cannot replace the verified marker", () => {
    const { request, read, marker, ancestry } = fixture();
    const result = verifyIntegration(request, (cmd) => {
      const original = read(cmd);
      return ancestry.length && original.stdout === REFS
        ? success(REFS.replace(BASE, TIP))
        : original;
    });
    expect(result.verified).toBe(false);
    expect(marker).toEqual([]);
  });
});

const call: ToolHookInput = {
  tool_name: "mcp__minsky__session_commit",
  tool_input: { sessionId: "example", all: true, message: "fix tests" },
  hook_event_name: "PreToolUse",
  session_id: "test",
  cwd: "/fixture",
};

test("only the explicit all-files workspace commit is eligible", () => {
  expect(requestsAllFiles(call)).toBe(true);
  for (const flags of [
    { all: false },
    { message: "" },
    { noStage: true },
    { amend: true },
    { noFiles: true },
    { overrideReason: "reason" },
  ]) {
    expect(requestsAllFiles({ ...call, tool_input: { ...call.tool_input, ...flags } })).toBe(false);
  }
  for (const tool_name of ["mcp__minsky__session_pr_create", "mcp__minsky__session_pr_edit"]) {
    expect(requestsAllFiles({ ...call, tool_name })).toBe(false);
  }
});

describe("the first observed reason for a refused commit", () => {
  const reason = (overrides: Partial<Parameters<typeof commitRefusal>[0]>) =>
    commitRefusal({
      input: call,
      result: fixture().request.result,
      named: true,
      refreshed: true,
      checkedPush: true,
      pushStarted: true,
      checkedHistory: true,
      localHasMain: true,
      missingMainConfirmed: false,
      integration: undefined,
      ...overrides,
    });

  test("distinguishes skipped checks, inconclusive reads and observed negatives", () => {
    const { request } = fixture();
    const { result } = request;
    const noPush = { pushStarted: false, checkedPush: false };
    expect(reason({ named: false })).toBe("workspace-unnamed");
    expect(reason({ refreshed: false, checkedPush: false })).toBe("refresh-failed");
    expect(reason({ result: { ...result, comparisonRan: false }, ...noPush })).toBe(
      "comparison-skipped"
    );
    for (const undetermined of [
      "invented private output",
      "working-tree probe failed: private detail",
    ]) {
      const unknown = { ...result, overlap: { ...result.overlap, undetermined } };
      expect(reason({ result: unknown, ...noPush })).toBe("overlap-unknown");
    }
    expect(reason(noPush)).toBe("push-check-skipped");
    // An existing overlap must not hide a later failed push comparison.
    expect(reason({ checkedPush: false, localHasMain: false })).toBe("push-check-failed");
    expect(reason({ checkedHistory: false, localHasMain: null })).toBe("history-skipped");
    expect(reason({ localHasMain: null })).toBe("history-unknown");
    expect(reason({ localHasMain: false, missingMainConfirmed: true })).toBe(MISSING_MAIN);
    expect(reason({ input: { ...call, tool_input: { all: false } } })).toBe("unsupported-commit");
    expect(
      reason({ input: { ...call, tool_name: "mcp__minsky__session_pr_create" } })
    ).toBeUndefined();
    expect(reason({})).toBe("unknown");
  });

  test("names only known initial probes, even if later checks did not run", () => {
    const { request } = fixture();
    const { result } = request;
    const probes = [
      ["branch", "branch-diff-failed"],
      ["main", "main-diff-failed"],
      ["status", "working-tree-failed"],
    ] as const;
    for (const [failed, expected] of probes) {
      // Use the actual overlap result so a change to its wording cannot hide a failed probe.
      const overlap = computeDiffOverlap(request.repoDir, DESTINATION, MAIN, request.gitTimeout, {
        filesChangedInRange: (_, range) => {
          const side = range === `${MAIN}...${DESTINATION}` ? "branch" : "main";
          return side === failed ? null : [];
        },
        workingTreeFiles: () => (failed === "status" ? null : []),
      });
      expect(
        reason({
          result: { ...result, overlap },
          pushStarted: false,
          checkedPush: false,
        })
      ).toBe(expected);
    }
  });

  // Keep the same successful Git output in each case. Only the warning changes.
  const warnings = [
    ["symbolic-ref", 1, "snapshot-warning"],
    ["status", 1, "status-warning"],
    ["diff-index", 1, "index-warning"],
    ["ls-remote", 1, "advertisement-warning"],
    ["merge-base", 1, "main-ancestry-warning"],
    ["merge-base", 2, "topic-ancestry-warning"],
    ["status", 2, "recheck-warning"],
  ] as const;
  for (const [operation, occurrence, expected] of warnings) {
    test(`exit zero with stderr at ${expected} still denies without retaining output`, () => {
      const { request, read, marker } = fixture();
      let seen = 0;
      const sentinel = "invented private Git diagnostic";
      const integration = verifyIntegration(request, (cmd) => {
        const result = read(cmd);
        if (cmd[4] !== operation || ++seen !== occurrence) return result;
        return { ...result, stderr: sentinel };
      });
      expect(integration.verified).toBe(false);
      expect(marker).toEqual([]);
      expect(seen).toBe(occurrence);
      expect(JSON.stringify(integration)).not.toContain(sentinel);
      const code = reason({ integration });
      expect(code).toBe(expected);
      if (!code) throw new Error("missing refusal code");
      expect(refusalHeading(code)).not.toContain(sentinel);
    });
  }

  const notAncestor = { ...success(""), exitCode: 1 };
  const cases: Array<[FreshnessReason, string, ExecResult]> = [
    ["checkout-unverified", "symbolic-ref", success("refs/heads/another")],
    ["origin-unverified", "remote", success("one\ntwo")],
    ["pending-unverified", "status", success("UU unresolved\0")],
    ["refs-unverified", "rev-parse", failure],
    ["advertisement-unavailable", "ls-remote", failure],
    ["advertisement-mismatch", "ls-remote", success(PUBLISHED.replace(TIP, HEAD))],
    ["ancestry-unknown", "merge-base", failure],
    ["tip-not-integrated", "merge-base", notAncestor],
    [DEADLINE, "merge-base", { ...failure, timedOut: true }],
  ];
  for (const [expected, operation, response] of cases) {
    test(expected, () => {
      const { request, read, marker } = fixture();
      const integration = verifyIntegration(request, (cmd) => {
        if (cmd[4] !== operation || (operation === "rev-parse" && cmd[5] === "--git-dir"))
          return read(cmd);
        return response;
      });
      expect(integration.verified).toBe(false);
      expect(marker).toEqual([]);
      const code = reason({ integration });
      expect(code).toBe(expected);
      if (!code) throw new Error("missing refusal code");
      expect(refusalHeading(code)).not.toContain(failure.stderr);
    });
  }

  test("early ancestry keeps the decision but reports a diagnostic on exit one as inconclusive", () => {
    for (const stderr of ["", "private diagnostic"]) {
      const observation = readLocalHistory("/fixture", MAIN, 1000, (cmd) => {
        expect(cmd.slice(-4)).toEqual(["merge-base", "--is-ancestor", MAIN, "HEAD"]);
        return { ...success(""), exitCode: 1, stderr };
      });
      expect(observation.localHasMain).toBe(false);
      expect(reason(observation)).toBe(stderr ? "history-unknown" : MISSING_MAIN);
    }
  });

  test("only a clean early negative proves main is absent", () => {
    expect(reason({ localHasMain: false, missingMainConfirmed: false })).toBe("history-unknown");
    expect(reason({ localHasMain: false, missingMainConfirmed: true })).toBe(MISSING_MAIN);
  });

  for (const second of [false, true]) {
    test(`file deadline on the ${second ? "repeat" : "first"} snapshot is explicit`, () => {
      for (const expired of [false, true]) {
        const { request, read, marker, ancestry } = fixture();
        const integration = verifyIntegration(
          {
            ...request,
            identifyFile: (file) => {
              if (second && !ancestry.length) return request.identifyFile(file);
              return expired ? { timedOut: true } : null;
            },
          },
          read
        );
        expect(integration.verified).toBe(false);
        expect(marker).toEqual([]);
        expect(ancestry).toHaveLength(second ? 2 : 0);
        const failed = second ? "recheck-unavailable" : "pending-unverified";
        expect(reason({ integration })).toBe(expired ? DEADLINE : failed);
      }
    });
  }

  test("reports a failed repeat read separately from an actual change", () => {
    for (const missing of [false, true]) {
      const { request, read, ancestry, marker } = fixture();
      const integration = verifyIntegration(request, (cmd) => {
        if (!ancestry.length || cmd[4] !== "status") return read(cmd);
        return missing ? failure : success("?? changed\0");
      });
      expect(integration.verified).toBe(false);
      expect(reason({ integration })).toBe(missing ? "recheck-unavailable" : "checkout-changed");
      expect(marker).toEqual([]);
    }
  });

  test("separates an expired deadline, incomplete comparison and failed marker", () => {
    const { request, read, marker } = fixture();
    const expired = verifyIntegration({ ...request, deadline: 0 }, read);
    expect(reason({ integration: expired })).toBe(DEADLINE);
    const incomplete = verifyIntegration(
      { ...request, result: { ...request.result, branchRef: MAIN } },
      read
    );
    expect(reason({ integration: incomplete })).toBe("comparison-incomplete");
    const unrecorded = verifyIntegration({ ...request, remember: () => false }, read);
    expect(reason({ integration: unrecorded })).toBe("marker-failed");
    expect(marker).toEqual([]);
  });
});
