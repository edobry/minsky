/**
 * Tests for two parts of updateSessionImpl that nothing else checked: the
 * self-repair of a session workspace the database does not know, and that a
 * dry run writes nothing.
 *
 * The self-repair is reached only when the current-session lookup names a
 * session that the database does not return, so these tests inject that lookup.
 */

import { describe, expect, it } from "bun:test";
import { updateSessionImpl, type UpdateSessionDependencies } from "./session-update-operations";
import { FakeGitService } from "../git/fake-git-service";
import { FakeSessionProvider } from "./fake-session-provider";
import { ResourceNotFoundError } from "../errors/index";
import type { SessionRecord } from "./types";

const ORPHAN_ID = "task#123";
const ORPHAN_DIR = `/mock/state/sessions/${ORPHAN_ID}`;
const WORKDIR = "/mock/session/workdir";
const REPO_URL = "https://github.com/edobry/minsky.git";

function makeParams(overrides: Record<string, unknown> = {}) {
  return {
    // A path that is not a git repository, so the resolver's own git lookup
    // finds nothing and asks the injected getCurrentSession.
    repo: "/nonexistent/orphan-repair-test",
    remote: "origin",
    noStash: false,
    noPush: false,
    force: false,
    skipConflictCheck: false,
    autoResolveDeleteConflicts: false,
    dryRun: false,
    skipIfAlreadyMerged: false,
    ...overrides,
  };
}

function makeOrphan() {
  const gitService = new FakeGitService({ sessionWorkdir: WORKDIR });
  const sessionDB = new FakeSessionProvider({ sessionWorkdir: WORKDIR });
  const deps: UpdateSessionDependencies = {
    gitService,
    sessionDB,
    getCurrentSession: async () => ORPHAN_ID,
    getWorkingDirectory: () => ORPHAN_DIR,
  };
  return { gitService, sessionDB, deps };
}

describe("updateSessionImpl: a workspace the database does not know", () => {
  it("registers it from its git remote, with the task id from its name", async () => {
    const { gitService, sessionDB, deps } = makeOrphan();
    gitService.setCommandResponse("remote get-url origin", `${REPO_URL}\n`);

    const result = await updateSessionImpl(makeParams(), deps);

    const registered = await sessionDB.getSession(ORPHAN_ID);
    expect(registered).toMatchObject({
      sessionId: ORPHAN_ID,
      repoName: "minsky",
      repoUrl: REPO_URL,
      taskId: ORPHAN_ID,
    });
    expect(result.session).toMatchObject({ sessionId: ORPHAN_ID });
    expect(gitService.recordedCommands).toContainEqual({
      workdir: ORPHAN_DIR,
      command: "git remote get-url origin",
    });
  });

  it("answers 'Session not found' when the repair fails", async () => {
    const { gitService, sessionDB, deps } = makeOrphan();
    gitService.setCommandError("remote get-url origin", "fatal: No such remote 'origin'");

    const failure = await updateSessionImpl(makeParams(), deps).then(
      () => undefined,
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(ResourceNotFoundError);
    expect((failure as ResourceNotFoundError).message).toBe(`Session '${ORPHAN_ID}' not found`);
    expect(await sessionDB.listSessions()).toEqual([]);
  });
});

describe("updateSessionImpl: dry run", () => {
  const record: SessionRecord = {
    sessionId: "dry-run-session",
    repoName: "minsky",
    repoUrl: REPO_URL,
    createdAt: "2026-01-01T00:00:00.000Z",
    taskId: "mt#123",
  };

  function makeDryRun(hasConflicts: boolean) {
    const writes: string[] = [];
    const sessionDB = new FakeSessionProvider({
      initialSessions: [record],
      sessionWorkdir: WORKDIR,
    });
    sessionDB.addSession = async () => void writes.push("addSession");
    sessionDB.updateSession = async () => void writes.push("updateSession");
    sessionDB.deleteSession = async () => writes.push("deleteSession") > 0;

    const gitService = new FakeGitService({ sessionWorkdir: WORKDIR });
    gitService.smartSessionUpdate = async (workdir) => {
      writes.push("smartSessionUpdate");
      return { workdir, updated: true, skipped: false };
    };
    gitService.mergeBranch = async (workdir) => {
      writes.push("mergeBranch");
      return { workdir, merged: true, conflicts: false };
    };

    const checked: string[] = [];
    const deps: UpdateSessionDependencies = {
      gitService,
      sessionDB,
      getCurrentSession: async () => undefined,
      fetchUpdateBase: async (_workdir, branch) => `origin/${branch}`,
      predictConflicts: async (workdir) => {
        checked.push(workdir);
        return {
          hasConflicts,
          conflictType: undefined,
          severity: undefined,
          affectedFiles: [],
          resolutionStrategies: [],
          userGuidance: "",
          recoveryCommands: [],
        } as never;
      },
    };
    const params = makeParams({ sessionId: record.sessionId, dryRun: true });
    return { gitService, writes, checked, deps, params };
  }

  it("checks for conflicts and then neither merges, pushes nor writes the record", async () => {
    const { gitService, writes, checked, deps, params } = makeDryRun(false);

    await updateSessionImpl(params, deps);

    expect(checked).toEqual([WORKDIR]);
    expect(writes).toEqual([]);
    expect(gitService.pushedCalls).toEqual([]);
  });

  it("puts a dirty tree's changes back and writes nothing", async () => {
    const { gitService, writes, deps, params } = makeDryRun(false);
    gitService.hasUncommittedChanges = async () => true;

    const result = await updateSessionImpl(params, deps);

    expect(result.stashRestore).toMatchObject({ stashed: true, restored: true });
    expect(gitService.popStashCalls.length).toBe(1);
    expect(writes).toEqual([]);
    expect(gitService.pushedCalls).toEqual([]);
  });

  it("writes nothing when it predicts conflicts, and reports them", async () => {
    const { gitService, writes, deps, params } = makeDryRun(true);

    await expect(updateSessionImpl(params, deps)).rejects.toThrow("Dry run detected conflicts");

    expect(writes).toEqual([]);
    expect(gitService.pushedCalls).toEqual([]);
  });
});
