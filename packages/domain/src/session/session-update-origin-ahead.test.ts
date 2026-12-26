/**
 * Regression tests for mt#1304: session_update must refuse to push when
 * origin/<branch> has advanced beyond the local session branch.
 *
 * Background: on 2026-04-26 a session_update call orphaned 6 commits from
 * PR #799 because the push ran against a local branch that was behind the
 * remote — silently rewriting origin without merging those commits.
 *
 * Check both the full configured upstream and the push destination. Only a
 * successful listing without the requested ref means the ref is absent.
 */

import { describe, it, expect } from "bun:test";
import { updateSessionImpl } from "./session-update-operations";
import { ConflictSeverity, ConflictType } from "../git/conflict-detection-types";
import { FakeGitService } from "../git/fake-git-service";
import { FakeSessionProvider } from "./fake-session-provider";
import { MinskyError } from "../errors/index";
import type { SessionRecord } from "./types";

// ---------------------------------------------------------------------------
// Shared constants
// ---------------------------------------------------------------------------

const TOPIC = "task/mt-1304";
const ORIGIN_BASE = "origin/main";
const LS_REMOTE_CMD = "ls-remote";
const VERIFY_REF_CMD = "rev-parse --verify";
const HEAD_CMD = "rev-parse HEAD";
const UNREADABLE = "could not be read";
const UNKNOWN_REVISION = "unknown revision";
const REV_LIST_CMD = "rev-list --left-right --count";
const LIST_REF_CMD = "for-each-ref --format='%(refname)'";
const UPSTREAM_CMD = "for-each-ref --format='%(upstream)'";
const RECOVERY_HINT = "Fetch and integrate the remote commits";

/** Deterministic fake SHAs returned by rev-parse for local and remote HEAD. */
const LOCAL_SHA = "aabbccdd00000000000000000000000000000000";
const REMOTE_SHA = "eeff001100000000000000000000000000000000";

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const SESSION_ID = "test-session-mt-1304";
const WORKDIR = "/mock/session/workdir";

function makeSessionRecord(): SessionRecord {
  return {
    sessionId: SESSION_ID,
    repoName: "minsky",
    repoUrl: "https://github.com/edobry/minsky.git",
    createdAt: new Date().toISOString(),
    taskId: "mt#1304",
    branch: TOPIC,
  };
}

function makeBaseParams(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: SESSION_ID,
    remote: "origin",
    noStash: true,
    noPush: false,
    force: false,
    skipConflictCheck: false,
    autoResolveDeleteConflicts: false,
    dryRun: false,
    skipIfAlreadyMerged: false,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Helper: build a FakeGitService wired for a given remote-ahead count
// ---------------------------------------------------------------------------

/**
 * Configure a FakeGitService to report that origin/<branch> is N commits
 * ahead of the local branch (simulating a parallel agent having pushed).
 *
 * The new implementation first calls the ref lookup to check existence, then
 * rev-list to compare commits. Both must be configured.
 */
function makeGitService(remoteAheadCount: number, currentBranch = TOPIC): FakeGitService {
  const svc = new FakeGitService({
    defaultBranch: currentBranch,
    sessionWorkdir: WORKDIR,
  });

  // FakeGitService lists the exact destination ref by default.

  // Override rev-list to return localAhead=0, remoteAhead=remoteAheadCount
  svc.setCommandResponse(REV_LIST_CMD, `0\t${remoteAheadCount}`);

  // Return deterministic SHAs for rev-parse
  svc.setCommandResponse(HEAD_CMD, LOCAL_SHA);
  svc.setCommandResponse("rev-parse 'refs/remotes/origin/", REMOTE_SHA);

  return svc;
}

/**
 * Configure a FakeGitService to report that local is N commits ahead of origin
 * (remote is not ahead — the common case where a push is safe).
 */
function makeGitServiceLocalAhead(localAheadCount: number, currentBranch = TOPIC): FakeGitService {
  const svc = new FakeGitService({
    defaultBranch: currentBranch,
    sessionWorkdir: WORKDIR,
  });

  // Override rev-list to return localAhead=N, remoteAhead=0
  svc.setCommandResponse(REV_LIST_CMD, `${localAheadCount}\t0`);

  svc.setCommandResponse(HEAD_CMD, LOCAL_SHA);
  svc.setCommandResponse("rev-parse 'refs/remotes/origin/", REMOTE_SHA);

  return svc;
}

/**
 * Configure a FakeGitService that simulates the remote ref not existing yet
 * (new branch, no previous push). the listing is empty, so rev-list is never called.
 */
function makeGitServiceNoRemoteRef(currentBranch = TOPIC): FakeGitService {
  const svc = new FakeGitService({
    defaultBranch: currentBranch,
    sessionWorkdir: WORKDIR,
  });

  // An empty listing is the normal missing-ref response. A failed listing is unsafe.
  svc.setCommandResponse(LIST_REF_CMD, "");

  // rev-list should NOT be called for a missing ref, but configure it to
  // throw an unexpected error so we can detect if the code ever invokes it.
  svc.setCommandError(REV_LIST_CMD, new Error("fatal: bad revision 'origin/task/mt-1304'"));

  return svc;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("updateSessionImpl — pre-push origin-ahead safety check (mt#1304)", () => {
  it("throws MinskyError when origin has advanced beyond local", async () => {
    const sessionRecord = makeSessionRecord();
    const sessionDB = new FakeSessionProvider({
      initialSessions: [sessionRecord],
      sessionWorkdir: WORKDIR,
    });
    const gitService = makeGitService(6);

    let caughtError: unknown;
    try {
      await updateSessionImpl(makeBaseParams(), {
        gitService,
        sessionDB,
        getCurrentSession: async () => undefined,
      });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(MinskyError);
    const msg = caughtError instanceof Error ? caughtError.message : String(caughtError);

    // Message must name the remote ref, commit count, and recovery hint
    expect(msg).toContain("origin/task/mt-1304");
    expect(msg).toContain("6 commit");
    expect(msg).toContain(RECOVERY_HINT);
  });

  it("does not call push() when origin has advanced", async () => {
    const sessionRecord = makeSessionRecord();
    const sessionDB = new FakeSessionProvider({
      initialSessions: [sessionRecord],
      sessionWorkdir: WORKDIR,
    });
    const gitService = makeGitService(6);

    try {
      await updateSessionImpl(makeBaseParams(), {
        gitService,
        sessionDB,
        getCurrentSession: async () => undefined,
      });
    } catch {
      // expected to throw
    }

    // Verify push() was never called — FakeGitService.pushedCalls records every push() invocation
    expect(gitService.pushedCalls).toHaveLength(0);
  });

  it("proceeds normally when origin is not ahead (0 remote commits)", async () => {
    const sessionRecord = makeSessionRecord();
    const sessionDB = new FakeSessionProvider({
      initialSessions: [sessionRecord],
      sessionWorkdir: WORKDIR,
    });
    // remoteAheadCount = 0 means parity — no orphan risk
    const gitService = makeGitService(0);

    // Must complete without throwing
    await expect(
      updateSessionImpl(makeBaseParams(), {
        gitService,
        sessionDB,
        getCurrentSession: async () => undefined,
      })
    ).resolves.toBeDefined();

    // Push must have been invoked exactly once
    expect(gitService.pushedCalls).toHaveLength(1);
  });

  it("skips the safety check when force=true", async () => {
    const sessionRecord = makeSessionRecord();
    const sessionDB = new FakeSessionProvider({
      initialSessions: [sessionRecord],
      sessionWorkdir: WORKDIR,
    });
    // Remote is 3 ahead, but force=true should bypass the guard
    const gitService = makeGitService(3);

    let caughtError: unknown;
    try {
      await updateSessionImpl(makeBaseParams({ force: true }), {
        gitService,
        sessionDB,
        getCurrentSession: async () => undefined,
      });
    } catch (err) {
      caughtError = err;
    }

    // force=true bypasses the safety check, so the guard must NOT have fired
    if (caughtError !== undefined) {
      const msg = caughtError instanceof Error ? caughtError.message : String(caughtError);
      expect(msg).not.toContain(RECOVERY_HINT);
    }

    // Confirm that the ref lookup was NOT executed when force=true
    const listRefCmds = gitService.recordedCommands.filter((c) => c.command.includes(LIST_REF_CMD));
    expect(listRefCmds).toHaveLength(0);

    // Also confirm that rev-list --left-right --count was NOT executed when force=true
    const revListCmds = gitService.recordedCommands.filter((c) => c.command.includes(REV_LIST_CMD));
    expect(revListCmds).toHaveLength(0);
  });

  it("skips the safety check when noPush=true (no push will happen)", async () => {
    const sessionRecord = makeSessionRecord();
    const sessionDB = new FakeSessionProvider({
      initialSessions: [sessionRecord],
      sessionWorkdir: WORKDIR,
    });
    // Remote is 4 ahead, but noPush=true means we won't push so the guard is irrelevant
    const gitService = makeGitService(4);

    // Must complete without throwing our safety-guard error
    await expect(
      updateSessionImpl(makeBaseParams({ noPush: true }), {
        gitService,
        sessionDB,
        getCurrentSession: async () => undefined,
      })
    ).resolves.toBeDefined();

    // No push should have happened
    expect(gitService.pushedCalls).toHaveLength(0);
  });

  it("does not throw when local is ahead of origin (safe to push)", async () => {
    const sessionRecord = makeSessionRecord();
    const sessionDB = new FakeSessionProvider({
      initialSessions: [sessionRecord],
      sessionWorkdir: WORKDIR,
    });
    // localAhead=3, remoteAhead=0 — the normal push scenario
    const gitService = makeGitServiceLocalAhead(3);

    // Must complete without throwing
    await expect(
      updateSessionImpl(makeBaseParams(), {
        gitService,
        sessionDB,
        getCurrentSession: async () => undefined,
      })
    ).resolves.toBeDefined();

    // Push must have been invoked exactly once
    expect(gitService.pushedCalls).toHaveLength(1);
  });

  it("proceeds when remote ref does not exist, and creates no remote branch", async () => {
    const sessionRecord = makeSessionRecord();
    const sessionDB = new FakeSessionProvider({
      initialSessions: [sessionRecord],
      sessionWorkdir: WORKDIR,
    });

    // the listing is empty (ref does not exist); rev-list errors with "bad revision" to
    // confirm that the code never reaches it when the ref lookup reports non-existence.
    const gitService = makeGitServiceNoRemoteRef();
    gitService.setCommandResponse(LS_REMOTE_CMD, "");

    // Must complete without throwing any safety-check error
    const result = await updateSessionImpl(makeBaseParams(), {
      gitService,
      sessionDB,
      getCurrentSession: async () => undefined,
    });

    // mt#6396 changes this expectation (old: one push, which created the remote branch; new: none).
    // An update cannot tell a branch that was never pushed from one deleted after its pull request
    // merged, so it creates neither and says so.
    expect(gitService.pushedCalls).toHaveLength(0);
    expect(result.remoteState?.message).toContain("does not exist");

    // rev-list must NOT have been called since the ref lookup indicated the ref was absent
    const revListCmds = gitService.recordedCommands.filter((c) => c.command.includes(REV_LIST_CMD));
    expect(revListCmds).toHaveLength(0);
  });

  it("re-throws non-benign rev-list errors (unexpected failure)", async () => {
    const sessionRecord = makeSessionRecord();
    const sessionDB = new FakeSessionProvider({
      initialSessions: [sessionRecord],
      sessionWorkdir: WORKDIR,
    });

    // the ref lookup succeeds (ref exists), then rev-list fails with an unrelated error
    const gitService = new FakeGitService({
      defaultBranch: TOPIC,
      sessionWorkdir: WORKDIR,
    });
    gitService.setCommandError(
      REV_LIST_CMD,
      new Error("fatal: internal git error: object database is corrupt")
    );

    let caughtError: unknown;
    try {
      await updateSessionImpl(makeBaseParams(), {
        gitService,
        sessionDB,
        getCurrentSession: async () => undefined,
      });
    } catch (err) {
      caughtError = err;
    }

    // Must throw — unrelated rev-list errors should NOT be silently swallowed
    expect(caughtError).toBeInstanceOf(MinskyError);
    const msg = caughtError instanceof Error ? caughtError.message : String(caughtError);
    // The error should bubble up (wrapped or unwrapped) — not be mistaken for benign
    expect(msg).not.toContain(RECOVERY_HINT);
    // The error must be present in the thrown message
    expect(msg).toMatch(/object database is corrupt|Failed to update session/);
  });

  it("error message includes local SHA, remote SHA, and commit count", async () => {
    const sessionRecord = makeSessionRecord();
    const sessionDB = new FakeSessionProvider({
      initialSessions: [sessionRecord],
      sessionWorkdir: WORKDIR,
    });
    const gitService = makeGitService(2);

    let caughtError: unknown;
    try {
      await updateSessionImpl(makeBaseParams(), {
        gitService,
        sessionDB,
        getCurrentSession: async () => undefined,
      });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(MinskyError);
    const msg = caughtError instanceof Error ? caughtError.message : String(caughtError);

    // Must contain both SHAs returned by the fake rev-parse calls
    expect(msg).toContain(LOCAL_SHA.slice(0, 8));
    expect(msg).toContain(REMOTE_SHA.slice(0, 8));
    expect(msg).toContain("2 commit");
  });

  it("uses actual upstream ref when branch tracking is configured", async () => {
    const sessionRecord = makeSessionRecord();
    const sessionDB = new FakeSessionProvider({
      initialSessions: [sessionRecord],
      sessionWorkdir: WORKDIR,
    });

    // Simulate a branch tracking a non-standard upstream (e.g. "upstream/feature-branch")
    const gitService = new FakeGitService({
      defaultBranch: TOPIC,
      sessionWorkdir: WORKDIR,
    });
    gitService.setCommandResponse(UPSTREAM_CMD, "refs/remotes/upstream/feature-branch");
    // rev-list returns remote ahead = 5
    gitService.setCommandResponse(REV_LIST_CMD, "0\t5");
    gitService.setCommandResponse(HEAD_CMD, LOCAL_SHA);
    gitService.setCommandResponse("rev-parse 'refs/remotes/upstream/", REMOTE_SHA);

    let caughtError: unknown;
    try {
      await updateSessionImpl(makeBaseParams(), {
        gitService,
        sessionDB,
        getCurrentSession: async () => undefined,
      });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(MinskyError);
    const msg = caughtError instanceof Error ? caughtError.message : String(caughtError);

    // The error message must reference the actual upstream ref, not origin/<currentBranch>
    expect(msg).toContain("upstream/feature-branch");
    expect(msg).toContain("5 commit");
    expect(msg).toContain(RECOVERY_HINT);
  });
});

describe("workspace update with a separate push destination", () => {
  const remote = "mirror";
  // Publication and its deletion check compare the pinned commit, even if the ref moves.
  const originRange = `${FakeGitService.originCommit}..HEAD`;
  const mirrorRange = "refs/remotes/mirror/main..HEAD";
  const destinationTip = FakeGitService.destinationTip;
  const destinationRange = `${destinationTip}..HEAD`;

  function fixture(upstream = "refs/remotes/origin/other") {
    const gitService = new FakeGitService({ defaultBranch: TOPIC, sessionWorkdir: WORKDIR });
    gitService.setCommandResponse(UPSTREAM_CMD, upstream);
    gitService.setCommandResponse(HEAD_CMD, LOCAL_SHA);
    gitService.setCommandResponse(destinationRange, "2");
    gitService.setCommandResponse(`${REMOTE_SHA}..HEAD`, "2");
    const sessionDB = new FakeSessionProvider({
      initialSessions: [makeSessionRecord()],
      sessionWorkdir: WORKDIR,
    });
    const previews: string[] = [];
    const update = (options: Record<string, unknown> = {}) =>
      updateSessionImpl(makeBaseParams({ remote, branch: "main", ...options }), {
        gitService,
        sessionDB,
        getCurrentSession: async () => undefined,
        fetchUpdateBase: async (_dir, base) => `origin/${base}`,
        predictConflicts: async (_dir, source) => {
          previews.push(source);
          return {
            hasConflicts: false,
            conflictType: ConflictType.NONE,
            severity: ConflictSeverity.NONE,
            affectedFiles: [],
            resolutionStrategies: [],
            userGuidance: "",
            recoveryCommands: [],
          };
        },
      });
    return { gitService, update, previews };
  }

  for (const force of [false, true]) {
    it(`checks the preview source for publication with force=${force}`, async () => {
      const { gitService, update, previews } = fixture();
      const source = force ? "main" : ORIGIN_BASE;
      const ref = force ? "refs/heads/main" : `refs/remotes/${ORIGIN_BASE}`;
      gitService.setCommandResponse(`${ref}..HEAD`, "0");

      const result = await update({ dryRun: true, force });

      // A short name can be a tag. Display the readable name, predict with the exact ref.
      expect(previews).toEqual([ref]);
      expect(result.remoteState?.message).toContain(`needed: ${source} already has`);
      expect(gitService.pushedCalls).toHaveLength(0);
    });
  }

  for (const failure of ["exception", "conflict"]) {
    it(`preserves the local work and stops a forced update on merge ${failure}`, async () => {
      const { gitService, update } = fixture();
      const diagnostic = "private merge driver diagnostic";
      gitService.mergeBranch = async (workdir) => {
        if (failure === "exception") throw new Error(diagnostic);
        return { workdir, merged: false, conflicts: true };
      };

      const error = await update({ force: true }).catch((cause: unknown) => cause);

      expect(error).toBeInstanceOf(MinskyError);
      expect((error as Error).message).toContain("Nothing was pushed");
      expect((error as Error).message).toContain("git status");
      expect((error as Error).message).not.toContain(diagnostic);
      expect(gitService.pushedCalls).toHaveLength(0);
      expect(gitService.commitCalls).toHaveLength(0);
      expect(gitService.popStashCalls).toHaveLength(0);
      expect(await gitService.execInRepository(WORKDIR, "git rev-parse HEAD")).toBe(LOCAL_SHA);
    });
  }

  it("publishes a successful forced merge only to the checked destination", async () => {
    const { gitService, update } = fixture();

    const result = await update({ force: true });

    expect(result.remoteState?.pushed).toBe(true);
    expect(gitService.pushedCalls).toEqual([
      {
        repoPath: WORKDIR,
        remote,
        guardedUpdate: { branch: TOPIC, destinationTip, outgoingCommit: LOCAL_SHA },
      },
    ]);
  });

  it("retains the local upstream namespace for a branch with slashes", async () => {
    const upstream = "refs/heads/team/main";
    const { gitService, update } = fixture(upstream);
    gitService.setCommandResponse(`...${upstream}`, "0\t2");

    await expect(update()).rejects.toThrow("team/main has advanced 2");
    expect(gitService.pushedCalls).toHaveLength(0);
  });

  for (const command of [UPSTREAM_CMD, LIST_REF_CMD]) {
    it(`stops when the lookup fails for ${command}`, async () => {
      const { gitService, update } = fixture("");
      gitService.setCommandError(command, "cannot read references");

      await expect(update()).rejects.toThrow("cannot read references");
      expect(gitService.pushedCalls).toHaveLength(0);
    });
  }

  it("ignores a descendant ref returned for a missing destination", async () => {
    const { gitService, update } = fixture("");
    gitService.setCommandResponse(LIST_REF_CMD, `refs/remotes/${remote}/${TOPIC}/other`);
    gitService.setCommandError(REV_LIST_CMD, "missing exact ref");
    gitService.setCommandResponse(LS_REMOTE_CMD, "");

    const result = await update();

    expect(result.remoteState?.message).toContain("does not exist");
    expect(gitService.pushedCalls).toHaveLength(0);
  });

  it("does not treat an ls-remote suffix match as the exact destination", async () => {
    const { gitService, update } = fixture();
    gitService.setCommandResponse(
      LS_REMOTE_CMD,
      `${REMOTE_SHA}\trefs/heads/team/refs/heads/${TOPIC}`
    );

    const result = await update();

    expect(gitService.pushedCalls).toHaveLength(0);
    expect(result.remoteState?.message).toContain(`${remote}/${TOPIC} does not exist`);
  });

  it("holds publication when the advertised tip differs from the tracking ref", async () => {
    const { gitService, update } = fixture();
    gitService.setCommandResponse(LS_REMOTE_CMD, `${LOCAL_SHA}\trefs/heads/${TOPIC}`);
    gitService.setCommandResponse(VERIFY_REF_CMD, REMOTE_SHA);

    const result = await update();

    expect(gitService.pushedCalls).toHaveLength(0);
    expect(result.remoteState?.message).toContain(UNREADABLE);
    expect(result.remoteState?.aheadCount).toBeUndefined();
  });

  it("holds publication on a malformed exact advertisement", async () => {
    const { gitService, update } = fixture();
    gitService.setCommandResponse(LS_REMOTE_CMD, `unknown\trefs/heads/${TOPIC}`);

    const result = await update();

    expect(gitService.pushedCalls).toHaveLength(0);
    expect(result.remoteState?.message).toContain(UNREADABLE);
  });

  it("counts the verified destination even when a suffix match appears first", async () => {
    const { gitService, update } = fixture();
    const exact = `refs/heads/${TOPIC}`;
    gitService.setCommandResponse(
      LS_REMOTE_CMD,
      `${LOCAL_SHA}\trefs/heads/team/${exact}\n${REMOTE_SHA}\t${exact}`
    );
    gitService.setCommandResponse(VERIFY_REF_CMD, REMOTE_SHA);

    const result = await update();

    expect(result.remoteState).toMatchObject({ pushed: true, aheadCount: 2 });
    // The former repoPath/remote pair alone did not constrain what Git could publish.
    expect(gitService.pushedCalls).toEqual([
      {
        repoPath: WORKDIR,
        remote,
        guardedUpdate: { branch: TOPIC, destinationTip: REMOTE_SHA, outgoingCommit: LOCAL_SHA },
      },
    ]);
  });

  it("does not substitute the integration count for an unreadable destination count", async () => {
    const { gitService, update } = fixture();
    gitService.setCommandError(destinationRange, UNKNOWN_REVISION);

    const result = await update();

    expect(gitService.pushedCalls).toHaveLength(0);
    expect(result.remoteState?.message).toContain(UNREADABLE);
    expect(result.remoteState?.aheadCount).toBeUndefined();
  });

  it("rejects an excluded integration branch even with a wildcard mapping", async () => {
    const { gitService, update } = fixture();
    gitService.setCommandResponse(
      "config --get-all remote.origin.fetch",
      "+refs/heads/*:refs/remotes/origin/*\n^refs/heads/main"
    );

    await expect(update()).rejects.toThrow(ORIGIN_BASE);
    expect(gitService.pushedCalls).toHaveLength(0);
  });

  it("stops when the divergence counts cannot be read", async () => {
    const { gitService, update } = fixture("");
    gitService.setCommandResponse(REV_LIST_CMD, "1\tunknown");

    await expect(update()).rejects.toThrow("Could not compare");
    expect(gitService.pushedCalls).toHaveLength(0);
  });

  it("rejects an advanced destination even when the configured upstream is safe", async () => {
    const { gitService, update } = fixture();
    gitService.setCommandResponse(`...refs/remotes/${remote}/${TOPIC}`, "0\t3");

    await expect(update()).rejects.toThrow(`${remote}/${TOPIC} has advanced 3`);
    expect(gitService.pushedCalls).toHaveLength(0);
  });

  it("publishes work absent from origin even if mirror/main contains it", async () => {
    const { gitService, update } = fixture();
    gitService.setCommandResponse(originRange, "1");
    gitService.setCommandResponse(mirrorRange, "0");

    const result = await update();

    expect(result.remoteState).toMatchObject({ pushed: true, aheadCount: 2 });
    expect(gitService.pushedCalls).toEqual([
      {
        repoPath: WORKDIR,
        remote,
        guardedUpdate: { branch: TOPIC, destinationTip, outgoingCommit: LOCAL_SHA },
      },
    ]);
  });

  it("holds a push when the destination exists but its tracking ref is missing", async () => {
    // mt#6491: a narrow fetch can omit the topic. Its distance from origin/main
    // does not tell us what is missing on the mirror.
    const { gitService, update } = fixture("");
    gitService.setCommandResponse(LS_REMOTE_CMD, `${REMOTE_SHA}\trefs/heads/${TOPIC}`);
    gitService.setCommandResponse("for-each-ref", "");
    gitService.setCommandError(VERIFY_REF_CMD, UNKNOWN_REVISION);

    const result = await update();

    expect(gitService.pushedCalls).toHaveLength(0);
    expect(result.remoteState?.message).toContain(`ahead of ${remote}/${TOPIC} ${UNREADABLE}`);
    expect(result.remoteState?.aheadCount).toBeUndefined();
  });

  it("avoids publishing an already merged branch even when the mirror base is stale", async () => {
    const { gitService, update } = fixture();
    gitService.setCommandResponse(originRange, "0");
    gitService.setCommandResponse(mirrorRange, "1");
    gitService.setSmartSessionUpdateResult({
      workdir: WORKDIR,
      updated: false,
      skipped: true,
      divergenceAnalysis: {
        sessionBranch: TOPIC,
        baseBranch: ORIGIN_BASE,
        aheadCommits: 0,
        behindCommits: 0,
        lastCommonCommit: LOCAL_SHA,
        sessionChangesInBase: true,
        divergenceType: "none",
        recommendedAction: "skip_update",
      },
    });

    const result = await update({ skipIfAlreadyMerged: true });

    expect(result.remoteState?.message).toContain("origin/main already has");
    expect(gitService.pushedCalls).toHaveLength(0);
  });

  it("reports origin as the base under noPush despite a stale mirror", async () => {
    const { gitService, update } = fixture();
    gitService.setCommandResponse(originRange, "0");
    gitService.setCommandResponse(mirrorRange, "1");

    const result = await update({ noPush: true });

    expect(result.remoteState?.message).toContain("origin/main already has");
    expect(gitService.pushedCalls).toHaveLength(0);
  });

  it("holds publication when the origin comparison fails", async () => {
    const { gitService, update } = fixture();
    gitService.setCommandError(originRange, UNKNOWN_REVISION);

    const result = await update();

    expect(result.remoteState?.message).toContain("Whether origin/main");
    expect(gitService.pushedCalls).toHaveLength(0);
  });

  it("uses local main for a forced merge even when both remotes lack the work", async () => {
    const { gitService, update } = fixture();
    gitService.setCommandResponse(`${FakeGitService.localCommit}..HEAD`, "0");

    const result = await update({ force: true });

    expect(result.remoteState?.message).toContain("main already has");
    expect(gitService.pushedCalls).toHaveLength(0);
  });

  it("identifies the integration base when a skipped merge lacks divergence data", async () => {
    const { gitService, update } = fixture();
    gitService.setSmartSessionUpdateResult({ workdir: WORKDIR, updated: false, skipped: true });

    const result = await update({ skipIfAlreadyMerged: true });

    expect(result.remoteState?.message).toContain("compared with origin/main");
    expect(gitService.pushedCalls).toHaveLength(0);
  });
});
