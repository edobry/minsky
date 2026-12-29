import { describe, expect, test } from "bun:test";
import { requestsAllFiles, verifyIntegration } from "./branch-freshness-integration";
import type { ExecResult, ToolHookInput } from "./types";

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

test("only the explicit all-files workspace commit is eligible", () => {
  const call: ToolHookInput = {
    tool_name: "mcp__minsky__session_commit",
    tool_input: { sessionId: "example", all: true, message: "fix tests" },
    hook_event_name: "PreToolUse",
    session_id: "test",
    cwd: "/fixture",
  };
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
