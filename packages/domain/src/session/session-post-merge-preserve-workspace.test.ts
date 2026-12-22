/**
 * mt#5650: a requested workspace preservation (session_pr_merge skipCleanup)
 * must survive every post-merge caller, in either event ordering, on duplicate
 * delivery, and when the record is already gone.
 *
 * Hermetic: FakeSessionProvider + FakeTaskService, and a disposable
 * XDG_STATE_HOME temp root, so no real workspace is ever touched. Synthetic
 * files only.
 */

/* eslint-disable custom/no-real-fs-in-tests */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
/* eslint-enable custom/no-real-fs-in-tests */
import { getSessionsDir } from "@minsky/shared/paths";
import { applyPostMergeStateSync, type PostMergeStateSyncDeps } from "./session-merge-status-sync";
import { FakeSessionProvider } from "./fake-session-provider";
import { FakeTaskService } from "../tasks/fake-task-service";
import { SessionStatus, type SessionRecord } from "./types";
import { TASK_STATUS } from "../tasks/taskConstants";

const SESSION_ID = "preserve-ws-0000-1111-2222";
const TASK_ID = "mt#5650";
const IN_BAND = "session_pr_merge";

let xdgRoot: string;
let originalXdg: string | undefined;

function workspaceDir(): string {
  return join(getSessionsDir(), SESSION_ID);
}

function seedWorkspace(): { untracked: string; ignored: string } {
  const dir = workspaceDir();
  /* eslint-disable custom/no-real-fs-in-tests */
  mkdirSync(dir, { recursive: true });
  const untracked = join(dir, "untracked-note.txt");
  const ignored = join(dir, "results-ignored.json");
  writeFileSync(untracked, "synthetic untracked");
  writeFileSync(ignored, "synthetic ignored");
  /* eslint-enable custom/no-real-fs-in-tests */
  return { untracked, ignored };
}

function makeRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: SESSION_ID,
    repoName: "owner/repo",
    repoUrl: "https://github.com/owner/repo",
    createdAt: "2026-12-21T00:00:00.000Z",
    taskId: TASK_ID,
    status: SessionStatus.PR_OPEN,
    ...overrides,
  };
}

function makeDeps(record?: SessionRecord): PostMergeStateSyncDeps {
  return {
    sessionDB: new FakeSessionProvider({ initialSessions: record ? [record] : [] }),
    taskService: new FakeTaskService({
      initialTasks: [{ id: TASK_ID, title: "t", status: TASK_STATUS.IN_REVIEW }],
    }),
  };
}

beforeEach(() => {
  xdgRoot = mkdtempSync(join(tmpdir(), "mt5650-"));

  originalXdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = xdgRoot;
});

afterEach(() => {
  if (originalXdg === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = originalXdg;
  /* eslint-disable custom/no-real-fs-in-tests */
  rmSync(xdgRoot, { recursive: true, force: true });
  /* eslint-enable custom/no-real-fs-in-tests */
});

describe("applyPostMergeStateSync — persisted preservation intent (mt#5650)", () => {
  it("webhook-style caller (cleanupSession omitted) keeps workspace and record when intent is persisted", async () => {
    const files = seedWorkspace();
    const deps = makeDeps(makeRecord({ preserveWorkspace: true }));

    const result = await applyPostMergeStateSync(
      { sessionId: SESSION_ID, trigger: "webhook" },
      deps
    );

    /* eslint-disable custom/no-real-fs-in-tests */
    expect(existsSync(files.untracked)).toBe(true);
    expect(existsSync(files.ignored)).toBe(true);
    /* eslint-enable custom/no-real-fs-in-tests */
    expect(await deps.sessionDB.getSession(SESSION_ID)).not.toBeNull();
    // Status still converges.
    expect(result.taskStatusUpdated).toBe(true);
    expect(result.sessionStatusUpdated).toBe(true);
    expect(result.sessionCleanup).toBeUndefined();
  });

  it("sweeper and repair-style callers also honor the persisted intent", async () => {
    const files = seedWorkspace();
    const deps = makeDeps(makeRecord({ preserveWorkspace: true }));

    await applyPostMergeStateSync({ sessionId: SESSION_ID, trigger: "sweeper" }, deps);
    await applyPostMergeStateSync({ sessionId: SESSION_ID, trigger: "repair_pass" }, deps);

    /* eslint-disable custom/no-real-fs-in-tests */
    expect(existsSync(files.ignored)).toBe(true);
    /* eslint-enable custom/no-real-fs-in-tests */
    expect(await deps.sessionDB.getSession(SESSION_ID)).not.toBeNull();
  });

  it("in-band-first then webhook (duplicate delivery) preserves and stays idempotent", async () => {
    const files = seedWorkspace();
    const deps = makeDeps(makeRecord({ preserveWorkspace: true }));

    await applyPostMergeStateSync(
      { sessionId: SESSION_ID, cleanupSession: false, trigger: IN_BAND },
      deps
    );
    const second = await applyPostMergeStateSync(
      { sessionId: SESSION_ID, trigger: "webhook" },
      deps
    );
    const third = await applyPostMergeStateSync(
      { sessionId: SESSION_ID, trigger: "webhook" },
      deps
    );

    /* eslint-disable custom/no-real-fs-in-tests */
    expect(existsSync(files.untracked)).toBe(true);
    /* eslint-enable custom/no-real-fs-in-tests */
    expect(second.taskStatusUpdated).toBe(false);
    expect(third.partialFailure).toBe(false);
    expect((await deps.sessionDB.getSession(SESSION_ID))?.status).toBe(SessionStatus.MERGED);
  });

  it("webhook-first then in-band (skipCleanup) preserves", async () => {
    const files = seedWorkspace();
    const deps = makeDeps(makeRecord({ preserveWorkspace: true }));

    await applyPostMergeStateSync({ sessionId: SESSION_ID, trigger: "webhook" }, deps);
    await applyPostMergeStateSync(
      { sessionId: SESSION_ID, cleanupSession: false, trigger: IN_BAND },
      deps
    );

    /* eslint-disable custom/no-real-fs-in-tests */
    expect(existsSync(files.ignored)).toBe(true);
    /* eslint-enable custom/no-real-fs-in-tests */
  });

  it("a defaulted caller never removes an orphan workspace dir when the record is gone", async () => {
    const files = seedWorkspace();
    const deps = makeDeps(undefined);

    const result = await applyPostMergeStateSync(
      { sessionId: SESSION_ID, trigger: "webhook" },
      deps
    );

    /* eslint-disable custom/no-real-fs-in-tests */
    expect(existsSync(files.ignored)).toBe(true);
    /* eslint-enable custom/no-real-fs-in-tests */
    expect(result.sessionCleanup).toBeUndefined();
    expect(result.partialFailure).toBe(false);
  });

  it("explicit cleanupSession:true still removes an orphan dir (mt#1941 ordering)", async () => {
    seedWorkspace();
    const deps = makeDeps(undefined);

    const result = await applyPostMergeStateSync(
      { sessionId: SESSION_ID, cleanupSession: true, trigger: IN_BAND },
      deps
    );

    /* eslint-disable custom/no-real-fs-in-tests */
    expect(existsSync(workspaceDir())).toBe(false);
    /* eslint-enable custom/no-real-fs-in-tests */
    expect(result.sessionCleanup?.performed).toBe(true);
  });

  it("ordinary merge (no intent persisted) still cleans up the record on a defaulted caller", async () => {
    seedWorkspace();
    const deps = makeDeps(makeRecord());

    const result = await applyPostMergeStateSync(
      { sessionId: SESSION_ID, trigger: "webhook" },
      deps
    );

    expect(result.sessionCleanup?.performed).toBe(true);
    expect(await deps.sessionDB.getSession(SESSION_ID)).toBeNull();
  });

  it("missing directory with preserved intent converges status without error", async () => {
    const deps = makeDeps(makeRecord({ preserveWorkspace: true }));

    const result = await applyPostMergeStateSync(
      { sessionId: SESSION_ID, trigger: "webhook" },
      deps
    );

    expect(result.taskStatusUpdated).toBe(true);
    expect(result.partialFailure).toBe(false);
    expect(result.sessionCleanup).toBeUndefined();
  });

  it("reports the cleanup decision with trigger and intent, separate from task status", async () => {
    seedWorkspace();
    const deps = makeDeps(makeRecord({ preserveWorkspace: true }));

    const result = await applyPostMergeStateSync(
      { sessionId: SESSION_ID, trigger: "webhook" },
      deps
    );

    expect(result.cleanupDecision).toEqual({
      trigger: "webhook",
      requested: undefined,
      persistedIntent: true,
      action: "preserved",
    });
  });
});
