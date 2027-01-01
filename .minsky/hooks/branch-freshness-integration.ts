// A completed integration is evidence about history, never permission to merge over edits.
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { relative, resolve } from "node:path";
import { execWithPath, type ToolHookInput } from "./types";
import type { BranchFreshnessResult } from "./branch-freshness-context";
import type { FreshnessReason } from "./fire-log";

const DESCRIPTIONS: Record<FreshnessReason, string> = {
  "workspace-unnamed": "The call did not name a workspace.",
  "refresh-failed": "The remote refresh failed.",
  "comparison-skipped": "The file comparison did not run.",
  "branch-diff-failed": "The initial branch file comparison failed.",
  "main-diff-failed": "The initial main file comparison failed.",
  "working-tree-failed": "The initial working-tree status check failed.",
  "snapshot-warning": "Git exited zero with a warning while checking the initial checkout.",
  "status-warning": "Git status exited zero with a warning on the first snapshot.",
  "index-warning": "The index read exited zero with a warning on the first snapshot.",
  "advertisement-warning": "The remote listing exited zero with a warning.",
  "main-ancestry-warning": "The main ancestry check exited zero with a warning.",
  "topic-ancestry-warning": "The topic ancestry check exited zero with a warning.",
  "recheck-warning": "Git exited zero with a warning while rechecking the checkout.",
  "overlap-unknown": "The initial file comparison was inconclusive.",
  "push-check-skipped": "The outgoing file comparison did not run.",
  "push-check-failed": "The outgoing file comparison failed.",
  "comparison-incomplete": "The comparison lacks a confirmed overlap and matching refs.",
  "history-skipped": "The local history check did not run.",
  "history-unknown": "The local history check was inconclusive.",
  "main-not-integrated": "The local branch lacks the checked upstream tip.",
  "unsupported-commit": "This call is ineligible for the all-files integration check.",
  "checkout-unverified": "The checkout root or branch could not be verified.",
  "origin-unverified": "The fetch and push destinations could not be confirmed as one origin.",
  "pending-unverified": "The pending files or index could not be verified.",
  "refs-unverified": "The local revision and both remote refs could not be pinned.",
  "advertisement-unavailable": "The remote tips could not be read.",
  "advertisement-mismatch": "The remote listing did not match the pinned revisions.",
  "ancestry-unknown": "The ancestry check was inconclusive.",
  "tip-not-integrated": "A remote tip was absent from the pinned history.",
  "recheck-unavailable": "The second checkout snapshot could not be verified.",
  "checkout-changed": "The checkout changed during verification.",
  "deadline-reached": "A Git operation or the integration check ran out of time.",
  "marker-failed": "The required push comparison could not be retained.",
  unknown: "The check could not establish a more specific reason.",
};

const COMMIT = "mcp__minsky__session_commit";
const SHA = /^[0-9a-f]{40}$/;

export function requestsAllFiles(input: ToolHookInput): boolean {
  const args = input.tool_input;
  return (
    input.tool_name === COMMIT &&
    args?.["all"] === true &&
    typeof args["message"] === "string" &&
    args["message"].trim().length > 0 &&
    !args["noStage"] &&
    !args["amend"] &&
    !args["noFiles"] &&
    !args["files"] &&
    !args["overrideReason"]
  );
}

interface ProofRequest {
  repoDir: string;
  result: BranchFreshnessResult;
  refreshed: boolean;
  checkedPush: boolean;
  deadline: number;
  gitTimeout: number;
  fetchTimeout: number;
  identifyFile?: FileIdentity;
  remember: (ref: string, sha: string) => boolean;
}

type GitRead = (...args: string[]) => string | null;

interface ReadEvidence {
  timeout?: true;
  absentAncestor?: true;
  warning?: "status" | "diff-index" | "other";
}

function reader(request: ProofRequest, exec: typeof execWithPath, evidence: ReadEvidence): GitRead {
  return (...args) => {
    const limit = args[0] === "ls-remote" ? request.fetchTimeout : request.gitTimeout;
    const timeout = Math.min(limit, request.deadline - Date.now());
    if (timeout <= 0) {
      evidence.timeout = true;
      return null;
    }
    const result = exec(["git", "-C", request.repoDir, "--no-replace-objects", ...args], {
      timeout,
      rawStdout: true,
    });
    // A warning about an ambiguous ref can accompany exit zero. Never echo URLs or git output.
    if (result.timedOut || result.exitCode !== 0 || result.stderr.trim()) {
      if (result.timedOut) evidence.timeout = true;
      else if (result.exitCode === 0) {
        const operation = args[0];
        evidence.warning =
          operation === "status" || operation === "diff-index" ? operation : "other";
      }
      // Only a clean exit 1 on --is-ancestor is evidence that a tip is missing.
      else if (args[0] === "merge-base" && result.exitCode === 1 && !result.stderr.trim()) {
        evidence.absentAncestor = true;
      }
      return null;
    }
    return result.stdout.replace(/\n$/, "");
  };
}

// An expired byte read is distinct from a file we could not verify for another reason.
type FileRead = string | null | { timedOut: true };
type FileIdentity = (path: string) => FileRead;

const CHUNK_BYTES = 64 * 1024;

/** Compare raw bytes in memory. Never follow a link, run a filter or write a Git object. */
function workingFileIdentity(repoDir: string, path: string, deadline: number): FileRead {
  try {
    const root = realpathSync(repoDir);
    const file = resolve(root, path);
    if (relative(root, file) !== path || realpathSync(file) !== file) return null;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return null;
      const hash = new Bun.CryptoHasher("sha256");
      const chunk = new Uint8Array(CHUNK_BYTES);
      let size = 0;
      while (Date.now() < deadline) {
        const count = readSync(fd, chunk, 0, chunk.length, null);
        if (count === 0) {
          return size === stat.size ? `${stat.mode}:${hash.digest("hex")}` : null;
        }
        hash.update(chunk.subarray(0, count));
        size += count;
      }
      return { timedOut: true };
    } finally {
      closeSync(fd);
    }
  } catch {
    // intentional-swallow: unreadable, missing or changing files cannot authorize a commit.
    return null;
  }
}

// Porcelain records paths and staging state, not content. Include the staged
// object IDs and modes and the bytes of every pending regular file.
function pendingFiles(git: GitRead, identify: FileIdentity): FileRead {
  const status = git("status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all");
  if (!status?.endsWith("\0") || status.includes("\ufffd")) return null;
  const index = git(
    "diff-index",
    "--cached",
    "--raw",
    "--no-abbrev",
    "--no-renames",
    "-z",
    "HEAD",
    "--"
  );
  if (index === null) return null;
  const paths = new Set<string>();
  const files: string[] = [];
  for (const row of status.slice(0, -1).split("\0")) {
    if (!/^(?:\?\?|[AMDT] | [MDT]) /.test(row)) return null;
    // A staged deletion plus an untracked replacement is two rows for the same path.
    const path = row.slice(3);
    if (!path || paths.has(path) || path.split("/").includes("..")) return null;
    paths.add(path);
    if (row.startsWith("D ") || row.startsWith(" D")) continue;
    const identity = identify(path);
    if (typeof identity !== "string") return identity;
    files.push(identity);
  }
  return JSON.stringify([status, index, files]);
}

function oneOrigin(git: GitRead): boolean {
  const fetch = git("remote", "get-url", "--all", "origin");
  return (
    !!fetch &&
    !fetch.includes("\n") &&
    fetch === git("remote", "get-url", "--push", "--all", "origin")
  );
}

interface Snapshot {
  head: string;
  base: string;
  tip: string;
  pending: string;
}

function snapshot(
  git: GitRead,
  branch: string,
  mainRef: string,
  identify: FileIdentity
): Snapshot | FreshnessReason {
  if (
    git("rev-parse", "--git-dir") !== ".git" ||
    git("symbolic-ref", "HEAD") !== `refs/heads/${branch}`
  )
    return "checkout-unverified";
  if (!oneOrigin(git)) return "origin-unverified";
  const pending = pendingFiles(git, identify);
  if (!pending) return "pending-unverified";
  if (typeof pending !== "string") return "deadline-reached";
  const branchRef = `origin/${branch}`;
  // Require the same refs the overlap check and the push-time marker will resolve.
  const names = git("rev-parse", "--symbolic-full-name", mainRef, branchRef);
  if (names !== `refs/remotes/${mainRef}\nrefs/remotes/${branchRef}`) return "refs-unverified";
  const ids = git("rev-parse", "HEAD", mainRef, branchRef)?.split("\n");
  if (!ids || ids.length !== 3 || !ids.every((id) => SHA.test(id))) return "refs-unverified";
  const [head, base, tip] = ids;
  if (!head || !base || !tip || head === tip) return "refs-unverified";
  return { head, base, tip, pending };
}

function advertised(git: GitRead, branch: string, mainRef: string, pins: Snapshot): boolean | null {
  // A fetch can succeed with a restricted refspec, leaving a tracking ref stale.
  const base = `refs/heads/${mainRef.slice("origin/".length)}`;
  const destination = `refs/heads/${branch}`;
  const listing = git("ls-remote", "--symref", "--exit-code", "origin", "HEAD", base, destination);
  if (listing === null) return null;
  const rows = listing.split("\n");
  return (
    rows.length === 4 &&
    rows.includes(`ref: ${base}\tHEAD`) &&
    rows.includes(`${pins.base}\tHEAD`) &&
    rows.includes(`${pins.base}\t${base}`) &&
    rows.includes(`${pins.tip}\t${destination}`)
  );
}

export type IntegrationProof =
  | { verified: true }
  | { verified: false; code: FreshnessReason; reason: string };

function refuse(code: FreshnessReason): IntegrationProof {
  return { verified: false, code, reason: DESCRIPTIONS[code] };
}

interface DenialEvidence {
  input: ToolHookInput;
  named: boolean;
  refreshed: boolean;
  result: BranchFreshnessResult;
  pushStarted: boolean;
  checkedPush: boolean;
  checkedHistory: boolean;
  localHasMain: boolean | null;
  missingMainConfirmed: boolean;
  integration: IntegrationProof | undefined;
}

// This runs only after denial. Use observed outcomes in evaluation order, with no new Git reads.
export function commitRefusal(e: DenialEvidence): FreshnessReason | undefined {
  if (e.input.tool_name !== COMMIT) return undefined;
  if (!e.named) return "workspace-unnamed";
  if (!e.refreshed) return "refresh-failed";
  if (!e.result.comparisonRan || !e.result.overlap) return "comparison-skipped";
  // addPushOverlap can preserve a known overlap or produce an undetermined result on error.
  if (e.pushStarted && !e.checkedPush) return "push-check-failed";
  const failure = e.result.overlap.undetermined;
  // The push probe can include arbitrary text. Only the three fixed initial failures identify a step.
  if (failure === "branch-diff probe failed") return "branch-diff-failed";
  if (failure === "main-diff probe failed") return "main-diff-failed";
  if (failure === "working-tree probe failed") return "working-tree-failed";
  if (failure) return "overlap-unknown";
  if (!e.checkedPush) return "push-check-skipped";
  if (!e.checkedHistory) return "history-skipped";
  if (e.localHasMain === null) return "history-unknown";
  if (!e.localHasMain) return e.missingMainConfirmed ? "main-not-integrated" : "history-unknown";
  if (!requestsAllFiles(e.input)) return "unsupported-commit";
  return e.integration && !e.integration.verified ? e.integration.code : "unknown";
}

export function refusalHeading(code: FreshnessReason): string {
  return `Branch-freshness guard [${code}] ${DESCRIPTIONS[code]}`;
}

/** Only called for a named, blocked all-files commit with a previously integrated local base. */
export function verifyIntegration(
  request: ProofRequest,
  exec: typeof execWithPath = execWithPath
): IntegrationProof {
  const { result, refreshed, checkedPush } = request;
  const { currentBranch, branchRef, mainRef, overlap } = result;
  if (
    !refreshed ||
    !checkedPush ||
    !result.comparisonRan ||
    !result.blocked ||
    !overlap?.overlaps ||
    overlap.undetermined ||
    !overlap.sharedFiles.length ||
    !currentBranch ||
    branchRef !== `origin/${currentBranch}` ||
    !mainRef?.startsWith("origin/") ||
    mainRef === branchRef
  ) {
    return refuse(!refreshed ? "refresh-failed" : "comparison-incomplete");
  }
  const evidence: ReadEvidence = {};
  const git = reader(request, exec, evidence);
  const failedRead = (why: FreshnessReason, warning: FreshnessReason) => {
    if (evidence.timeout) return refuse("deadline-reached");
    return refuse(evidence.warning ? warning : why);
  };
  const identify =
    request.identifyFile ??
    ((path: string) => workingFileIdentity(request.repoDir, path, request.deadline));
  const pins = snapshot(git, currentBranch, mainRef, identify);
  if (typeof pins === "string") {
    if (evidence.warning === "status") return refuse("status-warning");
    if (evidence.warning === "diff-index") return refuse("index-warning");
    return failedRead(pins, "snapshot-warning");
  }
  const matched = advertised(git, currentBranch, mainRef, pins);
  if (!matched) {
    return failedRead(
      matched === null ? "advertisement-unavailable" : "advertisement-mismatch",
      "advertisement-warning"
    );
  }
  for (const [ancestor, warning] of [
    [pins.base, "main-ancestry-warning"],
    [pins.tip, "topic-ancestry-warning"],
  ] as const) {
    if (git("merge-base", "--is-ancestor", ancestor, pins.head) !== "") {
      return failedRead(
        evidence.absentAncestor ? "tip-not-integrated" : "ancestry-unknown",
        warning
      );
    }
  }
  const after = snapshot(git, currentBranch, mainRef, identify);
  if (after === "deadline-reached") return refuse(after);
  if (typeof after === "string") return failedRead("recheck-unavailable", "recheck-warning");
  if (
    after.head !== pins.head ||
    after.tip !== pins.tip ||
    after.base !== pins.base ||
    after.pending !== pins.pending
  ) {
    return refuse("checkout-changed");
  }
  if (Date.now() >= request.deadline) return refuse("deadline-reached");
  if (!request.remember(mainRef, pins.base)) {
    return refuse("marker-failed");
  }
  return { verified: true };
}
