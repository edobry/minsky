/**
 * Session Cleanup Domain Logic
 *
 * Identifies and removes stale/orphaned sessions via `deriveSessionLiveness`.
 * Completes the session lifecycle: create → track → clean.
 */
import { existsSync, lstatSync, readdirSync } from "node:fs";
import type { SessionProviderInterface, SessionRecord, SessionLiveness } from "./types";
import { deriveSessionLiveness, SessionStatus } from "./types";
import { getSessionsDir } from "@minsky/shared/paths";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "../errors";
import type { GitServiceInterface } from "../git/types";
import { DELETING_SUFFIX } from "../utils/directory-jobs";
import { isManagedPath } from "../utils/managed-workspace-path";

export interface CleanupCandidate {
  session: SessionRecord;
  reason: "stale" | "orphaned" | "older-than";
  liveness: SessionLiveness;
}

export interface CleanupSkipped {
  session: SessionRecord;
  reason: string;
}

export interface IdentifyCleanupCandidatesOptions {
  includeStale?: boolean;
  includeOrphaned?: boolean;
  olderThanMs?: number;
}

/**
 * Parse a duration string like "7d", "24h", "30m", "60s", "1500ms", "2w"
 * into milliseconds. Returns null if the string cannot be parsed.
 */
export function parseDuration(str: string): number | null {
  const match = str.match(/^(\d+)(ms|s|m|h|d|w)$/);
  if (!match || !match[1] || !match[2]) return null;
  const value = parseInt(match[1], 10);
  const unit = match[2] as "ms" | "s" | "m" | "h" | "d" | "w";
  const multipliers: Record<typeof unit, number> = {
    ms: 1,
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
    w: 604_800_000,
  };
  return value * multipliers[unit];
}

/**
 * Determine whether a session directory exists on the local filesystem.
 */
function sessionDirExists(sessionId: string): boolean {
  const dir = `${getSessionsDir()}/${sessionId}`;
  return existsSync(dir);
}

/** How long the check waits for git before it gives up and reports a failure. */
const STATUS_TIMEOUT_MS = 30_000;

/**
 * The answer of the check before a workspace is deleted. `deletable` is true
 * only when there is nothing on disk or git reports nothing unsaved.
 */
export type WorkspaceDeletionCheck = { deletable: true } | { deletable: false; reason: string };

/**
 * Check a workspace folder for unsaved changes (mt#6040).
 *
 * Anything that stops the check from getting an answer (no git service, an
 * unreadable folder, damaged or missing git data, a timeout) means "not
 * deletable", with the reason.
 *
 * Not looked at: commits that exist only in this clone, stashes, and files git
 * ignores.
 */
export async function checkWorkspaceForUnsavedChanges(
  dir: string,
  gitService: Pick<GitServiceInterface, "execInRepository"> | undefined,
  timeoutMs: number = STATUS_TIMEOUT_MS
): Promise<WorkspaceDeletionCheck> {
  const failed = (why: string): WorkspaceDeletionCheck => ({
    deletable: false,
    reason: `uncommitted-changes-check-failed: ${why}`,
  });

  try {
    // An empty folder holds nothing to lose.
    if (readdirSync(dir).length === 0) return { deletable: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { deletable: true };
    return failed(getLoggableErrorSummary(error));
  }

  if (!gitService) return failed("no git service available");

  try {
    // `--git-dir`: without it git searches the parent folders when the
    // workspace's own git data is gone, and answers for another repository.
    // `2>&1`: git exits 0 when it cannot open a folder and only warns, so the
    // warnings have to be part of what is judged.
    const output = await gitService.execInRepository(
      dir,
      "git --no-optional-locks --git-dir=.git --work-tree=. status --porcelain " +
        "--untracked-files=normal --ignore-submodules=none 2>&1",
      { timeoutMs }
    );
    const lines = output.split("\n").filter((line) => line.trim().length > 0);
    if (lines.length === 0) return { deletable: true };
    const warning = lines.find((line) => line.startsWith("warning:"));
    if (warning) return failed(warning);
    return { deletable: false, reason: "uncommitted-changes" };
  } catch (error) {
    return failed(getLoggableErrorSummary(error));
  }
}

/**
 * Identify sessions that are candidates for cleanup based on the given options.
 *
 * Safety invariants enforced here (before any deletion):
 * - MERGED sessions are never included (terminal state, preserve data)
 * - CLOSED sessions are never included (already closed)
 * - If no filter flags are given, defaults to includeStale + includeOrphaned
 *
 * Note: uncommitted-changes check is NOT done here — it's a per-candidate
 * check in the command layer (requires gitService and is expensive).
 */
export async function identifyCleanupCandidates(
  sessionProvider: SessionProviderInterface,
  options: IdentifyCleanupCandidatesOptions
): Promise<CleanupCandidate[]> {
  // Default: if no flags set, include both stale + orphaned
  const { includeStale, includeOrphaned, olderThanMs } = options;
  const defaultMode = !includeStale && !includeOrphaned && olderThanMs === undefined;
  const effectiveStale = defaultMode ? true : (includeStale ?? false);
  const effectiveOrphaned = defaultMode ? true : (includeOrphaned ?? false);

  const sessions = await sessionProvider.listSessions();
  const candidates: CleanupCandidate[] = [];

  for (const session of sessions) {
    // Safety: never clean up MERGED or CLOSED sessions
    if (session.status === SessionStatus.MERGED) continue;
    if (session.status === SessionStatus.CLOSED) continue;

    const liveness = deriveSessionLiveness(session);

    // Stale check
    if (effectiveStale && liveness === "stale") {
      candidates.push({ session, reason: "stale", liveness });
      continue;
    }

    // Orphaned check: no local dir AND status indicates it's not actively tracked
    if (effectiveOrphaned && !sessionDirExists(session.sessionId)) {
      candidates.push({ session, reason: "orphaned", liveness });
      continue;
    }

    // olderThan check
    if (olderThanMs !== undefined) {
      const activityTime = session.lastActivityAt || session.createdAt;
      if (activityTime) {
        const elapsed = Date.now() - new Date(activityTime).getTime();
        if (elapsed > olderThanMs) {
          candidates.push({ session, reason: "older-than", liveness });
        }
      }
    }
  }

  return candidates;
}

/**
 * A workspace directory under getSessionsDir() that has no matching DB record.
 * This is the mt#1941 failure mode: the DB record was deleted (by a concurrent
 * applyPostMergeStateSync or deleteSession call) but the workspace dir remained
 * on disk. session_cleanup --orphaned must detect these as well as the traditional
 * "DB record exists, dir missing" orphans.
 */
export interface FilesystemOrphanDir {
  /** UUID / dirname under getSessionsDir(). */
  sessionId: string;
  /** Absolute path to the directory. */
  dirPath: string;
}

/**
 * RFC 4122 UUID pattern (version 1–5, any variant).
 * Session workspace dirs are always named after their UUID session ID, so any
 * entry whose name does NOT match this pattern is not a session dir and must
 * be skipped — even if the DB has no record for it.
 */
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Scan getSessionsDir() for workspace directories that have no matching session
 * record in the DB.
 *
 * Background (mt#1941): the standard "orphaned" check in identifyCleanupCandidates
 * detects sessions WHERE the DB record exists but the local dir is missing.
 * This function detects the INVERSE: dirs on disk with NO DB record. This occurs
 * when applyPostMergeStateSync is called twice concurrently (webhook + session_pr_merge):
 * the first call deletes the DB record AND the dir; the second call finds no DB record
 * and (pre-fix) did not clean up the dir. The result is a dir on disk with nothing in
 * the DB to reference it — standard session_cleanup misses it entirely.
 *
 * Only top-level directory entries under getSessionsDir() are inspected. Entries
 * that are not directories are skipped. Entries whose names are not valid UUID
 * session IDs (matching SESSION_ID_RE) are skipped — this prevents accidental
 * deletion of non-session subdirectories that happen to exist under the sessions
 * root. Entries that correspond to an existing DB session record are skipped,
 * except what an interrupted delete left behind (`<uuid>.deleting`): that is
 * considered only for ordinary workspaces. Protected entries are reported separately.
 *
 * Returns an empty array if getSessionsDir() does not exist or cannot be read.
 */
export async function identifyFilesystemOrphanDirs(
  sessionProvider: SessionProviderInterface,
  paths: {
    entries?(dir: string): string[];
    onProtected?(id: string): void;
    isDirectory?(path: string): boolean;
    isManaged(path: string, id: string): boolean;
  } = {
    isManaged: isManagedPath,
  }
): Promise<FilesystemOrphanDir[]> {
  const sessionsDir = getSessionsDir();

  let entries: string[];
  try {
    entries = (paths.entries ?? readdirSync)(sessionsDir);
  } catch (err) {
    log.debug(
      `identifyFilesystemOrphanDirs: could not read sessions dir ${sessionsDir}: ${getLoggableErrorSummary(err)}`
    );
    return [];
  }

  // Build a set of all known session IDs from the DB for O(1) lookup.
  const allSessions = await sessionProvider.listSessions();
  const knownIds = new Set(allSessions.map((s) => s.sessionId));

  const orphans: FilesystemOrphanDir[] = [];
  for (const entry of entries) {
    // Skip entries that are not valid UUID session IDs to avoid accidentally
    // treating non-session subdirectories (e.g. ".gitkeep", tool-created dirs)
    // as deletable orphans.
    const isRemains = entry.endsWith(DELETING_SUFFIX);
    const sessionId = isRemains ? entry.slice(0, -DELETING_SUFFIX.length) : entry;
    if (!SESSION_ID_RE.test(sessionId)) continue;

    if (!isRemains && knownIds.has(sessionId)) continue;
    const dirPath = `${sessionsDir}/${entry}`;
    // Never follow links or offer a privately owned allocation as an orphan.
    if (paths.isManaged(dirPath, sessionId)) {
      paths.onProtected?.(sessionId);
      continue;
    }
    let isDir: boolean;
    try {
      isDir = paths.isDirectory?.(dirPath) ?? lstatSync(dirPath).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;

    orphans.push({ sessionId, dirPath });
  }

  return orphans;
}
