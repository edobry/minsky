/**
 * Unit tests for boot-recovery.ts (mt#2799 Layer 2).
 *
 * Strategy:
 *   - Stub DB: `.select().from().where().orderBy().limit()` resolves to an injected
 *     row array; `.update().set().where()` records each call's `.set()`
 *     payload so tests can assert the persisted outcome without decoding
 *     drizzle's `where()` condition objects.
 *   - Inject a fake `runReviewFn` per test to control the ReviewResult
 *     boot recovery reacts to (reviewed / skipped / concurrent_inflight /
 *     error / throw).
 *   - Dispatch is fire-and-forget inside recoverPendingReviews (matching
 *     production's detached shape), so tests await a microtask tick after
 *     the function returns before asserting on the update-call log.
 */

import { ReviewDrain } from "./review-drain";
import { describe, test, expect } from "bun:test";
import {
  HELD_REQUEST_ACTION,
  READY_FOR_REVIEW,
  type RecoverySkip,
  recoverySkipReason,
  isReviewTriggerEvent,
  type PullRequestLookup,
  type PullRequestSnapshot,
  recoverPendingReviews,
  loadBootRecoveryConfig,
  extractRecoveryTarget,
  eventAction,
  type BootRecoveryConfig,
  type RunReviewFn,
} from "./boot-recovery";
import type { ReviewResult } from "./review-worker";
import type { ReviewerConfig } from "./config";
import { webhookEventsTable, type WebhookEventRecord } from "./db/schemas/webhook-events-schema";
import { randomUUID } from "node:crypto";
// eslint-disable-next-line custom/no-real-fs-in-tests -- see the gated real-Postgres test below
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const BASE_CONFIG: ReviewerConfig = {
  appId: 1,
  privateKey: "",
  installationId: 1,
  webhookSecret: "secret",
  provider: "openai",
  providerApiKey: "sk-fake",
  providerModel: "gpt-5",
  tier2Enabled: false,
  mcpUrl: undefined,
  mcpToken: undefined,
  port: 0,
  logLevel: "info",
  modelTimeoutMs: 120_000,
  githubTimeoutMs: 30_000,
};

const ENABLED_CFG: BootRecoveryConfig = {
  enabled: true,
  maxAgeMs: 30 * 60_000,
  maxRows: 20,
};

function buildRow(overrides: Partial<WebhookEventRecord> = {}): WebhookEventRecord {
  return {
    id: "row-1",
    deliveryId: "delivery-1",
    eventType: "pull_request",
    headers: {},
    body: {
      action: "synchronize",
      pull_request: {
        number: 42,
        user: { login: "author" },
        head: { sha: "abc123" },
      },
      repository: { owner: { login: "edobry" }, name: "minsky" },
    },
    outcome: "reviewer_called",
    errorDetails: null,
    receivedAt: new Date(),
    processedAt: null,
    ...overrides,
  } as WebhookEventRecord;
}

/** Await a couple of microtask ticks so fire-and-forget dispatch settles. */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
}

// ---------------------------------------------------------------------------
// Stub DB
// ---------------------------------------------------------------------------

interface SetCall {
  payload: Record<string, unknown>;
}

function buildStubDb(rows: WebhookEventRecord[], opts: { selectThrows?: boolean } = {}) {
  const setCalls: SetCall[] = [];
  let capturedLimit: number | undefined;

  // As a database would: a query with a limit loses its end. One without a limit is the query for
  // the held requests, and after it the limited query is for the other rows.
  let heldAsked = false;
  const isHeld = (row: WebhookEventRecord) => eventAction(row) === HELD_REQUEST_ACTION;
  const answer = (result: () => WebhookEventRecord[]) =>
    opts.selectThrows
      ? Promise.reject(new Error("select failed (injected)"))
      : Promise.resolve(result());

  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: (n: number) => {
              capturedLimit = n;
              return answer(() => rows.filter((row) => !heldAsked || !isHeld(row)).slice(0, n));
            },
            then: (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => {
              heldAsked = true;
              return answer(() => rows.filter(isHeld)).then(resolve, reject);
            },
          }),
        }),
      }),
    }),
    update: () => ({
      set: (payload: Record<string, unknown>) => {
        setCalls.push({ payload });
        return {
          where: () => Promise.resolve([]),
        };
      },
    }),
  };

  return { db, setCalls, getCapturedLimit: () => capturedLimit };
}

// ---------------------------------------------------------------------------
// loadBootRecoveryConfig
// ---------------------------------------------------------------------------

const ENV_ENABLED = "REVIEWER_BOOT_RECOVERY_ENABLED";
const ENV_MAX_AGE_MS = "REVIEWER_BOOT_RECOVERY_MAX_AGE_MS";
const ENV_MAX_ROWS = "REVIEWER_BOOT_RECOVERY_MAX_ROWS";

describe("loadBootRecoveryConfig", () => {
  test("defaults to enabled=true with default maxAgeMs/maxRows when env unset", () => {
    const prevEnabled = process.env[ENV_ENABLED];
    const prevMaxAge = process.env[ENV_MAX_AGE_MS];
    const prevMaxRows = process.env[ENV_MAX_ROWS];
    delete process.env[ENV_ENABLED];
    delete process.env[ENV_MAX_AGE_MS];
    delete process.env[ENV_MAX_ROWS];

    try {
      const cfg = loadBootRecoveryConfig();
      expect(cfg.enabled).toBe(true);
      expect(cfg.maxAgeMs).toBe(60 * 60_000);
      expect(cfg.maxRows).toBe(20);
    } finally {
      if (prevEnabled !== undefined) process.env[ENV_ENABLED] = prevEnabled;
      if (prevMaxAge !== undefined) process.env[ENV_MAX_AGE_MS] = prevMaxAge;
      if (prevMaxRows !== undefined) process.env[ENV_MAX_ROWS] = prevMaxRows;
    }
  });

  test("REVIEWER_BOOT_RECOVERY_ENABLED=false disables recovery", () => {
    const prev = process.env[ENV_ENABLED];
    process.env[ENV_ENABLED] = "false";
    try {
      expect(loadBootRecoveryConfig().enabled).toBe(false);
    } finally {
      if (prev !== undefined) {
        process.env[ENV_ENABLED] = prev;
      } else {
        delete process.env[ENV_ENABLED];
      }
    }
  });
});

// ---------------------------------------------------------------------------
// extractRecoveryTarget
// ---------------------------------------------------------------------------

describe("extractRecoveryTarget", () => {
  test("extracts owner/repo/prNumber/headSha/prAuthorLogin from a well-formed row", () => {
    const target = extractRecoveryTarget(buildRow());
    expect(target).toEqual({
      owner: "edobry",
      repo: "minsky",
      prNumber: 42,
      headSha: "abc123",
      prAuthorLogin: "author",
    });
  });

  test("returns null when owner is missing", () => {
    const row = buildRow({
      body: {
        pull_request: { number: 1, head: { sha: "x" } },
        repository: { name: "minsky" },
      } as unknown as Record<string, unknown>,
    });
    expect(extractRecoveryTarget(row)).toBeNull();
  });

  test("returns null when headSha is missing", () => {
    const row = buildRow({
      body: {
        pull_request: { number: 1, user: { login: "a" } },
        repository: { owner: { login: "o" }, name: "r" },
      } as unknown as Record<string, unknown>,
    });
    expect(extractRecoveryTarget(row)).toBeNull();
  });

  test("defaults prAuthorLogin to 'unknown' when absent", () => {
    const row = buildRow({
      body: {
        pull_request: { number: 1, head: { sha: "x" } },
        repository: { owner: { login: "o" }, name: "r" },
      } as unknown as Record<string, unknown>,
    });
    const target = extractRecoveryTarget(row);
    expect(target?.prAuthorLogin).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------
// recoverPendingReviews
// ---------------------------------------------------------------------------

describe("recoverPendingReviews", () => {
  test("leaves a recovery candidate pending if shutdown began during selection", async () => {
    const { db, setCalls } = buildStubDb([buildRow({ deliveryId: "drain" })]);
    const work = new ReviewDrain();
    let calls = 0;
    const recovery = recoverPendingReviews(
      db as never,
      BASE_CONFIG,
      ENABLED_CFG,
      async () => {
        calls++;
        return { status: "reviewed", reason: "unexpected", tier: 3 };
      },
      {},
      undefined,
      { work }
    );
    await work.close(5000);
    expect((await recovery).dispatched).toBe(0);
    expect(calls).toBe(0);
    expect(setCalls).toHaveLength(0);
  });

  test("waits for a detached recovery review and its terminal outcome", async () => {
    const { db, setCalls } = buildStubDb([buildRow({ deliveryId: "active" })]);
    const work = new ReviewDrain();
    const active = Promise.withResolvers<ReviewResult>();
    const result = await recoverPendingReviews(
      db as never,
      BASE_CONFIG,
      ENABLED_CFG,
      () => active.promise,
      {},
      undefined,
      { work }
    );
    expect(result.dispatched).toBe(1);
    expect(work.inflightCount).toBe(1);
    const shutdown = work.close(5000);
    active.resolve({ status: "reviewed", reason: "ok", tier: 3 });
    expect(await shutdown).toBe("drained");
    expect(setCalls).toHaveLength(1);
  });

  test("disabled config: returns zero counts, never queries", async () => {
    let selectCalled = false;
    const db = {
      select: () => {
        selectCalled = true;
        return { from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }) };
      },
    };
    const runReviewFn: RunReviewFn = (async () => ({
      status: "reviewed",
      reason: "n/a",
      tier: 3,
    })) as unknown as RunReviewFn;

    const result = await recoverPendingReviews(
      db as never,
      BASE_CONFIG,
      { ...ENABLED_CFG, enabled: false },
      runReviewFn
    );

    expect(result).toEqual({ candidates: 0, dispatched: 0, malformed: 0 });
    expect(selectCalled).toBe(false);
  });

  test("no candidate rows: returns zero counts", async () => {
    const { db } = buildStubDb([]);
    const runReviewFn: RunReviewFn = (async () => ({
      status: "reviewed",
      reason: "n/a",
      tier: 3,
    })) as unknown as RunReviewFn;

    const result = await recoverPendingReviews(db as never, BASE_CONFIG, ENABLED_CFG, runReviewFn);
    expect(result).toEqual({ candidates: 0, dispatched: 0, malformed: 0 });
  });

  test("query error: returns zero counts, does not throw", async () => {
    const { db } = buildStubDb([], { selectThrows: true });
    const runReviewFn: RunReviewFn = (async () => ({
      status: "reviewed",
      reason: "n/a",
      tier: 3,
    })) as unknown as RunReviewFn;

    await expect(
      recoverPendingReviews(db as never, BASE_CONFIG, ENABLED_CFG, runReviewFn)
    ).resolves.toEqual({ candidates: 0, dispatched: 0, malformed: 0 });
  });

  test("passes maxRows through to the query's .limit() call", async () => {
    const { db, getCapturedLimit } = buildStubDb([]);
    const runReviewFn: RunReviewFn = (async () => ({
      status: "reviewed",
      reason: "n/a",
      tier: 3,
    })) as unknown as RunReviewFn;

    await recoverPendingReviews(
      db as never,
      BASE_CONFIG,
      { ...ENABLED_CFG, maxRows: 7 },
      runReviewFn
    );
    expect(getCapturedLimit()).toBe(7);
  });

  test("well-formed row: dispatches via runReviewFn with a recovered-<id> delivery id, persists review_submitted on success", async () => {
    const row = buildRow({ deliveryId: "orig-1" });
    const { db, setCalls } = buildStubDb([row]);

    const calls: Array<{
      owner: string;
      repo: string;
      prNumber: number;
      deliveryId: string;
      headSha: string;
    }> = [];
    const runReviewFn: RunReviewFn = async (
      _config,
      owner,
      repo,
      prNumber,
      _prAuthorLogin,
      deliveryId,
      headSha
    ) => {
      calls.push({
        owner,
        repo,
        prNumber,
        deliveryId: deliveryId ?? "unknown",
        headSha: headSha ?? "",
      });
      return { status: "reviewed", reason: "ok", tier: 3 } satisfies ReviewResult;
    };

    const result = await recoverPendingReviews(db as never, BASE_CONFIG, ENABLED_CFG, runReviewFn);

    expect(result).toEqual({ candidates: 1, dispatched: 1, malformed: 0 });
    expect(calls.length).toBe(1);
    expect(calls[0]?.deliveryId).toBe("recovered-orig-1");
    expect(calls[0]?.owner).toBe("edobry");
    expect(calls[0]?.repo).toBe("minsky");
    expect(calls[0]?.prNumber).toBe(42);
    expect(calls[0]?.headSha).toBe("abc123");

    await flush();
    expect(setCalls.length).toBe(1);
    expect(setCalls[0]?.payload["outcome"]).toBe("review_submitted");
  });

  test("malformed row (missing required fields): counted as malformed, never dispatched", async () => {
    const badRow = buildRow({
      deliveryId: "bad-1",
      body: {
        action: "synchronize",
        repository: { owner: { login: "o" }, name: "r" },
      } as unknown as Record<string, unknown>,
    });
    const { db, setCalls } = buildStubDb([badRow]);
    let dispatchedCount = 0;
    const runReviewFn: RunReviewFn = (async () => {
      dispatchedCount++;
      return { status: "reviewed", reason: "ok", tier: 3 } satisfies ReviewResult;
    }) as unknown as RunReviewFn;

    const result = await recoverPendingReviews(db as never, BASE_CONFIG, ENABLED_CFG, runReviewFn);
    expect(result).toEqual({ candidates: 1, dispatched: 0, malformed: 1 });
    expect(dispatchedCount).toBe(0);

    await flush();
    expect(setCalls.length).toBe(0);
  });

  test("concurrent_inflight skip: does NOT call updateOutcome (leaves the row for its real owner)", async () => {
    const row = buildRow({ deliveryId: "orig-2" });
    const { db, setCalls } = buildStubDb([row]);
    const runReviewFn: RunReviewFn = (async () =>
      ({
        status: "skipped",
        reason: "concurrent_inflight",
        tier: 3,
      }) satisfies ReviewResult) as unknown as RunReviewFn;

    const result = await recoverPendingReviews(db as never, BASE_CONFIG, ENABLED_CFG, runReviewFn);
    expect(result.dispatched).toBe(1);

    await flush();
    expect(setCalls.length).toBe(0);
  });

  test("review error status: persists failed_at_reviewer with error details", async () => {
    const row = buildRow({ deliveryId: "orig-3" });
    const { db, setCalls } = buildStubDb([row]);
    const runReviewFn: RunReviewFn = (async () =>
      ({
        status: "error",
        reason: "boom",
        tier: 3,
      }) satisfies ReviewResult) as unknown as RunReviewFn;

    await recoverPendingReviews(db as never, BASE_CONFIG, ENABLED_CFG, runReviewFn);
    await flush();

    expect(setCalls.length).toBe(1);
    expect(setCalls[0]?.payload["outcome"]).toBe("failed_at_reviewer");
    const errorDetails = setCalls[0]?.payload["errorDetails"] as Record<string, unknown>;
    expect(errorDetails["message"]).toBe("boom");
    expect(errorDetails["stage"]).toBe("boot_recovery");
  });

  test("runReviewFn throws: persists failed_at_reviewer, does not propagate", async () => {
    const row = buildRow({ deliveryId: "orig-4" });
    const { db, setCalls } = buildStubDb([row]);
    const runReviewFn: RunReviewFn = (async () => {
      throw new Error("network blew up");
    }) as unknown as RunReviewFn;

    await expect(
      recoverPendingReviews(db as never, BASE_CONFIG, ENABLED_CFG, runReviewFn)
    ).resolves.toEqual({ candidates: 1, dispatched: 1, malformed: 0 });

    await flush();
    expect(setCalls.length).toBe(1);
    expect(setCalls[0]?.payload["outcome"]).toBe("failed_at_reviewer");
    const errorDetails = setCalls[0]?.payload["errorDetails"] as Record<string, unknown>;
    expect(errorDetails["message"]).toBe("network blew up");
  });

  test("skipped (non-concurrent) status: persists skipped outcome", async () => {
    const row = buildRow({ deliveryId: "orig-5" });
    const { db, setCalls } = buildStubDb([row]);
    const runReviewFn: RunReviewFn = (async () =>
      ({
        status: "skipped",
        reason: "tier_routing_skip",
        tier: 3,
      }) satisfies ReviewResult) as unknown as RunReviewFn;

    await recoverPendingReviews(db as never, BASE_CONFIG, ENABLED_CFG, runReviewFn);
    await flush();

    expect(setCalls.length).toBe(1);
    expect(setCalls[0]?.payload["outcome"]).toBe("skipped");
  });
});

// ---------------------------------------------------------------------------
// Reviews that no longer need running
// ---------------------------------------------------------------------------

const RECEIVED = new Date("2026-12-16T17:00:00Z");
const BEFORE = new Date("2026-12-16T16:59:00Z");
const AFTER = new Date("2026-12-16T17:01:00Z");
const HEAD = "abc123";
const OPEN_UNREVIEWED: PullRequestSnapshot = {
  state: "open",
  draft: false,
  headSha: HEAD,
  lastOwnReviewAtHead: null,
};
const SKIPPED = "skipped";

function prRow(
  prNumber: number,
  action: string | undefined,
  overrides: Partial<WebhookEventRecord> = {}
): WebhookEventRecord {
  return buildRow({
    deliveryId: `delivery-${prNumber}-${action ?? "none"}`,
    receivedAt: RECEIVED,
    body: {
      ...(action === undefined ? {} : { action }),
      pull_request: { number: prNumber, user: { login: "author" }, head: { sha: HEAD } },
      repository: { owner: { login: "edobry" }, name: "minsky" },
    } as unknown as Record<string, unknown>,
    ...overrides,
  });
}

function recordingRunReview() {
  const reviewed: number[] = [];
  const fn = (async (_config: unknown, _owner: unknown, _repo: unknown, prNumber: number) => {
    reviewed.push(prNumber);
    return { status: "reviewed", reason: "ok", tier: 3 } satisfies ReviewResult;
  }) as unknown as RunReviewFn;
  return { fn, reviewed };
}

async function recover(
  rows: WebhookEventRecord[],
  lookup?: PullRequestLookup,
  config: ReviewerConfig = BASE_CONFIG
) {
  const { db, setCalls } = buildStubDb(rows);
  const run = recordingRunReview();
  const skips: RecoverySkip[] = [];
  const result = await recoverPendingReviews(
    db as never,
    config,
    ENABLED_CFG,
    run.fn,
    {},
    undefined,
    {
      ...(lookup ? { lookupPullRequest: lookup } : {}),
      onSkip: (skip) => skips.push(skip),
    }
  );
  await flush();
  return {
    result,
    skips,
    reviewed: run.reviewed,
    outcomes: setCalls.map((c) => c.payload["outcome"]),
  };
}

// A held request that is older than 25 pushes to other pull requests (mt#6029).
const HELD_PR = 900;

function heldBehindPushes(): WebhookEventRecord[] {
  const pushes = Array.from({ length: 25 }, (_, i) =>
    prRow(i + 1, "synchronize", { receivedAt: new Date(new Date().getTime() - i * 1000) })
  );
  const held = prRow(HELD_PR, HELD_REQUEST_ACTION, {
    receivedAt: new Date(new Date().getTime() - 60_000),
  });
  return [...pushes, held];
}

describe("recoverPendingReviews: the row limit", () => {
  test("never cuts off a held request", async () => {
    const { reviewed } = await recover(heldBehindPushes());
    expect(reviewed).toContain(HELD_PR);
    // The other rows are still limited.
    expect(reviewed).toHaveLength(ENABLED_CFG.maxRows + 1);
  });
});

// The same against a real Postgres, which alone says what the query selects. Gated like
// inflight-marker-conflict.testcontainer.integration.test.ts:
//   RUN_INTEGRATION_TESTS=1 RUN_TESTCONTAINER_TESTS=1
if (process.env.RUN_INTEGRATION_TESTS && process.env.RUN_TESTCONTAINER_TESTS) {
  const script = join(import.meta.dir, "../../../scripts/lib/throwaway-postgres.ts");
  const throwawayPostgres = (...args: string[]): string => {
    const run = Bun.spawnSync([process.execPath, script, ...args], {
      stdout: "pipe",
      stderr: "inherit",
      timeout: 120_000,
    });
    if (!run.success) throw new Error(`throwaway-postgres ${args[0]} exited ${run.exitCode}`);
    return run.stdout.toString().trim();
  };

  describe("recoverPendingReviews against real Postgres", () => {
    test("never cuts off a held request", async () => {
      const handleFile = join(tmpdir(), `boot-recovery-${randomUUID()}.json`);
      const port = throwawayPostgres("start", handleFile, "boot-recovery", "postgres");
      const client = postgres(`postgresql://postgres@127.0.0.1:${port}/postgres`, {
        max: 4,
        onnotice: () => {},
      });
      try {
        // The shipped table.
        const ddl = await Bun.file(
          join(import.meta.dir, "../migrations/pg/0001_webhook_events.sql")
        ).text();
        for (const statement of ddl.split("--> statement-breakpoint")) {
          if (statement.trim()) await client.unsafe(statement);
        }
        const db = drizzle(client);
        for (const { id: _id, ...row } of heldBehindPushes()) {
          await db.insert(webhookEventsTable).values(row);
        }
        const run = recordingRunReview();
        const result = await recoverPendingReviews(db as never, BASE_CONFIG, ENABLED_CFG, run.fn);
        await flush();

        expect(run.reviewed).toContain(HELD_PR);
        expect(run.reviewed).toHaveLength(ENABLED_CFG.maxRows + 1);
        expect(result.candidates).toBe(ENABLED_CFG.maxRows + 1);
      } finally {
        await client.end({ timeout: 5 });
        throwawayPostgres("stop", handleFile);
        await Bun.file(handleFile).delete();
      }
    }, 180_000);
  });
}

describe("isReviewTriggerEvent", () => {
  test("recognizes review triggers and excludes unrelated pull request actions", () => {
    for (const action of [
      "opened",
      "synchronize",
      "reopened",
      "ready_for_review",
      HELD_REQUEST_ACTION,
    ]) {
      expect(isReviewTriggerEvent(prRow(1, action))).toBe(true);
    }
    for (const action of [
      "labeled",
      "edited",
      "closed",
      "assigned",
      "converted_to_draft",
      "review_requested",
      undefined,
    ]) {
      expect(isReviewTriggerEvent(prRow(1, action))).toBe(false);
    }
  });
});

describe("recoverySkipReason", () => {
  const target = {
    owner: "edobry",
    repo: "minsky",
    prNumber: 7,
    prAuthorLogin: "a",
    headSha: HEAD,
  };

  test("an open pull request at the same head with no review is recovered", () => {
    expect(recoverySkipReason(target, RECEIVED, OPEN_UNREVIEWED)).toBeNull();
  });

  test("a merged or closed pull request is skipped", () => {
    expect(recoverySkipReason(target, RECEIVED, { ...OPEN_UNREVIEWED, state: "closed" })).toBe(
      "pr_closed"
    );
  });

  test("a pull request whose head has moved is skipped", () => {
    expect(recoverySkipReason(target, RECEIVED, { ...OPEN_UNREVIEWED, headSha: "def456" })).toBe(
      "head_superseded"
    );
  });

  test("a head reviewed after the event arrived is skipped", () => {
    expect(
      recoverySkipReason(target, RECEIVED, { ...OPEN_UNREVIEWED, lastOwnReviewAtHead: AFTER })
    ).toBe("already_reviewed");
  });

  test("a review dated before the event does not count as covering the head", () => {
    expect(
      recoverySkipReason(target, RECEIVED, { ...OPEN_UNREVIEWED, lastOwnReviewAtHead: BEFORE })
    ).toBeNull();
  });
});

describe("recoverPendingReviews: reviews that no longer need running", () => {
  test("label, edit and close events are never reviewed and are marked skipped", async () => {
    const { reviewed, outcomes } = await recover([
      prRow(1, "labeled"),
      prRow(2, "edited"),
      prRow(3, "closed"),
      prRow(4, undefined),
    ]);
    expect(reviewed).toEqual([]);
    expect(outcomes).toEqual([SKIPPED, SKIPPED, SKIPPED, SKIPPED]);
  });

  test("recovers readiness only if the same head is still ready for review", async () => {
    const { reviewed, skips } = await recover(
      [prRow(8, READY_FOR_REVIEW), prRow(9, READY_FOR_REVIEW)],
      async ({ prNumber }) => ({ ...OPEN_UNREVIEWED, draft: prNumber === 8 })
    );
    expect(reviewed).toEqual([9]);
    expect(skips).toMatchObject([{ prNumber: 8, reason: "pr_draft" }]);
  });

  test("leaves readiness pending if current draft status cannot be verified", async () => {
    const { reviewed, outcomes } = await recover([prRow(8, READY_FOR_REVIEW)], async () => {
      throw new Error("GitHub 502");
    });
    expect(reviewed).toEqual([]);
    expect(outcomes).toEqual([]);
  });

  test("a merged pull request is skipped; an open one is reviewed", async () => {
    const lookup: PullRequestLookup = async (target) =>
      target.prNumber === 10 ? { ...OPEN_UNREVIEWED, state: "closed" } : OPEN_UNREVIEWED;
    const { reviewed, outcomes, skips } = await recover(
      [prRow(10, "synchronize"), prRow(11, "synchronize")],
      lookup
    );
    expect(reviewed).toEqual([11]);
    expect(skips).toEqual([
      {
        deliveryId: "delivery-10-synchronize",
        reason: "pr_closed",
        action: "synchronize",
        prNumber: 10,
        headSha: HEAD,
      },
    ]);
    expect(outcomes).toContain(SKIPPED);
    expect(outcomes).toContain("review_submitted");
  });

  test("a moved head and an already-reviewed head are skipped", async () => {
    const lookup: PullRequestLookup = async (target) =>
      target.prNumber === 20
        ? { ...OPEN_UNREVIEWED, headSha: "newer" }
        : { ...OPEN_UNREVIEWED, lastOwnReviewAtHead: AFTER };
    const { reviewed, outcomes } = await recover(
      [prRow(20, "synchronize"), prRow(21, "opened")],
      lookup
    );
    expect(reviewed).toEqual([]);
    expect(outcomes).toEqual([SKIPPED, SKIPPED]);
  });

  test("several interrupted events for one pull request run one review and one lookup", async () => {
    const older = prRow(30, "opened", { deliveryId: "older", receivedAt: BEFORE });
    const newer = prRow(30, "synchronize", { deliveryId: "newer", receivedAt: AFTER });
    const lookups: number[] = [];
    const lookup: PullRequestLookup = async (target) => {
      lookups.push(target.prNumber);
      return OPEN_UNREVIEWED;
    };
    const { reviewed, skips } = await recover([older, newer], lookup);
    expect(reviewed).toEqual([30]);
    expect(lookups).toEqual([30]);
    expect(skips.map((skip) => [skip.deliveryId, skip.reason])).toEqual([
      ["older", "head_superseded"],
    ]);
  });

  test("events delivered out of order: the current head is reviewed, not the last to arrive", async () => {
    const CURRENT = "head-b";
    const currentHead = buildRow({
      deliveryId: "for-current-head",
      receivedAt: BEFORE,
      body: {
        action: "synchronize",
        pull_request: { number: 31, user: { login: "author" }, head: { sha: CURRENT } },
        repository: { owner: { login: "edobry" }, name: "minsky" },
      } as unknown as Record<string, unknown>,
    });
    const delayedOldHead = prRow(31, "synchronize", {
      deliveryId: "delayed-old-head",
      receivedAt: AFTER,
    });
    const seenHeads: string[] = [];
    const { db } = buildStubDb([currentHead, delayedOldHead]);
    const skips: RecoverySkip[] = [];
    const runReviewFn = (async (...args: unknown[]) => {
      seenHeads.push(String(args[6]));
      return { status: "reviewed", reason: "ok", tier: 3 } satisfies ReviewResult;
    }) as unknown as RunReviewFn;
    await recoverPendingReviews(db as never, BASE_CONFIG, ENABLED_CFG, runReviewFn, {}, undefined, {
      lookupPullRequest: async () => ({ ...OPEN_UNREVIEWED, headSha: CURRENT }),
      onSkip: (skip) => skips.push(skip),
    });
    await flush();
    expect(seenHeads).toEqual([CURRENT]);
    expect(skips.map((skip) => [skip.deliveryId, skip.reason])).toEqual([
      ["delayed-old-head", "head_superseded"],
    ]);
  });

  test("a lookup that never answers times out and the review is dispatched", async () => {
    const lookup: PullRequestLookup = (_target, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const { reviewed } = await recover([prRow(41, "synchronize")], lookup, {
      ...BASE_CONFIG,
      githubTimeoutMs: 20,
    });
    expect(reviewed).toEqual([41]);
  });

  test("one slow lookup does not hold back another pull request", async () => {
    const order: string[] = [];
    let releaseSlow: () => void = () => undefined;
    const lookup: PullRequestLookup = (target) =>
      target.prNumber === 42
        ? new Promise((resolve) => {
            releaseSlow = () => resolve(OPEN_UNREVIEWED);
          })
        : Promise.resolve(OPEN_UNREVIEWED);
    const { db } = buildStubDb([prRow(42, "synchronize"), prRow(43, "synchronize")]);
    const runReviewFn = (async (...args: unknown[]) => {
      order.push(`review-${String(args[3])}`);
      return { status: "reviewed", reason: "ok", tier: 3 } satisfies ReviewResult;
    }) as unknown as RunReviewFn;
    const done = recoverPendingReviews(
      db as never,
      BASE_CONFIG,
      ENABLED_CFG,
      runReviewFn,
      {},
      undefined,
      {
        lookupPullRequest: lookup,
      }
    );
    await flush();
    expect(order).toEqual(["review-43"]);
    releaseSlow();
    await done;
    await flush();
    expect(order).toEqual(["review-43", "review-42"]);
  });

  test("a failed lookup does not lose the review", async () => {
    const lookup: PullRequestLookup = async () => {
      throw new Error("GitHub 502");
    };
    const { reviewed } = await recover([prRow(40, "synchronize")], lookup);
    expect(reviewed).toEqual([40]);
  });

  test("without a lookup, a review-triggering event is dispatched as before", async () => {
    const { reviewed } = await recover([prRow(50, "reopened")]);
    expect(reviewed).toEqual([50]);
  });
});
