/**
 * deleteSessionImpl leaves the remote branch alone (mt#6040): it can be the only
 * copy of somebody's work. The real-git case is in
 * `../git/exec-in-repository-real-git.test.ts`.
 */

import { describe, it, expect, mock, beforeEach } from "bun:test";
import { deleteSessionImpl } from "./session-lifecycle-operations";
import { FakeGitService } from "../git/fake-git-service";
import type { SessionRecord } from "./types";

// mt#3105: this file does not test the live-actor gate —
// stub the gate as not-live so deletes proceed to the code under test.
const notLiveActor = async () => ({ verdict: "not-live" as const, reason: "test: nobody live" });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

describe("deleteSessionImpl — the remote branch stays", () => {
  const SESSION_ID = "test-session-abc";

  let sessionRecord: SessionRecord;

  beforeEach(() => {
    sessionRecord = {
      sessionId: SESSION_ID,
      repoUrl: "https://github.com/edobry/minsky.git",
      repoName: "minsky",
      taskId: "mt#756",
      createdAt: new Date().toISOString(),
    };
  });

  it("deletes the session record and pushes nothing", async () => {
    const sessionDB = makeSessionDB([sessionRecord]);
    const gitService = new FakeGitService();

    const result = await deleteSessionImpl(
      { sessionId: SESSION_ID },
      { sessionDB, gitService, resolveActor: notLiveActor }
    );

    expect(result.deleted).toBe(true);
    expect(await sessionDB.getSession(SESSION_ID)).toBeNull();
    expect(gitService.recordedCommands.filter((c) => c.command.includes("push"))).toEqual([]);
  });

  it("deletes the session record when no gitService is provided", async () => {
    const sessionDB = makeSessionDB([sessionRecord]);

    const result = await deleteSessionImpl(
      { sessionId: SESSION_ID },
      { sessionDB, resolveActor: notLiveActor }
    );

    expect(result.deleted).toBe(true);
    expect(await sessionDB.getSession(SESSION_ID)).toBeNull();
  });

  it("returns deleted: false when session does not exist in the database", async () => {
    const sessionDB = makeSessionDB([]); // empty — session not present
    const gitService = new FakeGitService();

    const result = await deleteSessionImpl(
      { sessionId: "nonexistent-session" },
      { sessionDB, gitService }
    );

    expect(result.deleted).toBe(false);
    expect(result.error).toBeDefined();
  });

  it("returns error when no identifier is provided", async () => {
    const sessionDB = makeSessionDB([]);

    const result = await deleteSessionImpl({}, { sessionDB });

    expect(result.deleted).toBe(false);
    expect(result.error).toContain("Session delete requires");
  });
});
