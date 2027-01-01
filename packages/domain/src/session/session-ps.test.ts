/**
 * Tests for the `session ps` report builder (mt#2284): joins stored
 * self-registered attachments with the local lsof cross-check and reports
 * stored-but-not-live / live-but-not-stored discrepancies distinctly.
 */

import { describe, test, expect, mock } from "bun:test";
import type { PresenceClaim, PresenceClaimRepository } from "../presence/index";
import { buildSessionPsReport, workspaceDirectoryExists } from "./session-ps";

const SESSIONS_DIR = "/Users/edobry/.local/state/minsky/sessions";

function makeClaim(overrides: Partial<PresenceClaim>): PresenceClaim {
  return {
    id: "claim",
    subjectKind: "session",
    subjectId: "session-a",
    actorId: "actor-1",
    claimedAt: "2026-07-15T00:00:00.000Z",
    lastRefreshedAt: "2026-07-15T00:05:00.000Z",
    ...overrides,
  };
}

const liveWorkspace = {
  directoryExists: () => true,
  sessionRecordExists: async () => true,
};

function makeRepo(claims: PresenceClaim[]): PresenceClaimRepository {
  return {
    upsertClaim: mock(async () => claims[0] ?? makeClaim({})),
    listClaims: mock(async () => []),
    reapStale: mock(async () => 0),
    listAllForKind: mock(async () => claims),
    deleteBySubject: mock(async () => 0),
    deleteByIds: mock(async () => 0),
  };
}

describe("buildSessionPsReport", () => {
  test("a matching stored attachment + live process reports no discrepancy", async () => {
    const claim = makeClaim({ id: "c1", subjectId: "session-a", pid: 100 });
    const repo = makeRepo([claim]);
    const lsofRunner = async () => `p100\nfcwd\nn${SESSIONS_DIR}/session-a`;

    const report = await buildSessionPsReport(repo, SESSIONS_DIR, lsofRunner, liveWorkspace);

    expect(report).toHaveLength(1);
    expect(report[0]?.sessionId).toBe("session-a");
    expect(report[0]?.attachments).toHaveLength(1);
    expect(report[0]?.liveProcesses).toHaveLength(1);
    expect(report[0]?.storedNotLive).toEqual([]);
    expect(report[0]?.liveNotStored).toEqual([]);
  });

  test("stored-but-not-live: a self-registered attachment whose pid is not among live processes", async () => {
    const claim = makeClaim({ id: "c1", subjectId: "session-a", pid: 999999999 });
    const repo = makeRepo([claim]);
    const lsofRunner = async () => ""; // nothing live

    const report = await buildSessionPsReport(repo, SESSIONS_DIR, lsofRunner, liveWorkspace);

    expect(report).toHaveLength(1);
    expect(report[0]?.storedNotLive).toHaveLength(1);
    expect(report[0]?.storedNotLive[0]?.id).toBe("c1");
    expect(report[0]?.liveNotStored).toEqual([]);
  });

  test("live-but-not-stored: a shell hand-cd'd into a session workspace with no self-registration", async () => {
    const repo = makeRepo([]); // no stored attachments at all
    const lsofRunner = async () => `p200\nfcwd\nn${SESSIONS_DIR}/session-b`;

    const report = await buildSessionPsReport(repo, SESSIONS_DIR, lsofRunner, liveWorkspace);

    expect(report).toHaveLength(1);
    expect(report[0]?.sessionId).toBe("session-b");
    expect(report[0]?.attachments).toEqual([]);
    expect(report[0]?.liveNotStored).toHaveLength(1);
    expect(report[0]?.liveNotStored[0]?.pid).toBe(200);
    expect(report[0]?.storedNotLive).toEqual([]);
  });

  test("an attachment with no recorded pid is never flagged stored-not-live (nothing to cross-check)", async () => {
    const claim = makeClaim({ id: "c1", subjectId: "session-a", pid: undefined });
    const repo = makeRepo([claim]);
    const lsofRunner = async () => "";

    const report = await buildSessionPsReport(repo, SESSIONS_DIR, lsofRunner, liveWorkspace);

    expect(report[0]?.storedNotLive).toEqual([]);
  });

  test("returns an empty report when there is nothing stored and nothing live", async () => {
    const repo = makeRepo([]);
    const lsofRunner = async () => "";

    const report = await buildSessionPsReport(repo, SESSIONS_DIR, lsofRunner, liveWorkspace);

    expect(report).toEqual([]);
  });

  test("a live cwd under a missing session record is labeled orphan, not an ordinary live workspace", async () => {
    const repo = makeRepo([]);
    const lsofRunner = async () => `p24238\nfcwd\nn${SESSIONS_DIR}/gone-session/infra`;

    // Directory stays present so this case fails if record checking is removed.
    const report = await buildSessionPsReport(repo, SESSIONS_DIR, lsofRunner, {
      directoryExists: () => true,
      sessionRecordExists: async () => false,
    });

    expect(report).toHaveLength(1);
    expect(report[0]?.sessionId).toBe("gone-session");
    expect(report[0]?.orphaned).toBe(true);
    expect(report[0]?.liveProcesses).toEqual([]);
    expect(report[0]?.orphanLiveProcesses).toHaveLength(1);
    expect(report[0]?.orphanLiveProcesses[0]?.pid).toBe(24238);
  });

  test("a live cwd under a deleted workspace directory is distinguishable from a live workspace", async () => {
    const repo = makeRepo([]);
    const lsofRunner = async () => `p7\nfcwd\nn${SESSIONS_DIR}/deleted-dir`;

    const report = await buildSessionPsReport(repo, SESSIONS_DIR, lsofRunner, {
      directoryExists: () => false,
      sessionRecordExists: async () => true,
    });

    expect(report[0]?.orphaned).toBe(true);
    expect(report[0]?.liveProcesses).toEqual([]);
    expect(report[0]?.orphanLiveProcesses[0]?.pid).toBe(7);
  });

  test("a live process in an existing workspace with a session record stays live", async () => {
    const repo = makeRepo([]);
    const lsofRunner = async () => `p55\nfcwd\nn${SESSIONS_DIR}/live-session`;

    const report = await buildSessionPsReport(repo, SESSIONS_DIR, lsofRunner, {
      directoryExists: () => true,
      sessionRecordExists: async () => true,
    });

    expect(report[0]?.orphaned).toBe(false);
    expect(report[0]?.liveProcesses).toHaveLength(1);
    expect(report[0]?.liveProcesses[0]?.pid).toBe(55);
    expect(report[0]?.orphanLiveProcesses).toEqual([]);
  });

  test("workspaceDirectoryExists is false when the path is a regular file", () => {
    const exists = workspaceDirectoryExists("replaced-dir", SESSIONS_DIR, () => ({
      isDirectory: () => false,
    }));

    expect(exists).toBe(false);
  });

  test("workspaceDirectoryExists is true when the path is a directory", () => {
    const exists = workspaceDirectoryExists("live-session", SESSIONS_DIR, () => ({
      isDirectory: () => true,
    }));

    expect(exists).toBe(true);
  });

  test("workspaceDirectoryExists is false when the path is missing", () => {
    const exists = workspaceDirectoryExists("missing-dir", SESSIONS_DIR, () => {
      throw new Error("ENOENT");
    });

    expect(exists).toBe(false);
  });

  test("a regular file at the workspace path is labeled orphan even when the record remains", async () => {
    const repo = makeRepo([]);
    const lsofRunner = async () => `p9\nfcwd\nn${SESSIONS_DIR}/replaced-dir`;

    const report = await buildSessionPsReport(repo, SESSIONS_DIR, lsofRunner, {
      directoryExists: (sessionId, sessionsDir) =>
        workspaceDirectoryExists(sessionId, sessionsDir, () => ({ isDirectory: () => false })),
      sessionRecordExists: async () => true,
    });

    expect(report[0]?.orphaned).toBe(true);
    expect(report[0]?.liveProcesses).toEqual([]);
    expect(report[0]?.orphanLiveProcesses[0]?.pid).toBe(9);
  });
});
