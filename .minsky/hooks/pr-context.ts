#!/usr/bin/env bun
// Shared PR-data fetch layer for the session_pr_merge PreToolUse gate stack
// (mt#2617).
//
// ## Why
//
// `session_pr_merge` triggers four PreToolUse gates —
// require-review-before-merge.ts, require-execution-evidence-before-merge.ts,
// require-deploy-verification-before-merge.ts, block-out-of-band-merge.ts —
// each running as its OWN subprocess. Before this module, sharing was
// partial and ad hoc: deploy-verification imported helpers from
// execution-evidence, but review-gate (the largest, ~40 `gh` references) had
// zero shared-module imports and independently re-fetched PR data with
// bespoke timeout logic and (in review-gate's case) hardcoded
// `edobry/minsky` + a hardcoded `main` base branch. A single merge attempt
// plausibly issued 8+ separate `gh` subprocess round-trips.
//
// This module is the ONE place that knows how to ask `gh` for PR data. Each
// gate keeps its own pure parse/evaluate/check functions (already covered by
// that gate's own test suite) — this module owns only the "how do we fetch
// it, and how many `gh` calls does that cost" concern. Consolidation
// happens at two levels:
//
//   1. WITHIN a single gate: require-review-before-merge.ts used to issue
//      THREE separate `check-runs` queries with different query params
//      (`per_page=1` for presence, `check_name=bundle-boot-smoke` for the
//      bundle-boot gate, `per_page=100` for the required-checks gate). All
//      three of its existing parse functions operate on the SAME raw
//      `check-runs` response shape and do their own client-side
//      filtering/sorting — so ONE `per_page=100` fetch (see
//      `fetchCheckRunsRaw` below) satisfies all three without changing what
//      gets parsed.
//   2. ACROSS gates that resolve PR metadata by task: execution-evidence and
//      deploy-verification each used to resolve the PR number (1-2 calls) +
//      a SEPARATE `fetchPrMeta` (1 call) = up to 3 calls. `fetchPrContext`
//      collapses PR-number resolution and metadata fetch into ONE `gh`
//      call (see `resolvePrMetaForTask`).
//
// ## Design notes
//
// - Dependency-free (only imports `execWithPath` from `./types`, matching
//   the `transcript.ts` / `types.ts` sibling shape — no cross-imports from
//   `src/`). This is a description of the module, not a rule it obeys:
//   mt#4373 retired the convention that made it one. The module still has no
//   reason to import anything heavier.
// - Every fetch function accepts an injectable `exec` (default:
//   `execWithPath`, PATH-augmented) so gate test suites can supply a fake
//   without spawning a real `gh` subprocess.
// - ONE timeout policy: `DEFAULT_GH_TIMEOUT_MS` (10s) is the default for
//   every call in this module, matching the majority of the pre-existing
//   per-call timeouts across the four gates (which ranged 10-15s
//   inconsistently). No fetch function here asks again by itself: what a
//   missing answer means is each gate's decision. The growth, evidence and
//   deploy gates ask once more, for the pull request itself
//   (`retryUnansweredLookup`) and for its file list (`retryUnreadFiles`).
// - `withCallCounter` wraps any `ExecFn` so callers (and tests) can count
//   how many `gh` subprocesses a code path spawns — the round-trip
//   instrumentation used for the mt#2617 before/after evidence.
// - `fetchCheckRunsRaw` does NOT paginate beyond `per_page=100` (matches
//   every caller it replaces — none paginated either); a consumer that
//   enumerates the full run list, not just presence via `total_count`,
//   must check `total_count` against the returned `check_runs.length` and
//   fail closed on a mismatch — see that function's doc comment for the
//   concrete guardrail (`evaluateRequiredChecksStatus`) that already does
//   this.
//
// ## Back-compat
//
// `parseGitHubRemoteUrl`, `deriveRepoFromGit`, `makeProdPrDeps`, `PrFile`,
// `ExecFn`, `PrDeps`, `FetchPrFilesResult` are moved here VERBATIM from require-execution-evidence-before-merge.ts (same
// logic, same call shapes, same parsing) and re-exported from that file so
// every existing consumer (deploy-surface-detector.ts,
// deploy-verification-after-merge.ts, require-deploy-verification-before-merge.ts,
// and each gate's own test suite) keeps working unchanged.
//
// ## No lookup by folder
//
// `resolvePrNumber` and `fetchPrMetaByCurrentBranch` asked for the pull request
// of the branch checked out in `cwd`, and are gone (mt#5999). That folder can be
// another task's workspace. They also never worked: `gh pr view` refuses
// `--repo` without a number (measured with gh 2.108.0). Look up by head branch
// or by number.
//
// @see mt#2617 — this module's tracking task
// @see mt#2607 finding F3 — originating audit finding (duplicated PR-data fetch)

import { execWithPath, type ExecResult } from "./types";

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

/** File entry from GitHub's PR-files REST endpoint. */
export interface PrFile {
  filename: string;
  status: "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged";
  /**
   * Present (as a real string) for renamed/copied files — the filename
   * before the rename/copy.
   *
   * mt#2809: typed to include `null`, not just `undefined`, because that is
   * what this field ACTUALLY is at runtime for every non-renamed entry.
   * `fetchPrFiles` below builds this via a `gh api ... --jq` projection
   * (`previous_filename: .previous_filename`) that evaluates the field on
   * every file regardless of status; jq's `.foo` access on a missing key
   * returns `null` rather than omitting the key, so the JSON that
   * `JSON.parse` sees carries a literal `null` — not an absent key — for
   * every non-renamed file. Consumers MUST check `!= null` (or
   * `typeof x === "string"`), never `!== undefined` alone — the latter
   * treats `null` as "present" and was the mt#2809 crash's root cause
   * (`isDeploySurfaceFile(f.previous_filename)` called with `null`).
   */
  previous_filename?: string | null;
}

/** A single PR review (subset of GitHub's review shape). */
export interface PrReview {
  body: string;
  commit_id: string;
  submitted_at: string;
  user_login?: string;
}

/** Resolved PR identity + metadata — what every gate needs first. */
export interface PrMeta {
  number: number;
  title: string;
  body: string;
  headSha: string;
  baseBranch: string;
  /** The login that opened the PR, as gh prints it (`app/<name>` for a GitHub App). */
  author?: string;
}

export type { ExecResult };
export type ExecFn = (cmd: string[], opts?: { cwd?: string; timeout?: number }) => ExecResult;

export interface FetchOpts {
  /** Head branch of the pull request, where it is not the task's own `task/<id>`. */
  headBranch?: string;
  cwd?: string;
  exec?: ExecFn;
  timeout?: number;
}

/** Unified default timeout for every `gh` call issued through this module. */
export const DEFAULT_GH_TIMEOUT_MS = 10000;

// ---------------------------------------------------------------------------
// Call-counting exec wrapper (round-trip instrumentation — mt#2617)
// ---------------------------------------------------------------------------

export interface CountingExec {
  exec: ExecFn;
  count: () => number;
}

/**
 * Wrap an exec function so every invocation increments a counter. Used to
 * measure `gh` round-trips per merge attempt — the before/after evidence for
 * mt#2617's "gh round-trips per merge attempt measurably reduced" success
 * criterion. Production callers don't need this, but any gate entrypoint or
 * test can wrap its exec with this to get a call count for free.
 */
export function withCallCounter(exec: ExecFn = execWithPath): CountingExec {
  let calls = 0;
  return {
    exec: (cmd, opts) => {
      calls++;
      return exec(cmd, opts);
    },
    count: () => calls,
  };
}

// ---------------------------------------------------------------------------
// Repo derivation (moved verbatim from require-execution-evidence-before-merge.ts)
// ---------------------------------------------------------------------------

/**
 * Parse an `owner/repo` slug out of a GitHub remote URL. Returns null if the
 * URL doesn't look like a GitHub remote.
 *
 * Supports SCP-style SSH, URL-style SSH, HTTPS with or without credentials.
 * Pure function — no I/O.
 */
export function parseGitHubRemoteUrl(url: string): string | null {
  const trimmed = url.trim();
  // SCP-style SSH: git@github.com:owner/repo[.git]
  const sshMatch = trimmed.match(/^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/);
  if (sshMatch) return sshMatch[1] ?? null;
  // URL-style SSH (with optional port or git+ssh prefix)
  const sshUrlMatch = trimmed.match(
    /^(?:git\+)?ssh:\/\/(?:[^@]+@)?github\.com(?::\d+)?\/([^/]+\/[^/]+?)(?:\.git)?\/?$/
  );
  if (sshUrlMatch) return sshUrlMatch[1] ?? null;
  // HTTPS form (with optional embedded credentials)
  const httpsMatch = trimmed.match(
    /^https:\/\/(?:[^@]+@)?github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/
  );
  if (httpsMatch) return httpsMatch[1] ?? null;
  return null;
}

/**
 * Derive the GitHub `owner/repo` slug from the `origin` remote of the given
 * git working directory. Returns null if the remote can't be read or doesn't
 * look like a GitHub URL — callers should fail-open with a warning.
 */
export function deriveRepoFromGit(repoDir: string, exec: ExecFn = execWithPath): string | null {
  const result = exec(["git", "remote", "get-url", "origin"], {
    cwd: repoDir,
    timeout: 5000,
  });
  if (result.exitCode !== 0 || !result.stdout.trim()) return null;
  return parseGitHubRemoteUrl(result.stdout);
}

// ---------------------------------------------------------------------------
// PR files fetch (moved verbatim from makeProdPrDeps.fetchPrFiles)
// ---------------------------------------------------------------------------

/** Result of fetchPrFiles — files plus an optional warning if the API call failed */
export interface FetchPrFilesResult {
  files: PrFile[];
  warning?: string;
  /**
   * Why `files` is not the whole list, when it is not. A gate that must not read "could not
   * look" as "changes nothing" checks this; an empty `files` alone cannot tell the two apart.
   */
  failure?: string;
}

/** The first line of stderr is where `gh` puts the error; the rest is usage help. */
function describeFailedCall(result: ExecResult): string {
  const how = result.timedOut ? "timed out" : `exited ${result.exitCode}`;
  const [firstLine] = result.stderr.trim().split("\n");
  return `gh api ${how}: ${firstLine || "(no stderr)"}`;
}

/** How long one ask for a pull request's file list may take. */
export const PR_FILES_TIMEOUT_MS = 15000;

/**
 * Fetch PR files from GitHub's paginated files REST endpoint.
 * When the list is not whole the result carries `warning` and `failure`, and `files` holds what
 * could be read. What that means for the merge is the caller's decision.
 */
export function fetchPrFiles(
  repo: string,
  prNumber: number,
  opts: FetchOpts = {}
): FetchPrFilesResult {
  const { cwd, exec = execWithPath, timeout = PR_FILES_TIMEOUT_MS } = opts;
  const result = exec(
    [
      "gh",
      "api",
      `repos/${repo}/pulls/${prNumber}/files`,
      "--paginate",
      "--jq",
      "[.[] | {filename: .filename, status: .status, previous_filename: .previous_filename}]",
    ],
    { cwd, timeout }
  );
  if (result.exitCode !== 0) {
    return {
      files: [],
      warning: `fetchPrFiles: gh api failed (exit ${result.exitCode}) for PR #${prNumber} — test-file detection skipped.`,
      failure: describeFailedCall(result),
    };
  }
  const unreadable = "gh api answered with output that is not a whole file list";
  try {
    const raw = result.stdout.trim();
    if (raw.startsWith("[")) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0 && Array.isArray(parsed[0])) {
          return { files: (parsed as PrFile[][]).flat() };
        }
        return { files: parsed as PrFile[] };
      } catch {
        // Fall through to line-by-line parse
      }
    }
    // Every line of the output is a page. A line that is not one leaves the list not whole.
    let unreadLines = 0;
    const pages: PrFile[][] = [];
    for (const line of raw.split("\n").filter((l) => l.trim() !== "")) {
      try {
        const page: unknown = JSON.parse(line);
        if (Array.isArray(page)) pages.push(page as PrFile[]);
        else unreadLines++;
      } catch {
        // intentional-swallow: counted here and reported as `failure` below
        unreadLines++;
      }
    }
    // An empty list is printed as `[]`, so no page at all is no answer.
    if (pages.length > 0 && unreadLines === 0) return { files: pages.flat() };
    return {
      files: pages.flat(),
      warning: `fetchPrFiles: ${unreadable} for PR #${prNumber}.`,
      failure: unreadable,
    };
  } catch {
    return {
      files: [],
      warning: `fetchPrFiles: JSON parse failed for PR #${prNumber} — test-file detection skipped.`,
      failure: unreadable,
    };
  }
}

export interface FetchPrFilePatchesResult {
  patches: Array<{ filename: string; patch?: string | null }>;
  warning?: string;
}

/**
 * Fetch PR files WITH their unified-diff patches (mt#4493).
 *
 * Deliberately separate from {@link fetchPrFiles} rather than a widened projection on it:
 * four merge gates call that one and need only filenames, and `patch` bodies scale with
 * the size of the change. Keeping this a distinct call means only the caller that reads
 * hunks pays for them, and only on a PR that could fire (see `hasInScopeFiles`).
 *
 * Fail-open like its sibling: on error returns `{ patches: [], warning }`, so an
 * unreachable forge degrades to NO finding rather than a spurious one. For a log-only
 * calibration surface that is the safe direction — a missed fire costs a record, an
 * invented one costs trust.
 *
 * Note GitHub omits `patch` for binary and very large files. That is why the field is
 * optional rather than defaulted to `""`: absence and emptiness are different, and the
 * consuming surface records which it saw.
 */
export function fetchPrFilePatches(
  repo: string,
  prNumber: number,
  opts: FetchOpts = {}
): FetchPrFilePatchesResult {
  const { cwd, exec = execWithPath, timeout = 20000 } = opts;
  const result = exec(
    [
      "gh",
      "api",
      `repos/${repo}/pulls/${prNumber}/files`,
      "--paginate",
      "--jq",
      "[.[] | {filename: .filename, patch: .patch}]",
    ],
    { cwd, timeout }
  );
  if (result.exitCode !== 0) {
    return {
      patches: [],
      warning: `fetchPrFilePatches: gh api failed (exit ${result.exitCode}) for PR #${prNumber} — removed-signal detection skipped.`,
    };
  }
  const raw = result.stdout.trim();
  const pages = raw
    .split("\n")
    .filter((l) => l.trim().startsWith("["))
    .map((l) => {
      try {
        return JSON.parse(l) as Array<{ filename: string; patch?: string | null }>;
      } catch {
        // One unparseable page must not discard the others — the surface records
        // `patchesIncomplete` from what it did receive.
        return [];
      }
    });
  if (pages.length === 0) {
    return {
      patches: [],
      warning: `fetchPrFilePatches: no parseable page for PR #${prNumber} — removed-signal detection skipped.`,
    };
  }
  return { patches: pages.flat() };
}

export interface PrDeps {
  fetchPrFiles: (repo: string, prNumber: number) => FetchPrFilesResult;
  fetchPrMeta: (repo: string, prNumber: number) => { title: string; body: string } | null;
}

/**
 * Production `PrDeps` factory — moved verbatim from
 * require-execution-evidence-before-merge.ts's `makeProdPrDeps`. Kept for
 * back-compat (its `fetchPrFiles` behavior is directly relied on by callers
 * that still want the `{fetchPrFiles, fetchPrMeta}` shape); new entrypoint
 * code should prefer `fetchPrContext`, which collapses the two calls
 * `fetchPrMeta` here still issues separately (number resolution + meta) into
 * one.
 */
export function makeProdPrDeps(cwd?: string): PrDeps {
  return {
    fetchPrFiles(repo: string, prNumber: number): FetchPrFilesResult {
      return fetchPrFiles(repo, prNumber, { cwd });
    },
    fetchPrMeta(repo: string, prNumber: number): { title: string; body: string } | null {
      const result = execWithPath(
        [
          "gh",
          "api",
          `repos/${repo}/pulls/${prNumber}`,
          "--jq",
          '{title: .title, body: (.body // "")}',
        ],
        { cwd, timeout: 15000 }
      );
      if (result.exitCode !== 0) return null;
      try {
        return JSON.parse(result.stdout) as { title: string; body: string };
      } catch {
        return null;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Consolidated PR meta resolution (new — mt#2617)
// ---------------------------------------------------------------------------

const PR_META_JSON_FIELDS = "number,title,body,headRefOid,baseRefName,author";
const PR_META_JQ_OBJECT =
  '{number: .number, title: .title, body: (.body // ""), headSha: .headRefOid, baseBranch: .baseRefName, author: .author.login}';

function parsePrMeta(raw: string): PrMeta | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "null") return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<PrMeta>;
    if (
      typeof parsed.number !== "number" ||
      typeof parsed.title !== "string" ||
      typeof parsed.body !== "string" ||
      typeof parsed.headSha !== "string" ||
      typeof parsed.baseBranch !== "string"
    ) {
      return null;
    }
    return parsed as PrMeta;
  } catch {
    return null;
  }
}

/** What looking for the open pull request of a branch came to. */
export type PrLookup =
  | { status: "found"; meta: PrMeta }
  /** GitHub answered, and the branch has no open pull request. */
  | { status: "none" }
  /** No usable answer: gh failed, timed out, or printed something else. */
  | { status: "failed"; error: string };

/** The first line of what a failed command printed, short enough for a message. */
function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.slice(0, 200) || "(no error text)";
}

/** True for gh's answer to an empty list: `null`, or the jq object with every field null. */
function isEmptyPrAnswer(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as { number?: unknown } | null;
    return parsed === null || parsed.number === null;
  } catch {
    // intentional-swallow: not JSON is not an empty answer; the caller reports it as failed.
    return false;
  }
}

/**
 * Look up the open pull request of a head branch — ONE `gh` call
 * (`gh pr list --head`) returning number/title/body/headSha/baseBranch
 * together, and telling "there is none" apart from "could not ask".
 */
export function lookupPrByBranch(repo: string, branch: string, opts: FetchOpts = {}): PrLookup {
  const { cwd, exec = execWithPath, timeout = DEFAULT_GH_TIMEOUT_MS } = opts;
  const result = exec(
    [
      "gh",
      "pr",
      "list",
      "--repo",
      repo,
      "--head",
      branch,
      "--json",
      PR_META_JSON_FIELDS,
      "--jq",
      `.[0] | ${PR_META_JQ_OBJECT}`,
    ],
    { cwd, timeout }
  );
  if (result.timedOut) return { status: "failed", error: "gh pr list timed out" };
  if (result.exitCode !== 0) return { status: "failed", error: firstLine(result.stderr) };
  const meta = parsePrMeta(result.stdout);
  if (meta) return { status: "found", meta };
  if (isEmptyPrAnswer(result.stdout)) return { status: "none" };
  return { status: "failed", error: "gh pr list gave an answer that could not be read" };
}

/**
 * {@link lookupPrByBranch} for callers that treat "none" and "could not ask"
 * alike: null for both.
 */
export function fetchPrMetaByBranch(
  repo: string,
  branch: string,
  opts: FetchOpts = {}
): PrMeta | null {
  const lookup = lookupPrByBranch(repo, branch, opts);
  return lookup.status === "found" ? lookup.meta : null;
}

/**
 * Resolve PR metadata by PR number — ONE `gh` call (`gh pr view <n>`).
 */
export function fetchPrMetaByNumber(
  repo: string,
  prNumber: number,
  opts: FetchOpts = {}
): PrMeta | null {
  const { cwd, exec = execWithPath, timeout = DEFAULT_GH_TIMEOUT_MS } = opts;
  const result = exec(
    [
      "gh",
      "pr",
      "view",
      String(prNumber),
      "--repo",
      repo,
      "--json",
      PR_META_JSON_FIELDS,
      "--jq",
      PR_META_JQ_OBJECT,
    ],
    { cwd, timeout }
  );
  if (result.exitCode !== 0) return null;
  return parsePrMeta(result.stdout);
}

/**
 * Resolve PR number + full metadata for a task in ONE call, by head branch:
 * `opts.headBranch` when the caller knows it, else the task's own `task/<id>`.
 *
 * It never asks which pull request belongs to the folder in `cwd` (mt#5999).
 * That folder can be another task's workspace, and a caller that names a task
 * wants that task's pull request or none.
 *
 * `unanswered` is why GitHub gave no usable answer. It is absent when GitHub
 * answered that the branch has no open pull request.
 */
export function resolvePrMetaForTask(
  repo: string,
  task: string,
  opts: FetchOpts = {}
): { meta: PrMeta | null; warning?: string; unanswered?: string } {
  const branch = opts.headBranch ?? `task/${task.replace("#", "-")}`;
  const lookup = lookupPrByBranch(repo, branch, opts);
  if (lookup.status === "found") return { meta: lookup.meta };

  return {
    meta: null,
    ...(lookup.status === "failed" ? { unanswered: lookup.error } : {}),
    warning:
      `Could not resolve PR via \`gh pr list --head ${branch}\` — ` +
      `check skipped. Ensure the branch has an open PR and gh is authenticated.`,
  };
}

/**
 * Resolve `{pr, headSha, baseBranch}` (as STRINGS — `require-review-before-merge.ts`
 * has parse/evaluate functions that take `prNumber: string`) by head branch
 * name. ONE `gh` call. That gate refuses both when there is no pull request
 * and when GitHub could not be asked, and records the two differently.
 */
export function resolvePrRefByBranch(
  repo: string,
  branch: string,
  opts: FetchOpts = {}
):
  | { status: "found"; pr: string; headSha: string; baseBranch: string; author?: string }
  | Exclude<PrLookup, { status: "found" }> {
  const lookup = lookupPrByBranch(repo, branch, opts);
  if (lookup.status !== "found") return lookup;
  const { number, headSha, baseBranch, author } = lookup.meta;
  return { status: "found", pr: String(number), headSha, baseBranch, author };
}

// ---------------------------------------------------------------------------
// Raw check-runs / branch-protection / reviews fetch — single-call,
// caller-parses (each gate keeps its own already-tested parse functions;
// this module only reduces HOW MANY calls are made).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// gh-transport-class-failure detection + forge-CLI fallback (mt#2888)
// ---------------------------------------------------------------------------
//
// The 2026-07-16 GitHub-degradation incident (subsumed mt#2887/mt#2892)
// showed the server's Octokit-backed forge client surviving a window where
// every `gh api` call 503'd (confirmed by githubstatus.com's "Degraded REST
// API Availability" declaration + a live repro: `gh api
// repos/.../check-runs` -> `invalid character '<' looking for beginning of
// value`, i.e. gh's JSON decoder choking on GitHub's HTML "Unicorn" error
// page). The Octokit path's apparent immunity is credited to
// `@octokit/plugin-retry`'s documented retry behavior (mt#2887 finding) —
// this fallback EXTENDS that same documented resilience pattern to the
// gh-CLI-dependent merge-gate surfaces rather than inventing a bespoke
// retry policy of its own.

/**
 * True when a `gh api .../check-runs` `ExecResult` looks like a
 * TRANSPORT-class failure (5xx, gateway/timeout, or gh's own JSON-decode
 * failure when GitHub serves an HTML error page instead of JSON) rather
 * than a genuine API error (404 PR/ref not found, 401 auth, 422, etc.) that
 * a fallback path cannot fix either. Distinguishing the two matters: only a
 * transport-class failure should trigger the forge-CLI fallback — a real
 * 404/401 should surface as-is so the caller's existing diagnosis stays
 * accurate.
 */
export function isGhTransportClassFailure(result: ExecResult): boolean {
  if (result.timedOut) return true;
  if (result.exitCode === 0) return false;
  const text = `${result.stderr}\n${result.stdout}`;
  if (/\(HTTP 5\d\d\)/.test(text)) return true;
  if (/invalid character .* looking for beginning of value/i.test(text)) return true;
  if (/bad gateway|gateway timeout|service unavailable|ECONNRESET|ETIMEDOUT|EOF\b/i.test(text)) {
    return true;
  }
  return false;
}

/**
 * Synthesize a `gh api .../check-runs` -shaped `ExecResult` (GitHub's raw
 * Checks-API `{total_count, check_runs[]}` body) from the `minsky forge
 * check_runs_list <sha>` CLI's JSON output — so every existing check-runs
 * parser (`parseCheckRunsResponse`, `parseAllCheckRunsResponse`,
 * `parseBundleBootSmokeResponse` in require-review-before-merge.ts) keeps
 * working UNCHANGED against the fallback path. `started_at`/`completed_at`
 * are not available from the forge CLI's `CheckRunResult` shape (name/
 * status/conclusion/url only) and are omitted — every consumer treats them
 * as optional/nullable already.
 */
function synthesizeCheckRunsExecResult(forgeStdout: string): ExecResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(forgeStdout);
  } catch {
    return null;
  }
  const obj = parsed as { checks?: unknown };
  if (!Array.isArray(obj.checks)) return null;
  const checkRuns = (obj.checks as Array<Record<string, unknown>>).map((c) => ({
    name: typeof c.name === "string" ? c.name : "",
    status: typeof c.status === "string" ? c.status : "unknown",
    conclusion: typeof c.conclusion === "string" ? c.conclusion : null,
    html_url: typeof c.url === "string" ? c.url : null,
  }));
  return {
    exitCode: 0,
    stdout: JSON.stringify({ total_count: checkRuns.length, check_runs: checkRuns }),
    stderr: "",
  };
}

/**
 * Fetch check-runs via the `minsky forge check_runs_list <sha>` CLI —
 * Octokit-backed, using the SAME App-token client the server's forge
 * capability already holds (no new credential, no localhost HTTP channel;
 * matches the hook-to-CLI server-data pattern established by the mt#2813
 * standalone-duplicate probe and mt#2823's ask-verification). Deliberately
 * NO `--json` flag: the command has no `json` param (mirrors `tools asks
 * list`'s contract) and prints its result object as JSON natively.
 *
 * Returns `null` when the fallback itself fails (CLI not on PATH, non-zero
 * exit, unparseable output) — the caller keeps the ORIGINAL `gh` failure as
 * the reported error in that case, per this hook's deny-on-failure posture.
 */
export function fetchCheckRunsViaForgeCli(
  headSha: string,
  opts: FetchOpts = {}
): ExecResult | null {
  const { cwd, exec = execWithPath, timeout = DEFAULT_GH_TIMEOUT_MS } = opts;
  const result = exec(["minsky", "forge", "check_runs_list", headSha], { cwd, timeout });
  if (result.exitCode !== 0) return null;
  return synthesizeCheckRunsExecResult(result.stdout);
}

/** `ExecResult` extended with a flag marking whether the forge-CLI fallback produced this result (mt#2888) — callers use it to emit an audit line, never to change parsing (the shape stays GitHub's raw check-runs format either way). */
export interface CheckRunsFetchResult extends ExecResult {
  /** True when this result came from the `minsky forge check_runs_list` fallback, not the primary `gh api` call. */
  viaFallback?: boolean;
}

/**
 * Fetch ALL check_runs for a commit in ONE call (`per_page=100`). Returns
 * the RAW exec result — callers parse it with their own (already-tested)
 * parser. Because GitHub's Checks API always returns `total_count` (the true
 * total, independent of page size) and this module's callers all filter the
 * `check_runs[]` array client-side by name, a single `per_page=100` fetch
 * satisfies presence checks, name-filtered checks (e.g. bundle-boot-smoke),
 * AND full-enumeration checks (e.g. required-checks-status) without any
 * change to what gets parsed — replacing what was previously THREE separate
 * `gh api .../check-runs` calls with different query params in
 * require-review-before-merge.ts.
 *
 * **Does not paginate** (matches the pre-mt#2617 behavior of every caller
 * this replaces — none of them paginated either). A commit with more than
 * 100 check_runs will have its `check_runs[]` array truncated to the first
 * page even though `total_count` still reports the true total. Consumers
 * that enumerate the FULL run list (not just presence-via-`total_count`) —
 * currently `evaluateRequiredChecksStatus` in require-review-before-merge.ts
 * — MUST compare `total_count` against `check_runs.length` and fail closed
 * on a mismatch rather than silently evaluating a truncated set; that gate
 * already does this (its `allRuns.totalCount > allRuns.runs.length`
 * pagination guardrail, mt#1938/PR #1167 R1).
 *
 * **mt#2888 forge-CLI fallback:** when the primary `gh api` call fails with
 * a transport-class signal (`isGhTransportClassFailure`), automatically
 * retries via `fetchCheckRunsViaForgeCli` before giving up — transparent to
 * every caller (require-review-before-merge.ts, require-checks-on-bypass-
 * merge.ts), which keep parsing the SAME `{total_count, check_runs[]}`
 * shape regardless of which path produced it. `viaFallback: true` on the
 * returned result lets a caller emit an audit line without changing its
 * parse/decision logic. If the fallback ALSO fails, the ORIGINAL `gh`
 * result is returned unchanged (deny-on-failure posture preserved — the
 * caller's existing "transport/parse failure" denial text still fires, and
 * mt#2888's D8-grant-store escape valve becomes the caller's recovery path).
 */
export function fetchCheckRunsRaw(
  repo: string,
  headSha: string,
  opts: FetchOpts = {}
): CheckRunsFetchResult {
  const { cwd, exec = execWithPath, timeout = DEFAULT_GH_TIMEOUT_MS } = opts;
  const primary = exec(["gh", "api", `repos/${repo}/commits/${headSha}/check-runs?per_page=100`], {
    cwd,
    timeout,
  });
  if (!isGhTransportClassFailure(primary)) return primary;

  const fallback = fetchCheckRunsViaForgeCli(headSha, opts);
  if (fallback) return { ...fallback, viaFallback: true };
  return primary;
}

/**
 * Fetch branch-protection settings for a branch in ONE call. Returns the RAW
 * exec result — callers parse it with their own parser
 * (`parseBranchProtectionResponse`). `branch` is caller-supplied so the
 * gate can resolve the PR's actual base branch dynamically instead of
 * hardcoding `main` (mt#2617 absorbed scope, mt#2653 item 5).
 */
export function fetchBranchProtectionRaw(
  repo: string,
  branch: string,
  opts: FetchOpts = {}
): ExecResult {
  const { cwd, exec = execWithPath, timeout = DEFAULT_GH_TIMEOUT_MS } = opts;
  return exec(["gh", "api", `repos/${repo}/branches/${branch}/protection`], { cwd, timeout });
}

/**
 * Fetch all reviews for a PR in ONE call. Returns the RAW exec result —
 * callers parse it with their own inline logic (review-gate maps
 * `user.login` -> `user_login` before use).
 */
export function fetchReviewsRaw(
  repo: string,
  prNumber: string | number,
  opts: FetchOpts = {}
): ExecResult {
  const { cwd, exec = execWithPath, timeout = DEFAULT_GH_TIMEOUT_MS } = opts;
  return exec(["gh", "api", `repos/${repo}/pulls/${prNumber}/reviews`], { cwd, timeout });
}

/**
 * Fetch a PR's mergeability in ONE call. Returns the RAW exec result —
 * callers parse it with their own parser (`parseMergeStateResponse`).
 *
 * **This must be a SINGLE-PR read, not `gh pr list` (mt#2312).** GitHub
 * computes mergeability with a background job that a GET on the individual PR
 * STARTS; the list endpoint does not run it and reports `UNKNOWN` for every
 * row. Measured 2026-08-17 against the same PR:
 *
 *   gh pr list --head task/mt-4191 --json mergeable,mergeStateStatus
 *     -> {"mergeStateStatus":"UNKNOWN","mergeable":"UNKNOWN"}
 *   gh pr view 3052 --json mergeable,mergeStateStatus
 *     -> {"mergeStateStatus":"BEHIND","mergeable":"MERGEABLE"}
 *
 * So this cannot be folded into `PR_META_JSON_FIELDS` (which feeds
 * `gh pr list --head`) — doing so would return `UNKNOWN` on every call, a
 * change that compiles and ships while silently classifying every PR as
 * inconclusive. The REST field names are used rather than the GraphQL enums
 * because `mergeable` is a plain boolean there, which is the discriminator.
 */
export function fetchPullRequestMergeStateRaw(
  repo: string,
  prNumber: string | number,
  opts: FetchOpts = {}
): ExecResult {
  const { cwd, exec = execWithPath, timeout = DEFAULT_GH_TIMEOUT_MS } = opts;
  return exec(
    [
      "gh",
      "api",
      `repos/${repo}/pulls/${prNumber}`,
      "--jq",
      "{mergeable: .mergeable, mergeable_state: .mergeable_state}",
    ],
    { cwd, timeout }
  );
}

/**
 * Resolve the merge-base commit SHA between a PR's base branch and its head
 * SHA, via GitHub's compare API (`GET /compare/{base}...{head}`). ONE `gh`
 * call. Used by the mt#2874 growth-justification gate to isolate what THIS
 * PR's diff contributed to the compiled `CLAUDE.md`: the gate compiles the rule
 * sources of the head and of this commit (./always-loaded-size). Comparing head
 * against the PR's OWN base branch head (rather than the merge-base) would also
 * count unrelated growth from sibling PRs that landed on `main` after this PR
 * branched.
 *
 * Returns `null` on any failure (network, missing branch/ref, empty/
 * malformed output). The growth gate refuses the merge on `null`, saying that
 * it could not measure.
 */
export function fetchMergeBaseSha(
  repo: string,
  base: string,
  head: string,
  opts: FetchOpts = {}
): string | null {
  const { cwd, exec = execWithPath, timeout = DEFAULT_GH_TIMEOUT_MS } = opts;
  const result = exec(
    ["gh", "api", `repos/${repo}/compare/${base}...${head}`, "--jq", ".merge_base_commit.sha"],
    { cwd, timeout }
  );
  if (result.exitCode !== 0) return null;
  const sha = result.stdout.trim();
  return sha.length > 0 ? sha : null;
}

/**
 * Fetch a file's size in BYTES at a given git ref, via GitHub's contents API
 * (`GET /contents/{path}?ref={ref}`). ONE `gh` call. Uses the response's
 * `.size` field directly (already byte-counted server-side, matching `wc
 * -c`) rather than decoding the base64 `content` field just to measure its
 * length.
 *
 * Returns `0` when the file does not exist at that ref — a legitimately-
 * absent file (e.g. a PR that newly adds `CLAUDE.md`, or a merge-base that
 * predates the file) contributes zero growth from that side of the diff,
 * not a fetch failure. Returns `null` on any OTHER failure (network, auth,
 * rate-limit, parse).
 *
 * No hook calls this at present: the growth gate measures by compiling rule
 * sources, because the size of a committed file says nothing once generated
 * files are not committed.
 *
 * 404 detection: `gh api` reports every non-2xx response as `gh: <message>
 * (HTTP <code>)` on stderr, and the literal `(HTTP 404)` suffix is matched,
 * not a loose "not found" substring. This endpoint's 404 does not distinguish
 * "file absent" from "repo or ref invalid" (missing file: `gh: Not Found (HTTP
 * 404)`; missing repo: the same; invalid ref: `gh: No commit found for the ref
 * ... (HTTP 404)`), so a caller must pass a repo and a ref it already knows to
 * exist, or `0` may mean either.
 */
export function fetchFileSizeAtRef(
  repo: string,
  path: string,
  ref: string,
  opts: FetchOpts = {}
): number | null {
  const { cwd, exec = execWithPath, timeout = DEFAULT_GH_TIMEOUT_MS } = opts;
  const result = exec(["gh", "api", `repos/${repo}/contents/${path}?ref=${ref}`, "--jq", ".size"], {
    cwd,
    timeout,
  });
  if (result.exitCode !== 0) {
    // Match gh's actual HTTP-status suffix, not a loose "not found" substring.
    if (/\(HTTP 404\)/.test(result.stderr)) return 0;
    return null;
  }
  const size = parseInt(result.stdout.trim(), 10);
  return Number.isFinite(size) ? size : null;
}

/** Fetch a PR's body only, by number. ONE call. */
export function fetchPrBody(
  repo: string,
  prNumber: number,
  opts: FetchOpts = {}
): { ok: true; body: string } | { ok: false; error: string } {
  const { cwd, exec = execWithPath, timeout = DEFAULT_GH_TIMEOUT_MS } = opts;
  const result = exec(
    ["gh", "pr", "view", String(prNumber), "--repo", repo, "--json", "body", "--jq", ".body"],
    { cwd, timeout }
  );
  if (result.timedOut) {
    return { ok: false, error: `gh pr view timed out: ${result.stderr || "(no stderr)"}` };
  }
  if (result.exitCode !== 0) {
    return {
      ok: false,
      error: `gh pr view exited ${result.exitCode}: ${result.stderr || "(no stderr)"}`,
    };
  }
  return { ok: true, body: result.stdout };
}

/**
 * Resolve `{prNumber, body}` for a task's branch in ONE call. Returns `null`
 * when no PR exists for the branch (legitimate — branch hasn't pushed yet,
 * PR already merged, etc.), distinct from a structured failure for
 * transport errors — matches block-out-of-band-merge.ts's pre-mt#2617
 * `resolvePrFromTask` contract exactly (silent-allow on notFound, fail-open
 * WITH a warning on transport error).
 */
export function resolvePrBodyFromTask(
  repo: string,
  task: string,
  opts: FetchOpts = {}
): { ok: true; prNumber: number; body: string } | { ok: false; error: string } | null {
  const { cwd, exec = execWithPath, timeout = DEFAULT_GH_TIMEOUT_MS } = opts;
  if (!task) return null;
  const branch = opts.headBranch ?? `task/${task.replace("#", "-")}`;
  const result = exec(
    ["gh", "pr", "list", "--repo", repo, "--head", branch, "--json", "number,body", "--jq", ".[0]"],
    { cwd, timeout }
  );
  if (result.timedOut) {
    return { ok: false, error: `gh pr list timed out: ${result.stderr || "(no stderr)"}` };
  }
  if (result.exitCode !== 0) {
    return {
      ok: false,
      error: `gh pr list exited ${result.exitCode}: ${result.stderr || "(no stderr)"}`,
    };
  }
  const trimmed = result.stdout.trim();
  if (!trimmed || trimmed === "null") return null;
  let parsed: { number?: unknown; body?: unknown };
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    return {
      ok: false,
      error: `failed to parse gh pr list response: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  if (typeof parsed.number !== "number" || typeof parsed.body !== "string") {
    return { ok: false, error: "gh pr list response missing number or body field" };
  }
  return { ok: true, prNumber: parsed.number, body: parsed.body };
}

// ---------------------------------------------------------------------------
// fetchPrContext — the consolidated top-level entry point (mt#2617)
// ---------------------------------------------------------------------------

export type FetchPrContextOptions = FetchOpts & {
  /** The limit of the lookup of the pull request, where it differs from `timeout`. */
  lookupTimeout?: number;
  /** Which optional pieces to also fetch, beyond the always-fetched meta. */
  include?: {
    files?: boolean;
  };
} & (
    | {
        /** Resolve by task ID, by head branch `headBranch` or else `task/<id>`. */
        task: string;
        prNumber?: undefined;
      }
    | {
        /** Resolve by known PR number (e.g. extracted from a merge URL). */
        prNumber: number;
        task?: undefined;
      }
  );

export interface PrContextSuccess {
  ok: true;
  prNumber: number;
  headSha: string;
  baseBranch: string;
  title: string;
  body: string;
  files: PrFile[];
  /** Set when `include.files` was asked for and `files` is not the whole list. */
  filesFailure?: string;
  warnings: string[];
  /** Number of `gh` subprocess invocations made to build this result. */
  ghCallCount: number;
}
export interface PrContextFailure {
  ok: false;
  warning: string;
  /**
   * Why there was no usable answer. Absent when GitHub answered that the branch has no open
   * pull request; a gate that must not read "could not look" as "nothing there" checks this.
   * A lookup by number cannot tell the two apart and always sets it.
   */
  lookupFailure?: string;
  /**
   * Any non-fatal warnings accumulated BEFORE resolution failed (mt#2617 R1
   * BLOCKING #2). Pre-mt#2617, execution-evidence and deploy-verification
   * fetched files and meta as two INDEPENDENT calls, so a files-fetch
   * warning could exist even when meta resolution ultimately failed — and
   * the pre-refactor fail-open path surfaced both. `fetchPrContext` resolves
   * meta FIRST and returns immediately on failure (files are never
   * attempted), so this is currently always `[]` — kept as a field (rather
   * than omitted) so callers always merge `warning` + `warnings` the same
   * way regardless of `ok`, and so a future change to the resolution order
   * can populate it without an API change.
   */
  warnings: string[];
  ghCallCount: number;
}
export type PrContextResult = PrContextSuccess | PrContextFailure;

/**
 * How long the second ask for the pull request may take. Half the first: the growth gate's steps
 * leave no room for a second ask of full length inside its hook's limit.
 */
export const SECOND_LOOKUP_LIMIT_MS = 5000;

/**
 * `context` asked for once more, when GitHub gave no answer about the pull request. An answered
 * lookup, "there is none" included, is returned unchanged. `lookupFailure` stays set when the
 * second ask did not answer either; the caller then decides what that means for it.
 */
export function retryUnansweredLookup(
  repo: string,
  options: FetchPrContextOptions,
  context: PrContextResult
): PrContextResult {
  if (context.ok || context.lookupFailure === undefined) return context;
  const retry = fetchPrContext(repo, { ...options, lookupTimeout: SECOND_LOOKUP_LIMIT_MS });
  return { ...retry, ghCallCount: context.ghCallCount + retry.ghCallCount };
}

/**
 * `context` with the file list asked for once more, when the first ask did not give it.
 * `filesFailure` stays set when the second ask did not either; the caller then decides what an
 * unread list means for it. The warnings of the list asks are dropped: the caller says its own.
 */
export function retryUnreadFiles(
  repo: string,
  context: PrContextSuccess,
  opts: FetchOpts = {}
): PrContextSuccess {
  if (!context.filesFailure) return context;
  const retry = fetchPrFiles(repo, context.prNumber, opts);
  return {
    ...context,
    files: retry.files,
    filesFailure: retry.failure,
    warnings: context.warnings.filter((w) => !w.startsWith("fetchPrFiles:")),
    ghCallCount: context.ghCallCount + 1,
  };
}

/**
 * The limit for a second ask, in a hook that started at `startMs` and is stopped after
 * `hookLimitMs`. A stopped hook lets the call through, so the ask gets no more than what leaves
 * time to answer.
 */
export function secondAskLimitMs(startMs: number, hookLimitMs: number): number {
  const left = hookLimitMs - (Date.now() - startMs) - 5000;
  return Math.max(1000, Math.min(PR_FILES_TIMEOUT_MS, left));
}

/**
 * Fetch everything a merge gate typically needs about a PR — title, body,
 * files, head SHA, and base branch — in as few `gh` calls as possible.
 *
 * Resolution: pass `prNumber` when already known, otherwise `task` and, where
 * it is known, `headBranch` — one call either way.
 *
 * `include.files` additionally fetches the PR's changed-file list (one more
 * call — the file-status data isn't available from `gh pr view`, only from
 * the paginated files REST endpoint).
 */
export function fetchPrContext(repo: string, options: FetchPrContextOptions): PrContextResult {
  const { cwd, timeout, include = {} } = options;
  const counting = withCallCounter(options.exec ?? execWithPath);
  const fetchOpts: FetchOpts = {
    headBranch: options.headBranch,
    cwd,
    exec: counting.exec,
    timeout,
  };

  let meta: PrMeta | null;
  let resolutionWarning: string | undefined;
  let lookupFailure: string | undefined;
  const lookupOpts = { ...fetchOpts, timeout: options.lookupTimeout ?? timeout };
  if (options.prNumber !== undefined) {
    meta = fetchPrMetaByNumber(repo, options.prNumber, lookupOpts);
    if (!meta) {
      resolutionWarning = `Could not fetch PR #${options.prNumber} metadata via \`gh pr view\`.`;
      lookupFailure = "gh pr view gave no pull request";
    }
  } else {
    const resolved = resolvePrMetaForTask(repo, options.task, lookupOpts);
    meta = resolved.meta;
    resolutionWarning = resolved.warning;
    lookupFailure = resolved.unanswered;
  }

  if (!meta) {
    return {
      ok: false,
      warning: resolutionWarning ?? "Could not resolve PR metadata.",
      ...(lookupFailure !== undefined ? { lookupFailure } : {}),
      warnings: [],
      ghCallCount: counting.count(),
    };
  }

  const warnings: string[] = [];
  let files: PrFile[] = [];
  let filesFailure: string | undefined;
  if (include.files) {
    const filesResult = fetchPrFiles(repo, meta.number, fetchOpts);
    files = filesResult.files;
    filesFailure = filesResult.failure;
    if (filesResult.warning) warnings.push(filesResult.warning);
  }

  return {
    ok: true,
    prNumber: meta.number,
    headSha: meta.headSha,
    baseBranch: meta.baseBranch,
    title: meta.title,
    body: meta.body,
    files,
    ...(filesFailure ? { filesFailure } : {}),
    warnings,
    ghCallCount: counting.count(),
  };
}

/**
 * Build the ordered list of warning strings a gate should surface when
 * `fetchPrContext` fails (mt#2617 R1 BLOCKING #2). Accumulated per-call
 * warnings (`failure.warnings` — currently always `[]`, see the field's doc
 * comment) come first, matching the pre-mt#2617 ordering where
 * `topLevelWarnings` (e.g. a `fetchPrFiles` warning) preceded the terminal
 * "could not fetch PR metadata" message. The single resolution `warning`
 * comes last. Shared here so every gate's fail-open path surfaces the same
 * information the same way, instead of each gate re-deriving its own
 * (potentially lossy) join.
 */
export function formatContextFailureWarnings(failure: PrContextFailure): string[] {
  return [...failure.warnings, failure.warning];
}
