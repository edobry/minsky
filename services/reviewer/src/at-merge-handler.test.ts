/**
 * Tests for the pull_request.closed webhook handler (mt#1614 at-merge handler).
 *
 * Verifies:
 *   - A closed+merged PR on a task/mt-N branch looks the session up through the
 *     domain session provider and applies the post-merge sync through the
 *     domain seam — and makes no MCP call (mt#2842).
 *   - A closed-without-merge PR (merged=false) does NOT trigger sync.
 *   - A closed+merged PR on a non-task branch is skipped gracefully.
 *   - When the domain services are unavailable, the handler logs and returns.
 *   - The handler returns 200 immediately (fire-and-forget), without waiting
 *     for the sync.
 *
 * Strategy: same pattern as server.test.ts — use createApp() with port=0 and
 * sign payloads with @octokit/webhooks-methods. The domain seam is injected
 * through createApp's `atMergeSyncDeps` parameter: a FakeSessionProvider for
 * the lookup and a recording `applySyncFn` for the sync. A globalThis.fetch
 * wrapper records any request to MCP_URL so each test can assert that the
 * at-merge path never reaches the MCP server. The retry and failure paths of
 * the sync itself are covered in at-merge-sync.test.ts.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { sign } from "@octokit/webhooks-methods";
import type { SessionRecord } from "@minsky/domain/session";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import type {
  PostMergeStateSyncParams,
  PostMergeStateSyncResult,
} from "@minsky/domain/session/session-merge-operations";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import type { AtMergeSyncDeps } from "./at-merge-sync";
import type { ReviewerConfig } from "./config";
import { createApp, extractTaskIdFromBranch } from "./server";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const WEBHOOK_SECRET = "test-at-merge-handler-secret";
const MCP_URL = "http://fake-mcp-server:9999/mcp";
const MCP_TOKEN = "test-mcp-token";
const MERGE_SHA = "abc123def456dead";
const MERGED_AT = "2026-05-06T10:00:00.000Z";
const DELIVERY_ID = "delivery-at-merge-001";

const HEADER_CONTENT_TYPE = "content-type";
const HEADER_SIGNATURE = "x-hub-signature-256";
const HEADER_DELIVERY = "x-github-delivery";
const HEADER_EVENT = "x-github-event";
const CONTENT_TYPE_JSON = "application/json";

// ---------------------------------------------------------------------------
// Config fixtures
// ---------------------------------------------------------------------------

// MCP credentials stay configured so the "no MCP call" assertions are
// meaningful: the handler could reach the MCP server, and must not.
const BASE_CONFIG: ReviewerConfig = {
  appId: 1,
  privateKey: "",
  installationId: 1,
  webhookSecret: WEBHOOK_SECRET,
  provider: "openai",
  providerApiKey: "sk-fake",
  providerModel: "gpt-5",
  tier2Enabled: false,
  mcpUrl: MCP_URL,
  mcpToken: MCP_TOKEN,
  port: 0, // ephemeral
  logLevel: "info",
  modelTimeoutMs: 120_000,
  githubTimeoutMs: 30_000,
};

// ---------------------------------------------------------------------------
// Payload builders
// ---------------------------------------------------------------------------

interface ClosedPRPayloadOptions {
  merged?: boolean;
  headRef?: string;
  prNumber?: number;
  mergeCommitSha?: string | null;
  mergedAt?: string | null;
}

function buildClosedPayload(opts: ClosedPRPayloadOptions = {}): string {
  const {
    merged = true,
    headRef = "task/mt-1614",
    prNumber = 999,
    mergeCommitSha = MERGE_SHA,
    mergedAt = MERGED_AT,
  } = opts;
  return JSON.stringify({
    action: "closed",
    pull_request: {
      number: prNumber,
      merged,
      merge_commit_sha: merged ? mergeCommitSha : null,
      merged_at: merged ? mergedAt : null,
      user: { login: "minsky-ai[bot]" },
      head: { ref: headRef, sha: "headsha123" },
      base: { ref: "main" },
    },
    repository: {
      owner: { login: "edobry" },
      name: "minsky",
    },
  });
}

// ---------------------------------------------------------------------------
// Domain seam fakes
// ---------------------------------------------------------------------------

function sessionFor(taskId: string, sessionId: string): SessionRecord {
  return {
    sessionId,
    taskId,
    repoName: "edobry-minsky",
    repoUrl: "https://github.com/edobry/minsky.git",
    createdAt: "2026-05-01T00:00:00.000Z",
  };
}

function okResult(sessionId: string): PostMergeStateSyncResult {
  return {
    sessionId,
    taskStatusUpdated: true,
    sessionStatusUpdated: true,
    pullRequestRecordUpdated: true,
    partialFailure: false,
  };
}

/** FakeSessionProvider that records each by-task lookup. */
class RecordingSessionProvider extends FakeSessionProvider {
  readonly lookups: string[] = [];

  override async getSessionByTaskId(taskId: string): Promise<SessionRecord | null> {
    this.lookups.push(taskId);
    return super.getSessionByTaskId(taskId);
  }
}

interface RecordingDeps {
  deps: AtMergeSyncDeps;
  lookups: string[];
  syncCalls: PostMergeStateSyncParams[];
}

function recordingDeps(
  sessions: SessionRecord[],
  applyImpl?: (params: PostMergeStateSyncParams) => Promise<PostMergeStateSyncResult>
): RecordingDeps {
  const syncCalls: PostMergeStateSyncParams[] = [];
  const sessionProvider = new RecordingSessionProvider({ initialSessions: sessions });
  return {
    lookups: sessionProvider.lookups,
    syncCalls,
    deps: {
      sessionProvider,
      taskService: new FakeTaskService(),
      applySyncFn: async (params) => {
        syncCalls.push({ ...params });
        return applyImpl ? applyImpl(params) : okResult(params.sessionId);
      },
    },
  };
}

function startApp(deps?: AtMergeSyncDeps): ReturnType<typeof createApp> {
  return createApp(
    BASE_CONFIG,
    async () => ({ status: "reviewed", reason: "stub", tier: 3 }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    deps
  );
}

// ---------------------------------------------------------------------------
// MCP request recorder — the at-merge path must make none.
// ---------------------------------------------------------------------------

let mcpRequests: string[] = [];
let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  mcpRequests = [];
  // Cast assigns to typeof globalThis.fetch to satisfy Bun's fetch type
  // (which has methods like `preconnect` we don't need to model in the wrapper).
  globalThis.fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : (input as { url: string }).url;
    if (url.startsWith(MCP_URL)) {
      mcpRequests.push(url);
      return new Response(null, { status: 500 });
    }
    // Pass-through: real fetch for webhook delivery to the local server.
    return originalFetch(input as Parameters<typeof globalThis.fetch>[0], init);
  }) as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function sendWebhook(
  baseUrl: string,
  body: string,
  eventName = "pull_request"
): Promise<Response> {
  const signature = await sign(WEBHOOK_SECRET, body);
  return globalThis.fetch(`${baseUrl}/webhook`, {
    method: "POST",
    headers: {
      [HEADER_CONTENT_TYPE]: CONTENT_TYPE_JSON,
      [HEADER_SIGNATURE]: signature,
      [HEADER_DELIVERY]: DELIVERY_ID,
      [HEADER_EVENT]: eventName,
    },
    body,
  });
}

// ---------------------------------------------------------------------------
// Tests: closed+merged PR on task branch
// ---------------------------------------------------------------------------

describe("pull_request.closed webhook — merged=true, task/mt-N branch", () => {
  test("responds 200 immediately before the sync completes", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let completed = false;
    const { deps } = recordingDeps([sessionFor("mt#1614", "test-session-1614")], async (p) => {
      started.resolve();
      await release.promise;
      completed = true;
      return okResult(p.sessionId);
    });

    const { server, gracefulShutdown } = startApp(deps);
    const baseUrl = `http://localhost:${server.port}`;

    try {
      const body = buildClosedPayload({ merged: true, headRef: "task/mt-1614" });
      // The sync ends only when the test lets it, so a handler that waited for it
      // would never answer.
      const res = await sendWebhook(baseUrl, body);
      expect(res.status).toBe(200);
      await started.promise;
      expect(completed).toBe(false);

      release.resolve();
      await gracefulShutdown();
      expect(completed).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("looks the session up and applies the sync through the domain seam, not MCP", async () => {
    const SESSION_ID = "session-for-mt-1614";
    const rec = recordingDeps([sessionFor("mt#1614", SESSION_ID)]);

    const { server, gracefulShutdown } = startApp(rec.deps);
    const baseUrl = `http://localhost:${server.port}`;

    try {
      const body = buildClosedPayload({
        merged: true,
        headRef: "task/mt-1614",
        mergeCommitSha: MERGE_SHA,
        mergedAt: MERGED_AT,
      });

      const res = await sendWebhook(baseUrl, body);
      expect(res.status).toBe(200);

      // The shutdown waits for the detached sync.
      await gracefulShutdown();

      expect(rec.lookups).toEqual(["mt#1614"]);
      expect(rec.syncCalls).toHaveLength(1);
      expect(rec.syncCalls[0]).toEqual({
        sessionId: SESSION_ID,
        trigger: "webhook",
        mergeSha: MERGE_SHA,
        mergedAt: MERGED_AT,
      });
      expect(mcpRequests).toHaveLength(0);
    } finally {
      server.stop(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Tests: closed-without-merge PR — must NOT trigger sync
// ---------------------------------------------------------------------------

describe("pull_request.closed webhook — merged=false (rejected/closed)", () => {
  test("does NOT look up or sync when PR closed without merge", async () => {
    const rec = recordingDeps([sessionFor("mt#1614", "s-1614")]);
    const { server } = startApp(rec.deps);
    const baseUrl = `http://localhost:${server.port}`;

    try {
      const body = buildClosedPayload({
        merged: false,
        headRef: "task/mt-1614",
        mergeCommitSha: null,
        mergedAt: null,
      });

      const res = await sendWebhook(baseUrl, body);
      expect(res.status).toBe(200);

      await new Promise<void>((r) => setTimeout(r, 100));

      expect(rec.lookups).toHaveLength(0);
      expect(rec.syncCalls).toHaveLength(0);
      expect(mcpRequests).toHaveLength(0);
    } finally {
      server.stop(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Tests: non-task branches — should be skipped gracefully
// ---------------------------------------------------------------------------

describe("pull_request.closed webhook — non-task branch", () => {
  for (const headRef of ["main", "feature/add-something"]) {
    test(`does NOT look up or sync for branch "${headRef}"`, async () => {
      const rec = recordingDeps([]);
      const { server } = startApp(rec.deps);
      const baseUrl = `http://localhost:${server.port}`;

      try {
        const res = await sendWebhook(baseUrl, buildClosedPayload({ merged: true, headRef }));
        expect(res.status).toBe(200);

        await new Promise<void>((r) => setTimeout(r, 100));

        expect(rec.lookups).toHaveLength(0);
        expect(rec.syncCalls).toHaveLength(0);
        expect(mcpRequests).toHaveLength(0);
      } finally {
        server.stop(true);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Tests: domain services unavailable
// ---------------------------------------------------------------------------

describe("pull_request.closed webhook — domain services unavailable", () => {
  test("returns 200 and does not fall back to MCP when no domain services are wired", async () => {
    // No atMergeSyncDeps and no domainServices: the state a failed domain
    // container boot leaves behind.
    const { server } = startApp(undefined);
    const baseUrl = `http://localhost:${server.port}`;

    try {
      const body = buildClosedPayload({ merged: true, headRef: "task/mt-1614" });
      const res = await sendWebhook(baseUrl, body);
      expect(res.status).toBe(200);

      await new Promise<void>((r) => setTimeout(r, 100));

      expect(mcpRequests).toHaveLength(0);
    } finally {
      server.stop(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Tests: session not found — graceful fallback
// ---------------------------------------------------------------------------

describe("pull_request.closed webhook — session not found", () => {
  test("returns 200 and skips the sync when the task has no session", async () => {
    const rec = recordingDeps([]);
    const { server, gracefulShutdown } = startApp(rec.deps);
    const baseUrl = `http://localhost:${server.port}`;

    try {
      const body = buildClosedPayload({ merged: true, headRef: "task/mt-9999" });
      const res = await sendWebhook(baseUrl, body);
      expect(res.status).toBe(200);

      // The shutdown waits for the detached lookup, and for a sync if there were one.
      await gracefulShutdown();

      expect(rec.lookups).toEqual(["mt#9999"]);
      expect(rec.syncCalls).toHaveLength(0);
      expect(mcpRequests).toHaveLength(0);
    } finally {
      server.stop(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Tests: extractTaskIdFromBranch — relaxed regex (PR #1010 R1 NB)
// ---------------------------------------------------------------------------

describe("extractTaskIdFromBranch — branch-suffix variants", () => {
  test("matches plain task/mt-N", () => {
    expect(extractTaskIdFromBranch("task/mt-1614")).toBe("mt#1614");
    expect(extractTaskIdFromBranch("task/mt-1")).toBe("mt#1");
  });

  test("matches task/mt-N-suffix", () => {
    expect(extractTaskIdFromBranch("task/mt-1234-fixups")).toBe("mt#1234");
    expect(extractTaskIdFromBranch("task/mt-99-v2")).toBe("mt#99");
  });

  test("matches task/mt-N/suffix", () => {
    expect(extractTaskIdFromBranch("task/mt-1234/cleanup")).toBe("mt#1234");
    expect(extractTaskIdFromBranch("task/mt-77/round-3")).toBe("mt#77");
  });

  test("matches task/mt-N_suffix and task/mt-N.suffix", () => {
    expect(extractTaskIdFromBranch("task/mt-1234_v2")).toBe("mt#1234");
    expect(extractTaskIdFromBranch("task/mt-42.beta")).toBe("mt#42");
  });

  test("rejects non-task branches", () => {
    expect(extractTaskIdFromBranch("main")).toBeNull();
    expect(extractTaskIdFromBranch("feature/foo")).toBeNull();
    expect(extractTaskIdFromBranch("task/foo")).toBeNull();
    expect(extractTaskIdFromBranch("task/mt-")).toBeNull();
    expect(extractTaskIdFromBranch("task/mt-abc")).toBeNull();
  });

  test("rejects branches with adjoining digits (no separator)", () => {
    // task/mt-1234abc — no separator after digits, ambiguous, reject
    expect(extractTaskIdFromBranch("task/mt-1234abc")).toBeNull();
  });
});
