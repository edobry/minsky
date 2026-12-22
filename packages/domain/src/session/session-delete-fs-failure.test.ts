/**
 * Tests for filesystem failure handling in deleteSessionImpl.
 *
 * Verifies that when filesystem removal fails during session deletion,
 * the DB record is preserved to prevent orphan directories (mt#789).
 */

import { describe, it, expect, mock, beforeEach } from "bun:test";
import { deleteSessionImpl } from "./session-lifecycle-operations";
import type { SessionRecord } from "./types";
import { getSessionsDir } from "@minsky/shared/paths";
import { deletingPath } from "../utils/directory-jobs";

// mt#3105: this file tests fs-failure handling, not the live-actor gate —
// stub the gate as not-live so deletes proceed to the code under test.
const notLiveActor = async () => ({ verdict: "not-live" as const, reason: "test: nobody live" });

// mt#3021 SC2: deleteSessionImpl computes the workspace dir itself via
// `getSessionsDir()` + sessionId (NOT via sessionDB.getSessionWorkdir, which
// this file's mock sessionDB stubs separately) — the fs mocks below must be
// scoped to THIS path, not the mock's `/mock/sessions/<id>` convention.
function workspaceDirFor(sessionId: string): string {
  return `${getSessionsDir()}/${sessionId}`;
}

/** Minimal in-memory session provider sufficient for deleteSessionImpl. */
function makeSessionDB(sessions: SessionRecord[]) {
  const store = new Map(sessions.map((s) => [s.sessionId, s]));
  return {
    getSession: mock(async (id: string) => store.get(id) ?? null),
    getSessionByTaskId: mock(async () => null),
    listSessions: mock(async () => Array.from(store.values())),
    addSession: mock(async () => {}),
    updateSession: mock(async () => {}),
    deleteSession: mock(async (id: string) => {
      const existed = store.has(id);
      store.delete(id);
      return existed;
    }),
    getRepoPath: mock(async () => "/mock/repo"),
    getSessionWorkdir: mock(async (id: string) => `/mock/sessions/${id}`),
  };
}

describe("deleteSessionImpl — filesystem failure preserves DB record (mt#789)", () => {
  const SESSION_ID = "test-session-fs-fail";

  let sessionRecord: SessionRecord;

  beforeEach(() => {
    sessionRecord = {
      sessionId: SESSION_ID,
      repoUrl: "https://github.com/edobry/minsky.git",
      repoName: "minsky",
      taskId: "mt#789",
      createdAt: new Date().toISOString(),
    };
  });

  it("preserves DB record when the directory cannot be removed", async () => {
    const sessionDB = makeSessionDB([sessionRecord]);

    const result = await deleteSessionImpl(
      { sessionId: SESSION_ID },
      {
        sessionDB,
        resolveActor: notLiveActor,
        fs: {
          // mt#3021 SC2: path-scoped (not a blanket `() => true`) so the new
          // MERGE_HEAD-presence sub-check (a different path under the same
          // workspace dir) reads "absent," not "present" — this test is
          // about a failed removal, not the git-state guard.
          existsSync: (p) => p === workspaceDirFor(SESSION_ID),
          removeDirectory: async () => {
            throw new Error("EPERM: operation not permitted");
          },
        },
      }
    );

    // Session should NOT be deleted
    expect(result.deleted).toBe(false);
    expect(result.error).toContain("DB record preserved");

    // DB record should still exist
    const record = await sessionDB.getSession(SESSION_ID);
    expect(record).not.toBeNull();
    expect(record?.sessionId).toBe(SESSION_ID);

    // deleteSession should NOT have been called
    expect(sessionDB.deleteSession).not.toHaveBeenCalled();
  });

  it("still deletes DB record when directory does not exist", async () => {
    const sessionDB = makeSessionDB([sessionRecord]);

    const result = await deleteSessionImpl(
      { sessionId: SESSION_ID },
      {
        sessionDB,
        resolveActor: notLiveActor,
        fs: {
          existsSync: () => false,
          removeDirectory: async () => {
            throw new Error("should not be called");
          },
        },
      }
    );

    // Session should be deleted (directory didn't exist, so no fs error)
    expect(result.deleted).toBe(true);

    // DB record should be gone
    const record = await sessionDB.getSession(SESSION_ID);
    expect(record).toBeNull();
  });

  it("deletes both directory and DB record on success", async () => {
    const sessionDB = makeSessionDB([sessionRecord]);
    const removeDirectory = mock(async () => {});

    const result = await deleteSessionImpl(
      { sessionId: SESSION_ID },
      {
        sessionDB,
        resolveActor: notLiveActor,
        fs: {
          existsSync: (p) => p === workspaceDirFor(SESSION_ID),
          removeDirectory,
        },
      }
    );

    expect(result.deleted).toBe(true);
    expect(removeDirectory).toHaveBeenCalled();

    // DB record should be gone
    const record = await sessionDB.getSession(SESSION_ID);
    expect(record).toBeNull();
  });

  it("removes the directory asynchronously, and the DB record only after it is gone (mt#5905)", async () => {
    // A workspace holds tens of thousands of files. Deleting them synchronously froze the
    // server for every other caller (37 seconds, measured).
    const sessionDB = makeSessionDB([sessionRecord]);
    const removal = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();

    const deletion = deleteSessionImpl(
      { sessionId: SESSION_ID },
      {
        sessionDB,
        resolveActor: notLiveActor,
        fs: {
          existsSync: (p) => p === workspaceDirFor(SESSION_ID),
          removeDirectory: () => {
            started.resolve();
            return removal.promise;
          },
        },
      }
    );
    await started.promise;
    expect(await sessionDB.getSession(SESSION_ID)).not.toBeNull();

    removal.resolve();
    expect((await deletion).deleted).toBe(true);
    expect(await sessionDB.getSession(SESSION_ID)).toBeNull();
  });

  it("finishes a delete that was interrupted after the directory was moved (mt#5905)", async () => {
    const sessionDB = makeSessionDB([sessionRecord]);
    const removeDirectory = mock(async (_directory: string) => {});

    const result = await deleteSessionImpl(
      { sessionId: SESSION_ID },
      {
        sessionDB,
        resolveActor: notLiveActor,
        fs: {
          existsSync: (p) => p === deletingPath(workspaceDirFor(SESSION_ID)),
          removeDirectory,
        },
      }
    );

    expect(result.deleted).toBe(true);
    expect(removeDirectory.mock.calls).toEqual([[workspaceDirFor(SESSION_ID)]]);
  });
});
