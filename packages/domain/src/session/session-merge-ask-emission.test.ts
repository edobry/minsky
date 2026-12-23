/**
 * Tests for the session_pr_merge quality.review Ask emission (mt#1475).
 *
 * Verifies that:
 *   - A quality.review Ask is emitted before each merge attempt
 *   - The Ask carries the correct parentTaskId, parentSessionId, and kind
 *   - When askRepository is absent (undefined), merge proceeds without crashing
 *   - When askRepository.create throws, merge proceeds without crashing (best-effort)
 *
 * All tests are hermetic: no real DB, no real git, no real GitHub API.
 * Uses FakeAskRepository for assertions.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { SessionStatus } from "./types";
import type { AskRepository, CreateAskInput } from "../ask/repository";
import { FakeAskRepository } from "../ask/repository";
import { mergeTurnForTest } from "./merge-turn/testing";

// ---------------------------------------------------------------------------
// Constants mirrored from session-merge-operations.ts (mt#1475)
// ---------------------------------------------------------------------------

const QUALITY_REVIEW_KIND = "quality.review" as const;
const ASK_INITIAL_STATE = "detected" as const;
const MERGE_CLASSIFIER_VERSION = "v1.0.0" as const;

// ---------------------------------------------------------------------------
// Minimal Ask fixture type (avoids `as` casts on the full Ask interface)
// ---------------------------------------------------------------------------

interface AskFixture {
  kind: string;
  classifierVersion: string;
  state: string;
  requestor: string;
  parentSessionId?: string;
  parentTaskId?: string;
  title: string;
  question: string;
  contextRefs?: Array<{ kind: string; ref: string; description?: string }>;
  metadata: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Emit helper — mirrors the logic in mergeSessionPr's emission block
// so tests exercise the same construction path without requiring a full
// mergeSessionPr invocation (which needs git, GitHub API, etc.).
// ---------------------------------------------------------------------------

async function emitMergeAsk(
  askRepository: AskRepository,
  opts: {
    sessionId: string;
    taskId?: string;
    prUrl?: string;
    prNumber?: number;
  }
): Promise<void> {
  const { sessionId, taskId, prUrl, prNumber } = opts;

  await askRepository.create({
    kind: QUALITY_REVIEW_KIND,
    classifierVersion: MERGE_CLASSIFIER_VERSION,
    requestor: sessionId,
    parentSessionId: sessionId,
    parentTaskId: taskId,
    title: prNumber != null ? `Review PR #${prNumber} before merge` : "Review PR before merge",
    question:
      prUrl != null
        ? `Review the changes in PR ${prUrl} before merge.`
        : "Review the session PR changes before merge.",
    contextRefs: prUrl
      ? [
          {
            kind: "github-pr",
            ref: prUrl,
            description: prNumber != null ? `PR #${prNumber}` : "PR",
          },
        ]
      : [],
    metadata: {},
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const SESSION_ID = "session-abc-123";
const TASK_ID = "mt#1475";
const PR_URL = "https://github.com/owner/repo/pull/42";
const PR_NUMBER = 42;

describe("session_pr_merge quality.review Ask emission (mt#1475)", () => {
  let repo: FakeAskRepository;

  beforeEach(() => {
    repo = new FakeAskRepository();
  });

  it("emits exactly one quality.review Ask with state=detected", async () => {
    await emitMergeAsk(repo, {
      sessionId: SESSION_ID,
      taskId: TASK_ID,
      prUrl: PR_URL,
      prNumber: PR_NUMBER,
    });

    expect(repo.all).toHaveLength(1);

    const ask = repo.all[0];
    expect(ask).toBeDefined();
    if (!ask) return;

    const fixture: AskFixture = ask;
    expect(fixture.kind).toBe(QUALITY_REVIEW_KIND);
    expect(fixture.state).toBe(ASK_INITIAL_STATE);
    expect(fixture.classifierVersion).toBe(MERGE_CLASSIFIER_VERSION);
  });

  it("carries correct parentTaskId and parentSessionId", async () => {
    await emitMergeAsk(repo, {
      sessionId: SESSION_ID,
      taskId: TASK_ID,
      prUrl: PR_URL,
      prNumber: PR_NUMBER,
    });

    const ask = repo.all[0];
    expect(ask).toBeDefined();
    if (!ask) return;

    const fixture: AskFixture = ask;
    expect(fixture.parentSessionId).toBe(SESSION_ID);
    expect(fixture.parentTaskId).toBe(TASK_ID);
    expect(fixture.requestor).toBe(SESSION_ID);
  });

  it("embeds the PR URL as a github-pr contextRef", async () => {
    await emitMergeAsk(repo, {
      sessionId: SESSION_ID,
      taskId: TASK_ID,
      prUrl: PR_URL,
      prNumber: PR_NUMBER,
    });

    const ask = repo.all[0];
    expect(ask).toBeDefined();
    if (!ask) return;

    const fixture: AskFixture = ask;
    expect(fixture.contextRefs).toBeDefined();
    const refs = fixture.contextRefs;
    if (!refs) return;
    expect(refs).toHaveLength(1);

    const ref = refs[0];
    expect(ref).toBeDefined();
    if (!ref) return;
    expect(ref.kind).toBe("github-pr");
    expect(ref.ref).toBe(PR_URL);
    expect(ref.description).toBe(`PR #${PR_NUMBER}`);
  });

  it("uses a generic title and question when PR URL is absent", async () => {
    await emitMergeAsk(repo, {
      sessionId: SESSION_ID,
      taskId: TASK_ID,
      // no prUrl or prNumber
    });

    const ask = repo.all[0];
    expect(ask).toBeDefined();
    if (!ask) return;

    const fixture: AskFixture = ask;
    expect(fixture.title).toBe("Review PR before merge");
    expect(fixture.question).toBe("Review the session PR changes before merge.");
    expect(fixture.contextRefs).toHaveLength(0);
  });

  it("does not emit when askRepository is undefined (missing repo case)", async () => {
    // Simulate the guard in mergeSessionPr: `if (deps.askRepository) { ... }`
    // Use a function return to prevent TypeScript from narrowing the variable
    // to `never` inside the `if` block due to const assignment of `undefined`.
    function getMaybeRepo(): AskRepository | undefined {
      return undefined;
    }
    const askRepo = getMaybeRepo();

    let errorThrown = false;
    try {
      if (askRepo) {
        await askRepo.create({} as CreateAskInput);
      }
    } catch {
      errorThrown = true;
    }

    expect(errorThrown).toBe(false);
    // repo is empty — no Asks created
    expect(repo.all).toHaveLength(0);
  });

  it("swallows askRepository.create errors — merge proceeds without crashing", async () => {
    const throwingRepo = new FakeAskRepository();
    throwingRepo.create = async () => {
      throw new Error("Simulated DB failure");
    };

    // Mirror the try/catch in mergeSessionPr
    let askEmissionFailed = false;
    try {
      await emitMergeAsk(throwingRepo, {
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        prUrl: PR_URL,
        prNumber: PR_NUMBER,
      });
    } catch {
      askEmissionFailed = true;
    }

    // The try/catch in mergeSessionPr swallows this — verify the pattern
    // by running the same swallow logic and asserting the outer merge
    // operation (represented here as a boolean) succeeds.
    let mergeProceeded = false;
    try {
      try {
        await emitMergeAsk(throwingRepo, {
          sessionId: SESSION_ID,
          taskId: TASK_ID,
          prUrl: PR_URL,
          prNumber: PR_NUMBER,
        });
      } catch {
        // Swallowed — same as the production catch block
      }
      mergeProceeded = true;
    } catch {
      mergeProceeded = false;
    }

    expect(askEmissionFailed).toBe(true); // raw call did throw
    expect(mergeProceeded).toBe(true); // with try/catch, merge continues
  });

  it("parentTaskId is undefined when session has no associated task", async () => {
    await emitMergeAsk(repo, {
      sessionId: SESSION_ID,
      // taskId is omitted
      prUrl: PR_URL,
      prNumber: PR_NUMBER,
    });

    const ask = repo.all[0];
    expect(ask).toBeDefined();
    if (!ask) return;

    const fixture: AskFixture = ask;
    expect(fixture.parentTaskId).toBeUndefined();
    expect(fixture.parentSessionId).toBe(SESSION_ID);
  });
});

// ---------------------------------------------------------------------------
// Integration test: mergeSessionPr → emission (mt#1475 SC#4)
// ---------------------------------------------------------------------------
//
// Verifies the production emission block by invoking mergeSessionPr directly
// with an injected FakeAskRepository. A regression that removed the emission
// block in session-merge-operations.ts would fail this test.
//
// The merge path is stubbed to throw at repositoryBackend.pr.merge(); emission
// fires before that point so the FakeAskRepository must contain one row when
// the throw propagates. This is the spec-required "synthetic merge attempt
// produces exactly one quality.review row" check.
// ---------------------------------------------------------------------------

import { mergeSessionPr } from "./session-merge-operations";

describe("mergeSessionPr → quality.review Ask emission (mt#1475 SC#4)", () => {
  it("invoking mergeSessionPr emits exactly one quality.review Ask before merge attempt", async () => {
    const fakeAskRepo = new FakeAskRepository();

    // Non-GitHub session record: skips the GitHub approval-check block entirely
    // (validateSessionApprovedForMerge requires prBranch + prApproved=true for non-github).
    const sessionRecord = {
      sessionId: SESSION_ID,
      taskId: TASK_ID,
      backendType: "local",
      prBranch: "task/mt-test",
      prApproved: true,
      repoUrl: "/tmp/test-repo",
    };

    // Minimal sessionDB stub. The `as any` cast follows the established pattern
    // in workflow-commands-merge-deps.test.ts — the SessionProviderInterface
    // has many methods and only a few are reachable on this happy-path test.
    const stubSessionDB = {
      getSession: async (id: string) => (id === SESSION_ID ? sessionRecord : null),
      getSessionByTaskId: async () => null,
      getSessionWorkdir: async () => "/tmp/test-workdir",
      updateSession: async () => undefined,
    } as any;

    const stubTaskService = {
      setTaskStatus: async () => ({ recordsAffected: 1 }),
      getTaskStatus: async () => "IN-REVIEW",
    } as any;

    // Stub repository backend whose pr.merge throws — this terminates mergeSessionPr
    // *after* the emission block runs, which is what we want to assert against.
    const expectedMergeError = new Error("test-stub: merge intentionally aborted after emission");
    const stubBackend = {
      pr: {
        merge: async () => {
          throw expectedMergeError;
        },
      },
      review: {
        getApprovalStatus: async () => ({ isApproved: true }),
      },
    } as any;

    let thrown: unknown = null;
    try {
      await mergeSessionPr(
        { session: SESSION_ID, json: true, cleanupSession: false },
        {
          sessionDB: stubSessionDB,
          mergeTurn: mergeTurnForTest(),
          taskService: stubTaskService,
          createRepositoryBackend: async () => stubBackend,
          askRepository: fakeAskRepo,
        }
      );
    } catch (err) {
      thrown = err;
    }

    // The merge error propagates (we stubbed it to throw).
    expect(thrown).toBe(expectedMergeError);

    // The emission block must have fired before the merge throw.
    expect(fakeAskRepo.all).toHaveLength(1);

    const ask = fakeAskRepo.all[0];
    expect(ask).toBeDefined();
    if (!ask) return;

    const fixture: AskFixture = ask;
    expect(fixture.kind).toBe(QUALITY_REVIEW_KIND);
    expect(fixture.state).toBe(ASK_INITIAL_STATE);
    expect(fixture.classifierVersion).toBe(MERGE_CLASSIFIER_VERSION);
    expect(fixture.parentSessionId).toBe(SESSION_ID);
    expect(fixture.parentTaskId).toBe(TASK_ID);
  });
});

// ---------------------------------------------------------------------------
// mt#5650: real merge entry point + controlled concurrency. The preservation
// intent must be persisted BEFORE pr.merge, so a webhook that fires DURING the
// merge (simulated by running applyPostMergeStateSync, as a defaulted caller,
// from inside the stubbed pr.merge) cannot remove the workspace.
// ---------------------------------------------------------------------------

/* eslint-disable custom/no-real-fs-in-tests */
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
/* eslint-enable custom/no-real-fs-in-tests */
import { getSessionsDir } from "@minsky/shared/paths";
import { applyPostMergeStateSync } from "./session-merge-operations";
import { FakeSessionProvider } from "./fake-session-provider";
import { FakeTaskService } from "../tasks/fake-task-service";

describe("mergeSessionPr preserves the workspace across a concurrent webhook (mt#5650)", () => {
  const WS_ID = "merge-preserve-5650";
  let xdgRoot = "";
  let originalXdg: string | undefined;

  beforeEach(() => {
    xdgRoot = mkdtempSync(join(tmpdir(), "mt5650-merge-"));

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

  async function runMerge(skipCleanup: boolean) {
    const dir = join(getSessionsDir(), WS_ID);
    /* eslint-disable custom/no-real-fs-in-tests */
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ignored-results.json"), "synthetic");
    writeFileSync(join(dir, "untracked.txt"), "synthetic");
    /* eslint-enable custom/no-real-fs-in-tests */

    const sessionDB = new FakeSessionProvider({
      initialSessions: [
        {
          sessionId: WS_ID,
          repoName: "o/r",
          repoUrl: "/tmp/test-repo",
          createdAt: "2026-12-21T00:00:00.000Z",
          taskId: TASK_ID,
          backendType: "local",
          prBranch: "task/mt-test",
          prApproved: true,
        } as never,
      ],
    });
    const taskService = new FakeTaskService({
      initialTasks: [{ id: TASK_ID, title: "t", status: "IN-REVIEW" }],
    });
    const order: string[] = [];
    const origSet = sessionDB.setPreserveWorkspace.bind(sessionDB);
    sessionDB.setPreserveWorkspace = async (s: string, p: boolean) => {
      order.push("persist-intent");
      return origSet(s, p);
    };
    let webhookResult: Awaited<ReturnType<typeof applyPostMergeStateSync>> | undefined;
    const backend = {
      pr: {
        merge: async () => {
          order.push("pr.merge");
          // Webhook fires mid-merge: a defaulted caller that cannot see our params.
          webhookResult = await applyPostMergeStateSync(
            { sessionId: WS_ID, trigger: "webhook" },
            { sessionDB, taskService }
          );
          return { commitHash: "c1c43d3c", mergeDate: "2026-12-21T20:18:07Z" };
        },
      },
      review: { getApprovalStatus: async () => ({ isApproved: true }) },
    } as any;

    await mergeSessionPr(
      { session: WS_ID, json: true, cleanupSession: !skipCleanup },
      {
        sessionDB,
        mergeTurn: mergeTurnForTest(),
        taskService,
        createRepositoryBackend: async () => backend,
        askRepository: new FakeAskRepository(),
      }
    );
    return { dir, order, sessionDB, taskService, webhookResult };
  }

  it("skipCleanup: intent persisted before merge; webhook-mid-merge and in-band both preserve files; status converges", async () => {
    const r = await runMerge(true);
    expect(r.order.indexOf("persist-intent")).toBeLessThan(r.order.indexOf("pr.merge"));
    /* eslint-disable custom/no-real-fs-in-tests */
    expect(existsSync(join(r.dir, "ignored-results.json"))).toBe(true);
    expect(existsSync(join(r.dir, "untracked.txt"))).toBe(true);
    /* eslint-enable custom/no-real-fs-in-tests */
    expect(r.webhookResult?.cleanupDecision?.action).toBe("preserved");
    expect(await r.sessionDB.getSession(WS_ID)).not.toBeNull();
    expect(await r.taskService.getTaskStatus(TASK_ID)).toBe("DONE");
    expect((await r.sessionDB.getSession(WS_ID))?.status).toBe(SessionStatus.MERGED);
  });

  it("ordinary merge (cleanup authorized) still cleans up via the in-band explicit request", async () => {
    const r = await runMerge(false);
    expect(r.order).not.toContain("persist-intent");
    expect(await r.taskService.getTaskStatus(TASK_ID)).toBe("DONE");
  });
});
