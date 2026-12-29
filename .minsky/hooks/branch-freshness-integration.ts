// A completed integration is evidence about history, never permission to merge over edits.
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { relative, resolve } from "node:path";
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
  identifyFile?: FileIdentity;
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

type FileIdentity = (path: string) => string | null;

const CHUNK_BYTES = 64 * 1024;

/** Compare raw bytes in memory. Never follow a link, run a filter or write a Git object. */
function workingFileIdentity(repoDir: string, path: string, deadline: number): string | null {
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
      return null;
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
function pendingFiles(git: GitRead, identify: FileIdentity): string | null {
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
    if (identity === null) return null;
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
): Snapshot | null {
  if (
    git("rev-parse", "--git-dir") !== ".git" ||
    git("symbolic-ref", "HEAD") !== `refs/heads/${branch}` ||
    !oneOrigin(git)
  )
    return null;
  const pending = pendingFiles(git, identify);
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
  const identify =
    request.identifyFile ??
    ((path: string) => workingFileIdentity(request.repoDir, path, request.deadline));
  const pins = snapshot(git, currentBranch, mainRef, identify);
  if (!pins || !advertised(git, currentBranch, mainRef, pins)) {
    return refuse("The pending files or the current destination could not be verified.");
  }
  for (const ancestor of [pins.base, pins.tip]) {
    if (git("merge-base", "--is-ancestor", ancestor, pins.head) !== "") {
      return refuse("Could not confirm both remote tips in the local history.");
    }
  }
  const after = snapshot(git, currentBranch, mainRef, identify);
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
