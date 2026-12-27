#!/usr/bin/env bun
// Tests for the shared PR-data fetch layer (mt#2617).
//
// Scope: this file tests the NEW consolidation surface (resolvePrMetaForTask,
// fetchPrContext, fetchCheckRunsRaw/fetchBranchProtectionRaw/fetchReviewsRaw,
// resolvePrRefByBranch, resolvePrBodyFromTask, fetchPrBody, withCallCounter).
// The MOVED-verbatim back-compat surface (parseGitHubRemoteUrl,
// deriveRepoFromGit, makeProdPrDeps/fetchPrFiles) keeps its
// existing coverage in require-execution-evidence-before-merge.test.ts via
// re-export — duplicating that coverage here would test the same code twice.

import { describe, expect, it } from "bun:test";
import {
  withCallCounter,
  fetchPrMetaByBranch,
  fetchPrMetaByNumber,
  resolvePrMetaForTask,
  resolvePrRefByBranch,
  fetchCheckRunsRaw,
  fetchBranchProtectionRaw,
  fetchReviewsRaw,
  fetchPrBody,
  resolvePrBodyFromTask,
  fetchPrContext,
  retryUnansweredLookup,
  formatContextFailureWarnings,
  fetchMergeBaseSha,
  fetchFileSizeAtRef,
  isGhTransportClassFailure,
  fetchCheckRunsViaForgeCli,
  type ExecFn,
  type PrContextFailure,
} from "./pr-context";

const REPO = "edobry/minsky";
const TASK = "mt#2617";
const CWD = "/tmp";
const GH_503_STDERR = "gh: Service Unavailable (HTTP 503)";
const GH_404_STDERR = "gh: Not Found (HTTP 404)";

const PR_TITLE = "feat: consolidate PR fetch";
const FILES_ENDPOINT_MATCH = "pulls/1234/files";

const PR_META_JSON = JSON.stringify({
  number: 1234,
  title: PR_TITLE,
  body: "## Summary\n\nConsolidates the fetch layer.",
  headSha: "abc1234def",
  baseBranch: "main",
  author: "app/minsky-ai",
});

/** Builds an ExecFn that returns canned responses based on command prefix (matches
 * the makeExecFn helper pattern used in require-execution-evidence-before-merge.test.ts). */
function makeExecFn(responses: Array<{ match: string; exitCode: number; stdout: string }>): ExecFn {
  return (cmd: string[]) => {
    const joined = cmd.join(" ");
    for (const r of responses) {
      if (joined.includes(r.match)) {
        return { exitCode: r.exitCode, stdout: r.stdout, stderr: "" };
      }
    }
    return { exitCode: 1, stdout: "", stderr: "no match" };
  };
}

// ---------------------------------------------------------------------------
// withCallCounter
// ---------------------------------------------------------------------------

describe("withCallCounter", () => {
  it("starts at zero", () => {
    const { count } = withCallCounter(() => ({ exitCode: 0, stdout: "", stderr: "" }));
    expect(count()).toBe(0);
  });

  it("increments once per exec invocation", () => {
    const { exec, count } = withCallCounter(() => ({ exitCode: 0, stdout: "", stderr: "" }));
    exec(["gh", "pr", "view"]);
    exec(["gh", "api", "x"]);
    expect(count()).toBe(2);
  });

  it("forwards the call to the wrapped exec fn", () => {
    let seen: string[] | null = null;
    const { exec } = withCallCounter((cmd) => {
      seen = cmd;
      return { exitCode: 0, stdout: "ok", stderr: "" };
    });
    const result = exec(["gh", "pr", "view"]);
    // Cast back to the declared union (mt#2900): `seen` is assigned only inside
    // the exec callback, so CFA narrows it to `null` at this read.
    expect(seen as string[] | null).toEqual(["gh", "pr", "view"]);
    expect(result.stdout).toBe("ok");
  });
});

// ---------------------------------------------------------------------------
// fetchPrMetaBy* — single-call meta resolution
// ---------------------------------------------------------------------------

describe("fetchPrMetaByBranch", () => {
  it("returns the whole metadata object from ONE gh call", () => {
    const { exec, count } = withCallCounter(
      makeExecFn([{ match: "pr list", exitCode: 0, stdout: PR_META_JSON }])
    );
    expect(fetchPrMetaByBranch(REPO, "task/mt-2617", { cwd: CWD, exec })).toEqual({
      number: 1234,
      title: PR_TITLE,
      body: "## Summary\n\nConsolidates the fetch layer.",
      headSha: "abc1234def",
      baseBranch: "main",
      author: "app/minsky-ai",
    });
    expect(count()).toBe(1);
  });

  it("returns null when gh fails, or answers something that is not a pull request", () => {
    for (const answer of [
      { exitCode: 1, stdout: "" },
      { exitCode: 0, stdout: "not json" },
      { exitCode: 0, stdout: JSON.stringify({ number: 1 }) },
    ]) {
      const exec = makeExecFn([{ match: "pr list", ...answer }]);
      expect(fetchPrMetaByBranch(REPO, "task/mt-2617", { cwd: CWD, exec })).toBeNull();
    }
  });

  it("parses meta from a gh pr list --head call", () => {
    const exec = makeExecFn([{ match: "pr list", exitCode: 0, stdout: PR_META_JSON }]);
    const meta = fetchPrMetaByBranch(REPO, "task/mt-2617", { cwd: CWD, exec });
    expect(meta?.number).toBe(1234);
    expect(meta?.baseBranch).toBe("main");
  });

  it("returns null when no PR matches (jq .[0] on empty array -> 'null')", () => {
    const exec = makeExecFn([{ match: "pr list", exitCode: 0, stdout: "null" }]);
    expect(fetchPrMetaByBranch(REPO, "task/mt-2617", { cwd: CWD, exec })).toBeNull();
  });

  it("includes the branch name in the command", () => {
    let seenCmd: string[] = [];
    const exec: ExecFn = (cmd) => {
      seenCmd = cmd;
      return { exitCode: 0, stdout: PR_META_JSON, stderr: "" };
    };
    fetchPrMetaByBranch(REPO, "task/mt-2617", { cwd: CWD, exec });
    expect(seenCmd.join(" ")).toContain("task/mt-2617");
  });
});

describe("fetchPrMetaByNumber", () => {
  it("parses meta from a gh pr view <n> call", () => {
    const exec = makeExecFn([{ match: "pr view 1234", exitCode: 0, stdout: PR_META_JSON }]);
    const meta = fetchPrMetaByNumber(REPO, 1234, { cwd: CWD, exec });
    expect(meta?.number).toBe(1234);
  });
});

// ---------------------------------------------------------------------------
// resolvePrMetaForTask — PR number and metadata in one lookup
// ---------------------------------------------------------------------------

describe("resolvePrMetaForTask", () => {
  it("resolves by the task's own branch in ONE call", () => {
    const { exec, count } = withCallCounter(
      makeExecFn([{ match: "--head task/mt-2617 ", exitCode: 0, stdout: PR_META_JSON }])
    );
    const { meta, warning } = resolvePrMetaForTask(REPO, TASK, { cwd: CWD, exec });
    expect(meta?.number).toBe(1234);
    expect(warning).toBeUndefined();
    expect(count()).toBe(1);
  });

  it("never takes the pull request of the folder in cwd for the task's", () => {
    // Replaces the "current branch first" order. The real gh refuses that first lookup, so it
    // never answered; this fake answers it, to show that an answer would no longer count.
    const otherTasksPr = JSON.stringify({ ...JSON.parse(PR_META_JSON), number: 9 });
    const { exec, count } = withCallCounter(
      makeExecFn([
        { match: "pr view --repo", exitCode: 0, stdout: otherTasksPr },
        { match: "pr list", exitCode: 0, stdout: PR_META_JSON },
      ])
    );
    const { meta, warning } = resolvePrMetaForTask(REPO, TASK, { cwd: CWD, exec });
    expect(meta?.number).toBe(1234);
    expect(warning).toBeUndefined();
    expect(count()).toBe(1);
  });

  it("returns a warning that names the branch it looked for", () => {
    const exec = makeExecFn([{ match: "pr list", exitCode: 1, stdout: "" }]);
    const { meta, warning } = resolvePrMetaForTask(REPO, TASK, { cwd: CWD, exec });
    expect(meta).toBeNull();
    expect(warning).toContain("gh pr list --head task/mt-2617");
  });
});

// ---------------------------------------------------------------------------
// resolvePrRefByBranch — review-gate's string-typed {pr, headSha, baseBranch}
// ---------------------------------------------------------------------------

describe("resolvePrRefByBranch", () => {
  it("returns pr/headSha/baseBranch as strings in ONE call", () => {
    const { exec, count } = withCallCounter(
      makeExecFn([{ match: "pr list", exitCode: 0, stdout: PR_META_JSON }])
    );
    const ref = resolvePrRefByBranch(REPO, "task/mt-2617", { cwd: CWD, exec });
    expect(ref).toEqual({
      status: "found",
      pr: "1234",
      headSha: "abc1234def",
      baseBranch: "main",
      author: "app/minsky-ai",
    });
    expect(count()).toBe(1);
  });

  it("asks gh for the author and reads its login", () => {
    let command = "";
    resolvePrRefByBranch(REPO, "task/mt-2617", {
      cwd: CWD,
      exec: (args) => {
        command = args.join(" ");
        return { exitCode: 0, stdout: PR_META_JSON, stderr: "" };
      },
    });
    expect(command).toContain("headRefOid,baseRefName,author");
    expect(command).toContain("author: .author.login");
  });

  it("tells an answer without a pull request apart from no answer", () => {
    // The object is what gh 2.108.0 prints for a branch without an open pull request.
    const none = { baseBranch: null, body: "", headSha: null, number: null, title: null };
    const lookup = (result: ReturnType<ExecFn>) =>
      resolvePrRefByBranch(REPO, "task/mt-2617", { cwd: CWD, exec: () => result });
    for (const stdout of [JSON.stringify(none), "null"])
      expect(lookup({ exitCode: 0, stdout, stderr: "" })).toEqual({ status: "none" });

    expect(lookup({ exitCode: 1, stdout: "", stderr: `${GH_503_STDERR}\nmore` })).toEqual({
      status: "failed",
      error: GH_503_STDERR,
    });
    for (const result of [
      { exitCode: 0, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "<html>", stderr: "" },
      { exitCode: 0, stdout: JSON.stringify({ number: 1 }), stderr: "" },
      { exitCode: 0, stdout: JSON.stringify(none), stderr: "", timedOut: true },
    ])
      expect(lookup(result).status).toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// fetchCheckRunsRaw / fetchBranchProtectionRaw / fetchReviewsRaw — single-call
// raw fetch, caller parses.
// ---------------------------------------------------------------------------

describe("fetchCheckRunsRaw", () => {
  it("requests per_page=100 (so ONE fetch covers presence + name-filter + full-enumeration)", () => {
    let seenCmd: string[] = [];
    const exec: ExecFn = (cmd) => {
      seenCmd = cmd;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    };
    fetchCheckRunsRaw(REPO, "abc123", { cwd: CWD, exec });
    const joined = seenCmd.join(" ");
    expect(joined).toContain("check-runs?per_page=100");
    expect(joined).not.toContain("check_name=");
  });

  it("issues exactly one gh call regardless of how many consumers parse the result", () => {
    const { exec, count } = withCallCounter(() => ({ exitCode: 0, stdout: "{}", stderr: "" }));
    const raw = fetchCheckRunsRaw(REPO, "abc123", { cwd: CWD, exec });
    // Simulate three consumers (presence / bundle-boot / required-checks) all
    // parsing the SAME raw result without triggering additional fetches.
    JSON.parse(raw.stdout || "{}");
    JSON.parse(raw.stdout || "{}");
    JSON.parse(raw.stdout || "{}");
    expect(count()).toBe(1);
  });

  it("green path unchanged: no fallback call, no viaFallback flag, when gh succeeds (mt#2888)", () => {
    const { exec, count } = withCallCounter(() => ({
      exitCode: 0,
      stdout: '{"total_count":0,"check_runs":[]}',
      stderr: "",
    }));
    const result = fetchCheckRunsRaw(REPO, "abc123", { cwd: CWD, exec });
    expect(count()).toBe(1);
    expect(result.viaFallback).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// isGhTransportClassFailure (mt#2888)
// ---------------------------------------------------------------------------

describe("isGhTransportClassFailure", () => {
  it("classifies a timeout as transport-class", () => {
    expect(isGhTransportClassFailure({ exitCode: 1, stdout: "", stderr: "", timedOut: true })).toBe(
      true
    );
  });

  it("classifies a 5xx status suffix as transport-class", () => {
    expect(isGhTransportClassFailure({ exitCode: 1, stdout: "", stderr: GH_503_STDERR })).toBe(
      true
    );
  });

  it("classifies gh's own JSON-decode failure on an HTML body as transport-class (recorded incident text)", () => {
    expect(
      isGhTransportClassFailure({
        exitCode: 1,
        stdout: "",
        stderr: "invalid character '<' looking for beginning of value",
      })
    ).toBe(true);
  });

  it("does NOT classify a genuine 404 as transport-class", () => {
    expect(isGhTransportClassFailure({ exitCode: 1, stdout: "", stderr: GH_404_STDERR })).toBe(
      false
    );
  });

  it("does NOT classify success as transport-class", () => {
    expect(isGhTransportClassFailure({ exitCode: 0, stdout: "{}", stderr: "" })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// fetchCheckRunsViaForgeCli (mt#2888)
// ---------------------------------------------------------------------------

describe("fetchCheckRunsViaForgeCli", () => {
  const FORGE_CLI_RESULT = JSON.stringify({
    success: true,
    allPassed: true,
    summary: { total: 1, passed: 1, failed: 0, pending: 0 },
    checks: [{ name: "build", status: "completed", conclusion: "success", url: null }],
  });

  it("invokes `minsky forge check_runs_list <sha>` (positional arg, no --sha flag)", () => {
    let seenCmd: string[] = [];
    const exec: ExecFn = (cmd) => {
      seenCmd = cmd;
      return { exitCode: 0, stdout: FORGE_CLI_RESULT, stderr: "" };
    };
    fetchCheckRunsViaForgeCli("abc123", { cwd: CWD, exec });
    expect(seenCmd).toEqual(["minsky", "forge", "check_runs_list", "abc123"]);
  });

  it("synthesizes a gh-api-shaped {total_count, check_runs[]} result from the forge CLI's checks[]", () => {
    const exec: ExecFn = () => ({ exitCode: 0, stdout: FORGE_CLI_RESULT, stderr: "" });
    const result = fetchCheckRunsViaForgeCli("abc123", { cwd: CWD, exec });
    expect(result).not.toBeNull();
    const parsed = JSON.parse(result?.stdout ?? "{}");
    expect(parsed.total_count).toBe(1);
    expect(parsed.check_runs[0]).toMatchObject({
      name: "build",
      status: "completed",
      conclusion: "success",
    });
  });

  it("returns null when the CLI itself fails", () => {
    const exec: ExecFn = () => ({ exitCode: 1, stdout: "", stderr: "minsky: not found" });
    expect(fetchCheckRunsViaForgeCli("abc123", { cwd: CWD, exec })).toBeNull();
  });

  it("returns null on unparseable CLI output", () => {
    const exec: ExecFn = () => ({ exitCode: 0, stdout: "not json", stderr: "" });
    expect(fetchCheckRunsViaForgeCli("abc123", { cwd: CWD, exec })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// fetchCheckRunsRaw — forge-CLI fallback integration (mt#2888, absorbed
// mt#2887/mt#2892 acceptance tests)
// ---------------------------------------------------------------------------

describe("fetchCheckRunsRaw — forge-CLI fallback on gh transport failure", () => {
  const FORGE_CLI_GREEN = JSON.stringify({
    success: true,
    allPassed: true,
    summary: { total: 1, passed: 1, failed: 0, pending: 0 },
    checks: [{ name: "build", status: "completed", conclusion: "success", url: null }],
  });

  it("stub gh 503 + forge fallback green -> returns the fallback result with viaFallback:true", () => {
    const exec: ExecFn = (cmd) => {
      if (cmd[0] === "gh") {
        return { exitCode: 1, stdout: "", stderr: GH_503_STDERR };
      }
      if (cmd[0] === "minsky") {
        return { exitCode: 0, stdout: FORGE_CLI_GREEN, stderr: "" };
      }
      throw new Error(`unexpected command: ${cmd.join(" ")}`);
    };
    const result = fetchCheckRunsRaw(REPO, "abc123", { cwd: CWD, exec });
    expect(result.viaFallback).toBe(true);
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.check_runs[0].conclusion).toBe("success");
  });

  it("both gh AND forge fallback fail -> returns the ORIGINAL gh failure unchanged, no viaFallback", () => {
    const exec: ExecFn = (cmd) => {
      if (cmd[0] === "gh") {
        return { exitCode: 1, stdout: "", stderr: GH_503_STDERR };
      }
      if (cmd[0] === "minsky") {
        return { exitCode: 1, stdout: "", stderr: "minsky: forge backend unavailable" };
      }
      throw new Error(`unexpected command: ${cmd.join(" ")}`);
    };
    const result = fetchCheckRunsRaw(REPO, "abc123", { cwd: CWD, exec });
    expect(result.viaFallback).toBeUndefined();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Service Unavailable (HTTP 503)");
  });

  it("a genuine 404 (not transport-class) never triggers the fallback", () => {
    let forgeCliCalled = false;
    const exec: ExecFn = (cmd) => {
      if (cmd[0] === "gh") {
        return { exitCode: 1, stdout: "", stderr: GH_404_STDERR };
      }
      forgeCliCalled = true;
      return { exitCode: 0, stdout: FORGE_CLI_GREEN, stderr: "" };
    };
    const result = fetchCheckRunsRaw(REPO, "abc123", { cwd: CWD, exec });
    expect(forgeCliCalled).toBe(false);
    expect(result.viaFallback).toBeUndefined();
    expect(result.stderr).toContain("Not Found");
  });
});

describe("fetchBranchProtectionRaw", () => {
  it("targets the caller-supplied branch, not a hardcoded 'main'", () => {
    let seenCmd: string[] = [];
    const exec: ExecFn = (cmd) => {
      seenCmd = cmd;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    };
    fetchBranchProtectionRaw(REPO, "release/2.0", { cwd: CWD, exec });
    expect(seenCmd.join(" ")).toContain("branches/release/2.0/protection");
  });
});

describe("fetchReviewsRaw", () => {
  it("targets the given repo + PR number", () => {
    let seenCmd: string[] = [];
    const exec: ExecFn = (cmd) => {
      seenCmd = cmd;
      return { exitCode: 0, stdout: "[]", stderr: "" };
    };
    fetchReviewsRaw(REPO, 1234, { cwd: CWD, exec });
    expect(seenCmd.join(" ")).toContain(`repos/${REPO}/pulls/1234/reviews`);
  });
});

// ---------------------------------------------------------------------------
// fetchPrBody / resolvePrBodyFromTask — block-out-of-band-merge's needs
// ---------------------------------------------------------------------------

describe("fetchPrBody", () => {
  it("returns the body on success", () => {
    const exec = makeExecFn([{ match: "pr view 42", exitCode: 0, stdout: "some body text" }]);
    const result = fetchPrBody(REPO, 42, { cwd: CWD, exec });
    expect(result).toEqual({ ok: true, body: "some body text" });
  });

  it("returns a structured error on non-zero exit", () => {
    const exec: ExecFn = () => ({ exitCode: 1, stdout: "", stderr: "boom" });
    const result = fetchPrBody(REPO, 42, { cwd: CWD, exec });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("boom");
  });

  it("distinguishes a timeout from a plain non-zero exit", () => {
    const exec: ExecFn = () => ({ exitCode: 1, stdout: "", stderr: "", timedOut: true });
    const result = fetchPrBody(REPO, 42, { cwd: CWD, exec });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("timed out");
  });
});

describe("resolvePrBodyFromTask", () => {
  it("returns null for an empty task (no-op)", () => {
    expect(resolvePrBodyFromTask(REPO, "", {})).toBeNull();
  });

  it("returns {ok:true, prNumber, body} on success — ONE call", () => {
    const { exec, count } = withCallCounter(
      makeExecFn([
        {
          match: "pr list",
          exitCode: 0,
          stdout: JSON.stringify({ number: 55, body: "the body" }),
        },
      ])
    );
    const result = resolvePrBodyFromTask(REPO, TASK, { cwd: CWD, exec });
    expect(result).toEqual({ ok: true, prNumber: 55, body: "the body" });
    expect(count()).toBe(1);
  });

  it("returns null (not an error) when no PR exists for the branch", () => {
    const exec = makeExecFn([{ match: "pr list", exitCode: 0, stdout: "null" }]);
    expect(resolvePrBodyFromTask(REPO, TASK, { cwd: CWD, exec })).toBeNull();
  });

  it("returns a structured error on transport failure", () => {
    const exec: ExecFn = () => ({ exitCode: 1, stdout: "", stderr: "network down" });
    const result = resolvePrBodyFromTask(REPO, TASK, { cwd: CWD, exec });
    expect(result && "ok" in result && result.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// fetchMergeBaseSha / fetchFileSizeAtRef (mt#2874 — growth-justification gate)
// ---------------------------------------------------------------------------

describe("fetchMergeBaseSha", () => {
  it("returns the merge-base SHA on success", () => {
    const exec = makeExecFn([
      { match: "compare/main...abc123", exitCode: 0, stdout: "deadbeef\n" },
    ]);
    const result = fetchMergeBaseSha(REPO, "main", "abc123", { cwd: CWD, exec });
    expect(result).toBe("deadbeef");
  });

  it("returns null on a non-zero exit", () => {
    const exec: ExecFn = () => ({ exitCode: 1, stdout: "", stderr: "not found" });
    const result = fetchMergeBaseSha(REPO, "main", "abc123", { cwd: CWD, exec });
    expect(result).toBeNull();
  });

  it("returns null when stdout is empty", () => {
    const exec: ExecFn = () => ({ exitCode: 0, stdout: "", stderr: "" });
    const result = fetchMergeBaseSha(REPO, "main", "abc123", { cwd: CWD, exec });
    expect(result).toBeNull();
  });

  it("issues ONE gh call", () => {
    const { exec, count } = withCallCounter(
      makeExecFn([{ match: "compare", exitCode: 0, stdout: "deadbeef" }])
    );
    fetchMergeBaseSha(REPO, "main", "abc123", { cwd: CWD, exec });
    expect(count()).toBe(1);
  });
});

describe("fetchFileSizeAtRef", () => {
  it("returns the file size (bytes) on success", () => {
    const exec = makeExecFn([
      { match: "contents/CLAUDE.md?ref=abc123", exitCode: 0, stdout: "114500\n" },
    ]);
    const result = fetchFileSizeAtRef(REPO, "CLAUDE.md", "abc123", { cwd: CWD, exec });
    expect(result).toBe(114500);
  });

  it("returns 0 when the file does not exist at the ref (404 Not Found)", () => {
    const exec: ExecFn = () => ({ exitCode: 1, stdout: "", stderr: GH_404_STDERR });
    const result = fetchFileSizeAtRef(REPO, "CLAUDE.md", "abc123", { cwd: CWD, exec });
    expect(result).toBe(0);
  });

  it("returns null on a genuine transport failure (not a 404)", () => {
    const exec: ExecFn = () => ({ exitCode: 1, stdout: "", stderr: "connection reset" });
    const result = fetchFileSizeAtRef(REPO, "CLAUDE.md", "abc123", { cwd: CWD, exec });
    expect(result).toBeNull();
  });

  it("returns null (not 0) for an unrelated error containing 'not found' but no HTTP 404 (R1 tightened match)", () => {
    // Prior loose `/not found/i` matching would have false-positively treated
    // this as file-absence. The tightened `/\(HTTP 404\)/` match requires the
    // actual gh CLI status-code suffix, not just the substring "not found"
    // appearing anywhere in stderr (e.g. from a differently-shaped tool error).
    const exec: ExecFn = () => ({
      exitCode: 127,
      stdout: "",
      stderr: "bash: gh: command not found",
    });
    const result = fetchFileSizeAtRef(REPO, "CLAUDE.md", "abc123", { cwd: CWD, exec });
    expect(result).toBeNull();
  });

  it("returns 0 for a bad-ref 404 whose message doesn't say literal 'Not Found' (real gh behavior)", () => {
    // Verified empirically against the live GitHub API (mt#2874 PR body):
    // an invalid ref returns `gh: No commit found for the ref ... (HTTP 404)`
    // — no literal "Not Found" substring, but still a genuine 404.
    const exec: ExecFn = () => ({
      exitCode: 1,
      stdout: "",
      stderr: "gh: No commit found for the ref deadbeef (HTTP 404)",
    });
    const result = fetchFileSizeAtRef(REPO, "CLAUDE.md", "deadbeef", { cwd: CWD, exec });
    expect(result).toBe(0);
  });

  it("returns null when the size output is unparseable", () => {
    const exec: ExecFn = () => ({ exitCode: 0, stdout: "not-a-number", stderr: "" });
    const result = fetchFileSizeAtRef(REPO, "CLAUDE.md", "abc123", { cwd: CWD, exec });
    expect(result).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// fetchPrContext — the top-level consolidated entry point
// ---------------------------------------------------------------------------

describe("fetchPrContext", () => {
  it("targets the workspace head even if cwd has its own PR", () => {
    const headBranch = "codex/mt-5717-reviewer-polling";
    const exec = makeExecFn([{ match: `--head ${headBranch}`, exitCode: 0, stdout: PR_META_JSON }]);
    const options = { task: "mt#5717", headBranch, exec };
    expect(fetchPrContext(REPO, options)).toMatchObject({ ok: true, ghCallCount: 1 });
    expect(resolvePrBodyFromTask(REPO, options.task, options)).toMatchObject({ ok: true });
  });

  it("resolves by prNumber in ONE call when files are not requested", () => {
    const exec = makeExecFn([{ match: "pr view 1234", exitCode: 0, stdout: PR_META_JSON }]);
    const result = fetchPrContext(REPO, { prNumber: 1234, cwd: CWD, exec });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.prNumber).toBe(1234);
      expect(result.title).toBe(PR_TITLE);
      expect(result.baseBranch).toBe("main");
      expect(result.files).toEqual([]);
      expect(result.ghCallCount).toBe(1);
    }
  });

  it("resolves by task in ONE call", () => {
    const exec = makeExecFn([{ match: "pr list", exitCode: 0, stdout: PR_META_JSON }]);
    const result = fetchPrContext(REPO, { task: TASK, cwd: CWD, exec });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.ghCallCount).toBe(1);
  });

  it("fetches files in a SECOND call when include.files is set", () => {
    const exec = makeExecFn([
      { match: "pr list", exitCode: 0, stdout: PR_META_JSON },
      {
        match: FILES_ENDPOINT_MATCH,
        exitCode: 0,
        stdout: JSON.stringify([{ filename: "a.test.ts", status: "added" }]),
      },
    ]);
    const result = fetchPrContext(REPO, { task: TASK, cwd: CWD, exec, include: { files: true } });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.files).toEqual([{ filename: "a.test.ts", status: "added" }]);
      expect(result.ghCallCount).toBe(2);
    }
  });

  it("total calls for execution-evidence-shaped usage (meta+files) is 2, down from up to 3", () => {
    // Pre-mt#2617: PR number (1-2 calls) + fetchPrMeta (1 call) + fetchPrFiles
    // (1 call) = up to 4 on the fallback path, 3 on the happy path.
    // Post-mt#2617: resolvePrMetaForTask (1 call) + fetchPrFiles (1 call) = 2.
    const exec = makeExecFn([
      { match: "pr list", exitCode: 0, stdout: PR_META_JSON },
      {
        match: FILES_ENDPOINT_MATCH,
        exitCode: 0,
        stdout: JSON.stringify([{ filename: "src/x.ts", status: "modified" }]),
      },
    ]);
    const result = fetchPrContext(REPO, { task: TASK, cwd: CWD, exec, include: { files: true } });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.ghCallCount).toBe(2);
  });

  it("returns a failure result (not a throw) when PR resolution fails entirely", () => {
    const exec: ExecFn = () => ({ exitCode: 1, stdout: "", stderr: "" });
    const result = fetchPrContext(REPO, { task: TASK, cwd: CWD, exec });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.warning).toBeDefined();
      expect(result.ghCallCount).toBe(1);
    }
  });

  it("failure result always carries a `warnings` array (mt#2617 R1 BLOCKING #2) — never undefined", () => {
    const exec: ExecFn = () => ({ exitCode: 1, stdout: "", stderr: "" });
    const result = fetchPrContext(REPO, { task: TASK, cwd: CWD, exec });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(Array.isArray(result.warnings)).toBe(true);
    }
  });

  it("propagates a fetchPrFiles warning without failing the whole context", () => {
    const exec = makeExecFn([
      { match: "pr list", exitCode: 0, stdout: PR_META_JSON },
      { match: FILES_ENDPOINT_MATCH, exitCode: 1, stdout: "" },
    ]);
    const result = fetchPrContext(REPO, { task: TASK, cwd: CWD, exec, include: { files: true } });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.files).toEqual([]);
      expect(result.warnings.length).toBeGreaterThan(0);
    }
  });
});

// ---------------------------------------------------------------------------
// formatContextFailureWarnings — mt#2617 R1 BLOCKING #2
// ---------------------------------------------------------------------------
//
// Pre-mt#2617, execution-evidence and deploy-verification fetched files and
// meta as two INDEPENDENT gh calls, so a fetchPrFiles warning could exist
// alongside a meta-resolution failure — and the pre-refactor fail-open path
// surfaced BOTH. The post-mt#2617 fail-open path (`context.warning` only)
// silently dropped any accumulated `context.warnings`. This is the shared
// fix every gate's fail-open branch consumes.

const RESOLUTION_FAILURE_WARNING = "Could not resolve PR metadata.";

describe("formatContextFailureWarnings (mt#2617 R1 BLOCKING #2)", () => {
  it("includes the primary resolution warning", () => {
    const failure: PrContextFailure = {
      ok: false,
      warning: RESOLUTION_FAILURE_WARNING,
      warnings: [],
      ghCallCount: 2,
    };
    expect(formatContextFailureWarnings(failure)).toContain(RESOLUTION_FAILURE_WARNING);
  });

  it("includes accumulated per-call warnings ahead of the primary resolution warning", () => {
    const failure: PrContextFailure = {
      ok: false,
      warning: RESOLUTION_FAILURE_WARNING,
      warnings: ["fetchPrFiles: gh api failed (exit 1) for PR #42 — test-file detection skipped."],
      ghCallCount: 3,
    };
    const formatted = formatContextFailureWarnings(failure);
    expect(formatted).toEqual([
      "fetchPrFiles: gh api failed (exit 1) for PR #42 — test-file detection skipped.",
      RESOLUTION_FAILURE_WARNING,
    ]);
  });

  it("does not silently drop warnings when there are multiple accumulated entries", () => {
    const failure: PrContextFailure = {
      ok: false,
      warning: "final failure reason",
      warnings: ["first accumulated warning", "second accumulated warning"],
      ghCallCount: 4,
    };
    expect(formatContextFailureWarnings(failure)).toEqual([
      "first accumulated warning",
      "second accumulated warning",
      "final failure reason",
    ]);
  });
});

describe("fetchPrContext: `no answer` and `no pull request` are two results (mt#6355)", () => {
  const gives = (exitCode: number, stdout: string, stderr = "", timedOut = false): ExecFn => {
    return () => ({ exitCode, stdout, stderr, timedOut });
  };
  const failureOf = (exec: ExecFn) => {
    const result = fetchPrContext(REPO, { task: TASK, cwd: CWD, exec });
    expect(result.ok).toBe(false);
    return result.ok ? undefined : result.lookupFailure;
  };
  const jqEmpty = '{"number":null,"title":null,"body":"","headSha":null,"baseBranch":null}';

  it("says why when there was no usable answer", () => {
    expect(failureOf(gives(1, "", "HTTP 503: Service Unavailable"))).toBe(
      "HTTP 503: Service Unavailable"
    );
    expect(failureOf(gives(1, "", "", true))).toBe("gh pr list timed out");
    expect(failureOf(gives(0, "gh: a notice"))).toContain("could not be read");
  });

  it("says nothing when GitHub answered that there is none", () => {
    expect(failureOf(gives(0, "null"))).toBeUndefined();
    expect(failureOf(gives(0, jqEmpty))).toBeUndefined();
  });

  it("asks once more only when there was no answer", () => {
    for (const [exec, asks] of [
      [gives(1, "", "HTTP 503"), 2],
      [gives(0, "null"), 1],
      [gives(0, PR_META_JSON), 1],
    ] as const) {
      const counting = withCallCounter(exec);
      const options = { task: TASK, cwd: CWD, exec: counting.exec };
      const context = retryUnansweredLookup(REPO, options, fetchPrContext(REPO, options));
      expect(counting.count()).toBe(asks);
      expect(context.ghCallCount).toBe(asks);
    }
  });
});
