/**
 * `minsky session ps` (alias `session attached`) report builder (mt#2284).
 *
 * Joins the STORED attachment set (self-registered via the MCP write path) with
 * a LOCAL `lsof -d cwd` cross-check, and reports the two classes of discrepancy
 * called out in the spec's acceptance tests:
 *
 * - **stored-but-not-live**: a self-registered attachment whose pid is not (or
 *   is no longer) a live process with that cwd — e.g. a hard-killed harness.
 * - **live-but-not-stored**: a live process with cwd inside a session workspace
 *   that never self-registered — e.g. a shell hand-`cd`'d into the workspace.
 *
 * A cwd under the sessions root is not enough to call a workspace live (mt#6882):
 * a missing session record or a path that is not a directory is an orphan.
 * Those PIDs are listed in `orphanLiveProcesses`, not in `liveProcesses`.
 */

import { statSync } from "node:fs";
import { join } from "node:path";
import type { PresenceClaimRepository } from "../presence/index";
import { listAllSessionAttachments, type SessionAttachment } from "./attachment";
import {
  detectLiveSessionProcesses,
  type LiveSessionProcess,
  type LsofRunner,
} from "./attachment-lsof";

export interface SessionPsEntry {
  sessionId: string;
  /** Stored (self-registered) attachments for this session. */
  attachments: SessionAttachment[];
  /** Live processes detected via the lsof cross-check for this session. */
  liveProcesses: LiveSessionProcess[];
  /** Stored attachments whose pid was not found among the live cross-check. */
  storedNotLive: SessionAttachment[];
  /** Live processes found via lsof with no matching stored attachment. */
  liveNotStored: LiveSessionProcess[];
  /** True when the session record is missing or the workspace path is not a directory. */
  orphaned: boolean;
  /** Live cwd matches that belong to an orphaned workspace, not a live one. */
  orphanLiveProcesses: LiveSessionProcess[];
}

export interface SessionPsDeps {
  directoryExists?: (sessionId: string, sessionsDir: string) => boolean;
  sessionRecordExists?: (sessionId: string) => Promise<boolean>;
}

export type WorkspacePathStat = {
  isDirectory: () => boolean;
};

/**
 * True only when `sessionsDir/sessionId` exists and is a directory.
 * A regular file at that path is not a workspace.
 */
export function workspaceDirectoryExists(
  sessionId: string,
  sessionsDir: string,
  statPath: (path: string) => WorkspacePathStat = (path) => statSync(path)
): boolean {
  try {
    return statPath(join(sessionsDir, sessionId)).isDirectory();
  } catch {
    // intentional-swallow: a missing or unreadable workspace path is not a live directory
    return false;
  }
}

const defaultDirectoryExists = (sessionId: string, sessionsDir: string): boolean =>
  workspaceDirectoryExists(sessionId, sessionsDir);

/**
 * Build the full `session ps` report: every session with either a stored
 * attachment or a live cwd-matched process, joined and discrepancy-annotated.
 */
export async function buildSessionPsReport(
  repo: PresenceClaimRepository,
  sessionsDir: string,
  lsofRunner?: LsofRunner,
  deps: SessionPsDeps = {}
): Promise<SessionPsEntry[]> {
  const [attachments, liveProcesses] = await Promise.all([
    listAllSessionAttachments(repo),
    detectLiveSessionProcesses(sessionsDir, lsofRunner),
  ]);

  const bySessionAttachments = new Map<string, SessionAttachment[]>();
  for (const a of attachments) {
    const list = bySessionAttachments.get(a.sessionId) ?? [];
    list.push(a);
    bySessionAttachments.set(a.sessionId, list);
  }

  const bySessionLive = new Map<string, LiveSessionProcess[]>();
  for (const p of liveProcesses) {
    const list = bySessionLive.get(p.sessionId) ?? [];
    list.push(p);
    bySessionLive.set(p.sessionId, list);
  }

  const allSessionIds = new Set<string>([...bySessionAttachments.keys(), ...bySessionLive.keys()]);
  const directoryExists = deps.directoryExists ?? defaultDirectoryExists;
  const sessionRecordExists = deps.sessionRecordExists ?? (async () => true);

  const entries: SessionPsEntry[] = [];

  for (const sessionId of allSessionIds) {
    const sessionAttachments = bySessionAttachments.get(sessionId) ?? [];
    const sessionLive = bySessionLive.get(sessionId) ?? [];
    const livePids = new Set(sessionLive.map((p) => p.pid));
    const storedPids = new Set(
      sessionAttachments.filter((a) => typeof a.pid === "number").map((a) => a.pid as number)
    );

    // Only flag stored-not-live for attachments that DID record a pid — an
    // attachment with no pid has nothing to cross-check against lsof.
    const storedNotLive = sessionAttachments.filter(
      (a) => typeof a.pid === "number" && !livePids.has(a.pid)
    );
    const liveNotStored = sessionLive.filter((p) => !storedPids.has(p.pid));
    const recordExists = await sessionRecordExists(sessionId);
    const dirExists = directoryExists(sessionId, sessionsDir);
    const orphaned = !recordExists || !dirExists;

    entries.push({
      sessionId,
      attachments: sessionAttachments,
      liveProcesses: orphaned ? [] : sessionLive,
      storedNotLive,
      liveNotStored: orphaned ? [] : liveNotStored,
      orphaned,
      orphanLiveProcesses: orphaned ? sessionLive : [],
    });
  }

  return entries;
}
