// Branch-freshness marker (mt#1522)
//
// Closes the residual Class-2 TOCTOU race left open by mt#1483: between the
// freshness hook's allow decision and `session_commit`'s actual push,
// `origin/main` can advance. The agent's branch push succeeds (it's a
// fast-forward of `origin/<branch>`, not `origin/main`), but the new commit
// is now built on a stale base — same shape of bug the hook is designed to
// prevent, just at a smaller (~seconds) time scale.
//
// Mechanism: the hook captures `origin/main`'s SHA at allow time and writes
// a marker to `.git/.minsky-freshness-sha`. session_commit reads the marker,
// re-fetches origin and resolves `origin/main`. If main moved, it asks what
// the hook asks (mt#3484): do main's new commits touch a file that this push
// sends? Only then, or when that cannot be determined, is the push refused.
//
// A refused commit stays in the branch, and the hook writes a new marker, with
// the main of then, before the next call. So a refusal also records the SHA it
// compared from (`REFUSED_MARKER_FILENAME`). The next check compares from
// there, until one passes (mt#6363).
//
// §7b TOCTOU enumeration on the CAS check itself:
//   - Read atomicity: marker is a single read; current-SHA is a single
//     `git rev-parse` after fetch. PASS.
//   - Decision-action gap: between CAS pass and push, origin/main can
//     advance again. ACCEPT — irreducible (no remote locking primitive)
//     AND FF-conflict-preserving (push to origin/<branch> doesn't conflict
//     with origin/main advances). The push-duration window is ms-class,
//     orders of magnitude smaller than the seconds-class gap we're closing.
//   - Stale-read at read time: forced fresh `git fetch` before SHA resolve.
//     PASS.
//
// Override path: when MINSKY_SKIP_FRESHNESS=1, the hook exits before
// writing a marker. session_commit's CAS check reads no marker and bypasses,
// unless an earlier call was refused: see `checkFreshnessCas`.

import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// PR #963 R2 BLOCKING #2 fix: this module is imported by the
// `.claude/hooks/check-branch-fresh.ts` hook to access writeFreshnessMarker.
// Importing app-domain modules (errors/, schemas/, etc.) from here would
// drag transitive dependencies into the hook's dependency surface, slowing
// startup and introducing fragility. So `FreshnessCasError` lives in the
// session-commands callsite (where the throw happens), not here. This module
// imports only `node:fs` + `node:path`.

/**
 * Filename of the freshness marker, scoped to `.git/`. Per-repo, hidden
 * inside the git dir so it doesn't pollute the working tree. Transient —
 * cleaned up after every session_commit attempt.
 *
 * Must stay in sync with the literal in `.claude/hooks/check-branch-fresh.ts`.
 */
export const FRESHNESS_MARKER_FILENAME = ".minsky-freshness-sha";

/** A comparison still owed after a refusal or a pending local integration. Cleared only on success. */
export const REFUSED_MARKER_FILENAME = ".minsky-freshness-refused";

export interface FreshnessMarkerPayload {
  /** The detected default-branch ref (e.g., "origin/main"). */
  mainRef: string;
  /** The SHA of mainRef captured by the hook at allow time. */
  sha: string;
  /** The tool name the hook fired against (e.g., "mcp__minsky__session_commit"). */
  toolName: string;
  /** ISO timestamp of capture. */
  ts: string;
  /** Require a successful push-time comparison even before the first refusal. */
  requireComparison?: true;
}

/**
 * Path to the marker file given a session/repo workdir. Assumes the workdir
 * is a regular git repository whose `.git/` directory already exists. For
 * bare repos, worktrees, or unusual layouts, the right path may differ —
 * such cases are out of scope here (the hook only fires inside a session
 * workspace, which is always a regular checkout). PR #963 R1 NON-BLOCKING
 * #7 noted this assumption.
 */
export function markerPath(workdir: string, filename = FRESHNESS_MARKER_FILENAME): string {
  return join(workdir, ".git", filename);
}

/**
 * Write a freshness marker. Best-effort: returns the failure reason on I/O
 * error so the caller can warn but not abort. (A failed marker write means
 * the CAS check won't fire on the next push — same outcome as no hook ran,
 * which is the pre-mt#1522 baseline.)
 *
 * Does NOT create `.git/` if missing — assumes the workdir is a git repo
 * (which it always is in a session workspace). Failure to find `.git/`
 * shows up as an `ENOENT` whose reason is returned in the result.
 */
export function writeFreshnessMarker(
  workdir: string,
  payload: FreshnessMarkerPayload,
  filename = FRESHNESS_MARKER_FILENAME
): { ok: boolean; reason?: string } {
  try {
    writeFileSync(markerPath(workdir, filename), JSON.stringify(payload), "utf8");
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Strict regex for the `mainRef` field. Refs are restricted to alphanumeric,
 * dot, underscore, slash, and dash — AND the first character must NOT be
 * a dash. Critically rejects:
 *   - Shell metacharacters (quotes, backticks, semicolons, dollar signs,
 *     parentheses) so the value is safe to interpolate into a shell command.
 *     PR #963 R1 BLOCKING #1 fix.
 *   - Refs that start with `-` (e.g., `--help`), which `git rev-parse` would
 *     parse as command-line OPTIONS rather than ref names. PR #963 R2
 *     BLOCKING #1 fix — addresses option-injection, distinct from shell
 *     metacharacter injection.
 *
 * Examples accepted: `origin/main`, `origin/master`, `origin/feature/branch`,
 * `refs/remotes/origin/HEAD`, `_internal/x`.
 * Examples rejected: `origin/main"; rm -rf /`, `origin/$(touch pwn)`,
 * `--help`, `-h`, `--exec=...`, anything with backticks or shell control
 * chars.
 */
const SAFE_REF_RE = /^[A-Za-z0-9_./][A-Za-z0-9._/-]*$/;

/** Strict regex for the `sha` field — must be exactly 40 lowercase hex chars. */
const SHA_RE = /^[0-9a-f]{40}$/;

/**
 * Read and parse the freshness marker. Returns null when:
 *   - File does not exist (no hook fired, or override active).
 *   - File exists but cannot be read (permissions, etc.).
 *   - File contents are not valid JSON.
 *   - File parses but is missing required fields.
 *   - File parses but `mainRef` contains shell metacharacters.
 *   - File parses but `sha` is not 40 lowercase hex chars.
 *
 * Each null return is a bypass signal — the CAS check should proceed-without-check
 * rather than fail closed, since a corrupted/malicious/missing marker means we
 * have no captured SHA to compare against. Strict shape validation closes the
 * command-injection vector at the CAS site (PR #963 R1).
 */
export function readFreshnessMarker(
  workdir: string,
  filename = FRESHNESS_MARKER_FILENAME
): FreshnessMarkerPayload | null {
  const p = markerPath(workdir, filename);
  if (!existsSync(p)) return null;
  let raw: string;
  try {
    raw = readFileSync(p, { encoding: "utf8" }) as string;
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const fields = parsed as Record<string, unknown>;
  if (
    typeof fields["mainRef"] !== "string" ||
    typeof fields["sha"] !== "string" ||
    typeof fields["toolName"] !== "string" ||
    typeof fields["ts"] !== "string"
  ) {
    return null;
  }
  if (!SAFE_REF_RE.test(fields["mainRef"])) return null;
  if (!SHA_RE.test(fields["sha"])) return null;
  return {
    mainRef: fields["mainRef"],
    sha: fields["sha"],
    toolName: fields["toolName"],
    ts: fields["ts"],
    ...(fields["requireComparison"] === true ? { requireComparison: true } : {}),
  };
}

/**
 * An all-files commit over an integrated base owes a successful comparison. Keep
 * the baseline in the same durable slot that already enforces comparison after
 * a refusal. This records an obligation, not a refusal. Older commit processes
 * also check this slot, and a failed attempt cannot lose it when cleaning up
 * the per-call marker. Never replace an existing obligation with a newer base.
 */
export function retainRequiredComparison(workdir: string, pin: FreshnessMarkerPayload): boolean {
  const marker = { ...pin, requireComparison: true } as const;
  const path = markerPath(workdir, REFUSED_MARKER_FILENAME);
  try {
    if (!existsSync(path)) {
      writeFileSync(path, JSON.stringify(marker), { encoding: "utf8", flag: "wx" });
    }
  } catch {
    // intentional-swallow: an unreadable, concurrent or failed reservation must deny the commit.
    return false;
  }
  const owed = readFreshnessMarker(workdir, REFUSED_MARKER_FILENAME);
  if (owed?.mainRef !== pin.mainRef || owed.sha !== pin.sha) return false;
  if (!writeFreshnessMarker(workdir, marker).ok) return false;
  const saved = readFreshnessMarker(workdir);
  return (
    saved?.requireComparison === true &&
    saved.mainRef === pin.mainRef &&
    saved.sha === pin.sha &&
    saved.ts === pin.ts &&
    saved.toolName === pin.toolName
  );
}

/**
 * Best-effort cleanup of the marker file. Silent on missing-file or
 * unlink-failure — transient state that doesn't survive is acceptable.
 *
 * Intended to run unconditionally on every session_commit attempt
 * (success or failure) so that the next attempt starts with a fresh slate.
 */
export function cleanupFreshnessMarker(
  workdir: string,
  filename = FRESHNESS_MARKER_FILENAME
): void {
  const p = markerPath(workdir, filename);
  if (!existsSync(p)) return;
  try {
    unlinkSync(p);
  } catch {
    // best-effort cleanup
  }
}

/** Injectable deps for `checkFreshnessCas` — tests pass fakes here. */
export interface FreshnessCasDeps {
  /** Refresh remote-tracking refs from origin. Returns true on success. */
  fetchOrigin: (workdir: string) => Promise<boolean>;
  /** Resolve a ref to its 40-char SHA. Returns null if the ref does not exist. */
  resolveRefSha: (workdir: string, ref: string) => Promise<string | null>;
  /**
   * The files that the push sends and that main changed between `since` and `current`. A throw
   * means it could not be determined.
   */
  findSharedFiles: (workdir: string, since: string, current: string) => Promise<string[]>;
  /** Read the current marker if any (defaults to `readFreshnessMarker`). */
  readMarker?: (workdir: string) => FreshnessMarkerPayload | null;
  /** The record of a refused push (defaults to `REFUSED_MARKER_FILENAME` in `.git/`). */
  refusal?: FreshnessRefusalStore;
  /** Whether this process runs under the hook's override (defaults to reading the environment). */
  isOverridden?: () => boolean;
}

/** `MINSKY_SKIP_FRESHNESS=1 minsky session commit`: the override as the hook's page documents it. */
const isOverriddenByEnv = (): boolean => process.env["MINSKY_SKIP_FRESHNESS"] === "1";

export interface FreshnessRefusalStore {
  read: (workdir: string) => FreshnessMarkerPayload | null;
  write: (workdir: string, marker: FreshnessMarkerPayload) => { ok: boolean; reason?: string };
  clear: (workdir: string) => void;
}

const refusalOnDisk: FreshnessRefusalStore = {
  read: (workdir) => readFreshnessMarker(workdir, REFUSED_MARKER_FILENAME),
  write: (workdir, marker) => writeFreshnessMarker(workdir, marker, REFUSED_MARKER_FILENAME),
  clear: (workdir) => cleanupFreshnessMarker(workdir, REFUSED_MARKER_FILENAME),
};

/** How many shared files a refusal names. */
const NAMED_FILES_LIMIT = 10;

export type FreshnessCasBypass = "no-marker" | "fetch-failed" | "ref-unresolvable";

export interface FreshnessCasResult {
  /** True iff the push should proceed (bypass, main did not move, or no file is shared). */
  ok: boolean;
  /** When ok=false: human-readable explanation for the agent. */
  reason?: string;
  /** When a marker was found: the captured SHA (for logging). */
  capturedSha?: string;
  /** When the check ran fully: the SHA seen at push time. */
  currentSha?: string;
  /** When the check was bypassed: the reason class. */
  bypass?: FreshnessCasBypass;
  /**
   * The marker's `mainRef` (e.g. "origin/main") — set whenever a marker was
   * found (every branch past the `no-marker` bypass). mt#3049 review R1:
   * threaded through so callers constructing a diagnostic error (e.g.
   * `FreshnessCasError`) don't have to re-read the marker themselves or
   * fall back to an empty string.
   */
  mainRef?: string;
}

/**
 * Verify that main has not changed a file of this push since the freshness hook
 * captured `mainRef`, or since the check that refused an earlier call. Returns
 * ok=true to proceed, ok=false with a reason to abort. When the shared files
 * cannot be determined it refuses, as the hook does.
 *
 * A recorded refusal stays in force until a check passes. None of the bypasses
 * below ends it, because none of them means that somebody decided to push: the
 * hook also writes no marker when it ran out of time or did not find the
 * workspace. What does end it is the hook's override in the environment of this
 * process, together with a missing marker. The hook leaves nothing in the
 * workspace that would tell an override it saw in ITS environment from the other
 * two cases, so over MCP such an override does not end a refusal.
 *
 * Bypass conditions without an outstanding comparison (all return ok=true):
 *   - no-marker:        no hook fired (or override active).
 *   - fetch-failed:     network/auth error refreshing remote refs; we'd be
 *                       comparing against possibly-stale local copies, which
 *                       is no worse than the pre-hook baseline.
 *   - ref-unresolvable: the captured ref doesn't exist locally (deleted
 *                       branch, repo restructure); the comparison is moot.
 */
export async function checkFreshnessCas(
  workdir: string,
  deps: FreshnessCasDeps
): Promise<FreshnessCasResult> {
  const readMarker = deps.readMarker ?? readFreshnessMarker;
  const refusal = deps.refusal ?? refusalOnDisk;
  const marker = readMarker(workdir);
  let refused = refusal.read(workdir);
  if (!marker && refused && (deps.isOverridden ?? isOverriddenByEnv)()) {
    refusal.clear(workdir);
    refused = null;
  }
  // The default branch got another name since: only the hook knows the new one.
  if (marker && refused && marker.mainRef !== refused.mainRef) refused = null;
  const from = refused ?? marker;
  if (!from) {
    return { ok: true, bypass: "no-marker" };
  }
  const required = refused !== null || marker?.requireComparison === true;
  const { mainRef, sha: since } = from;

  let currentSha: string | null = null;
  let sharedFiles: string[] = [];
  let undetermined: string | undefined;
  if (!(await deps.fetchOrigin(workdir))) {
    if (!required) return { ok: true, bypass: "fetch-failed", capturedSha: since, mainRef };
    undetermined = "git fetch failed";
  } else {
    currentSha = await deps.resolveRefSha(workdir, mainRef);
    if (currentSha === null) {
      if (!required) return { ok: true, bypass: "ref-unresolvable", capturedSha: since, mainRef };
      undetermined = `${mainRef} does not exist here`;
    } else if (currentSha !== since) {
      try {
        sharedFiles = await deps.findSharedFiles(workdir, since, currentSha);
      } catch (error) {
        undetermined = error instanceof Error ? error.message : String(error);
      }
    }
  }
  const compared = { capturedSha: since, ...(currentSha ? { currentSha } : {}), mainRef };
  if (undetermined === undefined && sharedFiles.length === 0) {
    refusal.clear(workdir);
    return { ok: true, ...compared };
  }

  const recorded = refusal.write(workdir, from);
  const named = sharedFiles.slice(0, NAMED_FILES_LIMIT).join(", ");
  const more = sharedFiles.length - NAMED_FILES_LIMIT;
  return {
    ok: false,
    reason:
      `${
        undetermined === undefined
          ? `${mainRef} advanced from ${since} to ${currentSha} after the freshness hook allowed ` +
            `this work, and its new commits change ${sharedFiles.length} file(s) that this push ` +
            `also sends: ${named}${more > 0 ? `, and ${more} more` : ""}. `
          : `whether ${mainRef}${currentSha ? `, now ${currentSha},` : ""} has changed a file of ` +
            `this push since ${since} could not be determined (${undetermined}). `
      }The commit is kept locally and was NOT pushed. Run session_update to merge ` +
      `${mainRef} into the branch, which also pushes it. Calling session_commit again ` +
      `without that asks the same check.${
        recorded.ok ? "" : ` (This refusal could not be recorded: ${recorded.reason}.)`
      }`,
    ...compared,
  };
}
