// A completed integration is evidence about history, never permission to merge over edits.
import { execWithPath, type ToolHookInput } from "./types";
import type { BranchFreshnessResult } from "./branch-freshness-context";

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
  remember: (ref: string, sha: string) => boolean;
}

type GitRead = (...args: string[]) => string | null;

function reader(request: ProofRequest, exec: typeof execWithPath): GitRead {
  return (...args) => {
    const limit = args[0] === "ls-remote" ? request.fetchTimeout : request.gitTimeout;
    const timeout = Math.min(limit, request.deadline - Date.now());
    if (timeout <= 0) return null;
    const result = exec(["git", "-C", request.repoDir, "--no-replace-objects", ...args], {
      timeout,
      rawStdout: true,
    });
    // A warning about an ambiguous ref can accompany exit zero. Never echo URLs or git output.
    if (result.timedOut || result.exitCode !== 0 || result.stderr.trim()) return null;
    return result.stdout.replace(/\n$/, "");
  };
}

// With rename detection off, each NUL-delimited path has one status. Refuse conflicts and edits
// on both sides of the index: staging everything would discard the separately staged version.
function pendingFiles(git: GitRead): string | null {
  const status = git("status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all");
  if (!status?.endsWith("\0")) return null;
  const paths = new Set<string>();
  for (const row of status.slice(0, -1).split("\0")) {
    if (!/^(?:\?\?|[AMDT] | [MDT]) /.test(row)) return null;
    // A staged deletion plus an untracked replacement is two rows for the same path.
    const path = row.slice(3);
    if (!path || paths.has(path)) return null;
    paths.add(path);
  }
  return status;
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

function snapshot(git: GitRead, branch: string, mainRef: string): Snapshot | null {
  if (
    git("rev-parse", "--git-dir") !== ".git" ||
    git("symbolic-ref", "HEAD") !== `refs/heads/${branch}` ||
    !oneOrigin(git)
  )
    return null;
  const pending = pendingFiles(git);
  if (!pending) return null;
  const branchRef = `origin/${branch}`;
  // Require the same refs the overlap check and the push-time marker will resolve.
  const names = git("rev-parse", "--symbolic-full-name", mainRef, branchRef);
  if (names !== `refs/remotes/${mainRef}\nrefs/remotes/${branchRef}`) return null;
  const ids = git("rev-parse", "HEAD", mainRef, branchRef)?.split("\n");
  if (!ids || ids.length !== 3 || !ids.every((id) => SHA.test(id))) return null;
  const [head, base, tip] = ids;
  if (!head || !base || !tip || head === tip) return null;
  return { head, base, tip, pending };
}

function advertised(git: GitRead, branch: string, mainRef: string, pins: Snapshot): boolean {
  // A fetch can succeed with a restricted refspec, leaving a tracking ref stale.
  const base = `refs/heads/${mainRef.slice("origin/".length)}`;
  const destination = `refs/heads/${branch}`;
  const listing = git("ls-remote", "--symref", "--exit-code", "origin", "HEAD", base, destination);
  const rows = listing?.split("\n");
  return (
    !!rows &&
    rows.length === 4 &&
    rows.includes(`ref: ${base}\tHEAD`) &&
    rows.includes(`${pins.base}\tHEAD`) &&
    rows.includes(`${pins.base}\t${base}`) &&
    rows.includes(`${pins.tip}\t${destination}`)
  );
}

export type IntegrationProof = { verified: true } | { verified: false; reason: string };

function refuse(reason: string): IntegrationProof {
  return { verified: false, reason };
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
    return refuse("The refresh or file comparison was incomplete.");
  }
  const git = reader(request, exec);
  const pins = snapshot(git, currentBranch, mainRef);
  if (!pins || !advertised(git, currentBranch, mainRef, pins)) {
    return refuse("The pending files or the current destination could not be verified.");
  }
  for (const ancestor of [pins.base, pins.tip]) {
    if (git("merge-base", "--is-ancestor", ancestor, pins.head) !== "") {
      return refuse("Could not confirm both remote tips in the local history.");
    }
  }
  const after = snapshot(git, currentBranch, mainRef);
  if (
    !after ||
    after.head !== pins.head ||
    after.tip !== pins.tip ||
    after.base !== pins.base ||
    after.pending !== pins.pending ||
    Date.now() >= request.deadline
  ) {
    return refuse("The checkout changed or the proof ran out of time.");
  }
  if (!request.remember(mainRef, pins.base)) {
    return refuse("Could not retain the checked base for the push.");
  }
  return { verified: true };
}
