/**
 * Tests for server.ts webhook handler and graceful-shutdown behavior.
 *
 * Strategy:
 *   - Use createApp() with an injected runReviewFn stub and port: 0 (ephemeral)
 *     so tests never touch production config or port 3000.
 *   - Sign POST bodies with @octokit/webhooks-methods so verifyAndReceive
 *     passes — we exercise the real signature check, not a mock.
 *   - Assert 200 within ~1s when runReview is stubbed to a slow promise,
 *     proving the detach-and-respond design is working.
 *   - Test gracefulShutdown by calling it directly with inflight promises
 *     already in flight, verifying the structured log events fire in order.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { createOctokit } from "./github-client";
import { sign } from "@octokit/webhooks-methods";
import type { ReviewerConfig } from "./config";
import type { ReviewResult } from "./review-worker";
import { createApp, type RunReviewFn, type TerminalCheckRunPublication } from "./server";
import type { AlertSink } from "./alert-sink";
import { foldResponsesStream } from "./openai-responses-client";
import { buildCheckRunPayload } from "./check-run-publisher";
import { READY_FOR_REVIEW, recoverPendingReviews } from "./boot-recovery";

// ---------------------------------------------------------------------------
// Shared test fixtures
// ---------------------------------------------------------------------------

const WEBHOOK_SECRET = "test-secret-for-server-tests";

// Shared header constant to avoid magic-string duplication lint warnings.
const CONTENT_TYPE_JSON = "application/json";
const HEADER_DELIVERY = "x-github-delivery";
const HEADER_SIGNATURE = "x-hub-signature-256";
const HEADER_EVENT = "x-github-event";
const EVENT_DRAIN_START = "shutdown_drain_start";
const EVENT_DRAIN_COMPLETE = "shutdown_drain_complete";

const BASE_CONFIG: ReviewerConfig = {
  appId: 1,
  privateKey: "",
  installationId: 1,
  webhookSecret: WEBHOOK_SECRET,
  provider: "openai",
  providerApiKey: "sk-fake",
  providerModel: "gpt-5",
  tier2Enabled: false,
  mcpUrl: undefined,
  mcpToken: undefined,
  port: 0, // ephemeral — Bun will pick a random free port
  logLevel: "info",
  modelTimeoutMs: 120_000,
  githubTimeoutMs: 30_000,
};

const STUB_REVIEW_RESULT: ReviewResult = {
  status: "reviewed",
  reason: "stub review",
  tier: 3,
};

/** Build a minimal pull_request payload. */
function buildPRPayload(
  overrides: Partial<{ action: string; draft: boolean; prNumber: number }> = {}
): string {
  const { action = "opened", draft = false, prNumber = 42 } = overrides;
  return JSON.stringify({
    action,
    pull_request: {
      number: prNumber,
      user: { login: "author" },
      draft,
      head: { sha: "abc123" },
    },
    repository: {
      owner: { login: "edobry" },
      name: "minsky",
    },
  });
}

/** Sign a payload body and return the x-hub-signature-256 header value. */
async function signPayload(body: string): Promise<string> {
  return sign(WEBHOOK_SECRET, body);
}

/** Send a signed webhook POST to the given server base URL. */
async function sendWebhook(
  baseUrl: string,
  body: string,
  eventName = "pull_request"
): Promise<Response> {
  const signature = await signPayload(body);
  return fetch(`${baseUrl}/webhook`, {
    method: "POST",
    headers: {
      "content-type": CONTENT_TYPE_JSON,
      [HEADER_SIGNATURE]: signature,
      [HEADER_DELIVERY]: "delivery-001",
      [HEADER_EVENT]: eventName,
    },
    body,
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Capture lines written to process.stdout during a test.
 *
 * Winston's Console transport writes to process.stdout.write directly,
 * bypassing the standard `console` global. We intercept at the stream
 * level so the winston path is captured regardless of which logger API
 * the code under test uses.
 */
function captureConsoleLogs(): { logs: string[]; restore: () => void } {
  const logs: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);

  // process.stdout.write can be called with (string | Buffer, ...) — we only
  // care about the string form that winston produces.
  // Node's overloaded WriteStream.write signatures use `Error | undefined` for
  // the callback err parameter. We must match that exactly (not `Error | null`)
  // or TS rejects the assignment with TS2322 — see PR #1017 CI fix from mt#1255.
  process.stdout.write = (
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((err?: Error) => void),
    cb?: (err?: Error) => void
  ): boolean => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    // Winston emits one JSON object per line followed by "\n".
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed) logs.push(trimmed);
    }
    // Call the real write so other transports / the terminal still work.
    if (typeof encodingOrCb === "function") {
      return originalWrite(chunk, encodingOrCb);
    }
    if (cb !== undefined) {
      return originalWrite(chunk, encodingOrCb as BufferEncoding, cb);
    }
    if (encodingOrCb !== undefined) {
      return originalWrite(chunk, encodingOrCb as BufferEncoding);
    }
    return originalWrite(chunk);
  };

  return {
    logs,
    restore: () => {
      process.stdout.write = originalWrite;
    },
  };
}

/** Parse structured log lines and find the first matching event. */
function findLogEvent(logs: string[], eventName: string): Record<string, unknown> | null {
  for (const line of logs) {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed["event"] === eventName) return parsed;
    } catch {
      // not JSON — skip
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Webhook handler: returns 200 quickly
// ---------------------------------------------------------------------------

test("signed review submissions and dismissals reconcile the current PR head without a model run", async () => {
  const targets: unknown[] = [];
  const reviews: number[] = [];
  const { server } = createApp(
    BASE_CONFIG,
    async (_cfg, _owner, _repo, pr) => {
      reviews.push(pr);
      return STUB_REVIEW_RESULT;
    },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async (_client, _config, target) => {
      targets.push(target);
    }
  );
  const target = { owner: "edobry", repo: "minsky", baseBranch: "main", headSha: "a".repeat(40) };
  try {
    for (const action of ["submitted", "dismissed"]) {
      const body = JSON.stringify({
        action,
        repository: { owner: { login: target.owner }, name: target.repo },
        pull_request: {
          number: 42,
          base: { ref: target.baseBranch },
          head: { sha: target.headSha },
        },
        review: { commit_id: "b".repeat(40) },
      });
      const result = await sendWebhook(
        `http://localhost:${server.port}`,
        body,
        "pull_request_review"
      );
      expect(result.status).toBe(200);
    }
    expect(targets).toEqual([target, target]);
    expect(reviews).toEqual([]);
  } finally {
    server.stop(true);
  }
});

describe("webhook handler", () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  let reviewStarted: Promise<void>;
  let resolveReview: () => void;

  beforeEach(() => {
    // reviewStarted lets the test wait until runReview was actually called.
    reviewStarted = new Promise<void>((res) => {
      resolveReview = res;
    });

    // Slow runReview: signals reviewStarted immediately, then takes 5s to complete.
    const slowRunReview: RunReviewFn = async () => {
      resolveReview();
      // Simulate a review that takes a long time (will be drained by shutdown or
      // just left in-flight for the 200-immediately test).
      await new Promise<void>((res) => setTimeout(res, 5_000));
      return STUB_REVIEW_RESULT;
    };

    ({ server } = createApp(BASE_CONFIG, slowRunReview));
    baseUrl = `http://localhost:${server.port}`;
  });

  afterEach(async () => {
    // Stop the server; don't await full drain to keep tests fast.
    server.stop(true);
  });

  test("responds 200 immediately for pull_request.opened, before runReview finishes", async () => {
    const body = buildPRPayload();
    const startMs = performance.now();
    const res = await sendWebhook(baseUrl, body);
    const elapsedMs = performance.now() - startMs;

    expect(res.status).toBe(200);
    // The response should arrive long before the 5s slow runReview resolves.
    // We allow 2s headroom for CI latency.
    expect(elapsedMs).toBeLessThan(2_000);

    // Wait for the review to have been kicked off (resolveReview will be called)
    await reviewStarted;
  });

  async function deliverReadiness(draft: boolean, headSha = "abc123") {
    const reviews: Array<{ pr: number; sha?: string }> = [];
    const { server: reviewer } = createApp(
      BASE_CONFIG,
      async (_cfg, _owner, _repo, pr, _author, _id, sha) => {
        reviews.push({ pr, sha });
        return STUB_REVIEW_RESULT;
      },
      undefined,
      undefined,
      undefined,
      undefined,
      async () => ({ state: "open", draft, headSha })
    );
    try {
      const url = `http://localhost:${reviewer.port}`;
      const response = await sendWebhook(url, buildPRPayload({ action: READY_FOR_REVIEW }));
      expect(response.status).toBe(200);
      return reviews;
    } finally {
      reviewer.stop(true);
    }
  }

  test("reviews the existing head exactly once when a draft becomes ready without a push", async () => {
    expect(await deliverReadiness(false)).toEqual([{ pr: 42, sha: "abc123" }]);
  });

  test("ignores a delayed readiness event after conversion back to draft on the same head", async () => {
    expect(await deliverReadiness(true)).toEqual([]);
  });

  test("ignores a delayed readiness event for a superseded head", async () => {
    expect(await deliverReadiness(false, "def456")).toEqual([]);
  });

  test("responds 400 when signature header is absent", async () => {
    const body = buildPRPayload();
    const res = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "content-type": CONTENT_TYPE_JSON,
        [HEADER_DELIVERY]: "delivery-002",
        [HEADER_EVENT]: "pull_request",
      },
      body,
    });
    expect(res.status).toBe(400);
  });

  test("responds 401 when signature is invalid", async () => {
    const body = buildPRPayload();
    const res = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "content-type": CONTENT_TYPE_JSON,
        [HEADER_SIGNATURE]: "sha256=badbadbadbad",
        [HEADER_DELIVERY]: "delivery-003",
        [HEADER_EVENT]: "pull_request",
      },
      body,
    });
    expect(res.status).toBe(401);
  });

  test("skips draft PRs — returns 200 without scheduling a review", async () => {
    let reviewWasCalled = false;
    const checkRunReview: RunReviewFn = async () => {
      reviewWasCalled = true;
      return STUB_REVIEW_RESULT;
    };
    // Create a fresh app with a review-tracking stub.
    const { server: draftServer } = createApp(BASE_CONFIG, checkRunReview);
    const draftBase = `http://localhost:${draftServer.port}`;

    try {
      const body = buildPRPayload({ draft: true });
      const res = await sendWebhook(draftBase, body);
      expect(res.status).toBe(200);

      // Give the event loop a tick to confirm nothing was queued.
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(reviewWasCalled).toBe(false);
    } finally {
      draftServer.stop(true);
    }
  });

  test("missing x-github-delivery synthesizes a unique synthetic-<uuid> per request (R2 BLOCKING regression)", async () => {
    // R2 BLOCKING fix: when x-github-delivery is absent, the server previously
    // fell back to the literal "unknown". Combined with the DO NOTHING upsert
    // semantics from R1 BLOCKING #1, that collapsed every missing-header POST
    // into a single row — defeating the "persist every webhook" goal.
    // The fix synthesizes "synthetic-${crypto.randomUUID()}" per request.
    const { logs, restore } = captureConsoleLogs();

    try {
      const body = buildPRPayload();

      // Two POSTs without x-github-delivery; signature and event present so
      // the handler reaches the persistence path before any 400.
      const signature = await signPayload(body);
      await Promise.all([
        fetch(`${baseUrl}/webhook`, {
          method: "POST",
          headers: {
            "content-type": CONTENT_TYPE_JSON,
            [HEADER_SIGNATURE]: signature,
            [HEADER_EVENT]: "pull_request",
            // x-github-delivery deliberately omitted
          },
          body,
        }),
        fetch(`${baseUrl}/webhook`, {
          method: "POST",
          headers: {
            "content-type": CONTENT_TYPE_JSON,
            [HEADER_SIGNATURE]: signature,
            [HEADER_EVENT]: "pull_request",
            // x-github-delivery deliberately omitted
          },
          body,
        }),
      ]);

      // The server writes each line before it answers, so both are there now.
      // Collect every webhook_received log entry and inspect its delivery_id.
      const webhookReceivedEntries: string[] = [];
      for (const line of logs) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed["event"] === "webhook_received") {
            const id = parsed["delivery_id"];
            if (typeof id === "string") webhookReceivedEntries.push(id);
          }
        } catch {
          // not JSON — skip
        }
      }

      expect(webhookReceivedEntries.length).toBe(2);
      // Both delivery_ids must be synthetic (i.e., not "unknown" and not absent).
      expect(webhookReceivedEntries[0]).toMatch(/^synthetic-/);
      expect(webhookReceivedEntries[1]).toMatch(/^synthetic-/);
      // The two synthesized IDs must be distinct — uniqueness via crypto.randomUUID().
      // If they collide, the DO NOTHING upsert silently drops one row.
      expect(webhookReceivedEntries[0]).not.toBe(webhookReceivedEntries[1]);
    } finally {
      restore();
    }
  });

  test("/health returns inflightCount", async () => {
    const body = buildPRPayload();
    // Kick off a slow review so inflight > 0.
    const webhookPromise = sendWebhook(baseUrl, body);

    // Wait for reviewStarted before checking health, so the inflight count is >0.
    await reviewStarted;

    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as Record<string, unknown>;
    expect(typeof healthBody["inflightCount"]).toBe("number");
    expect((healthBody["inflightCount"] as number) >= 1).toBe(true);

    await webhookPromise;
  });

  test("/health reports which build is answering (mt#5327)", async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as Record<string, unknown>;
    expect(healthBody["service"]).toBe("minsky-reviewer");
    // The test runs inside a git checkout, so HEAD resolves to a full SHA.
    expect(healthBody["commit"]).toMatch(/^[0-9a-f]{40}$/);
    expect(Number.isNaN(Date.parse(String(healthBody["startedAt"])))).toBe(false);
    expect(typeof healthBody["host"]).toBe("string");
    expect((healthBody["host"] as string).length > 0).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Terminal check-run publication wiring (mt#4271, PR #3563 R1)
//
// The payload builder is unit-tested in check-run-publisher.test.ts. This
// covers the half those tests structurally cannot reach: whether the server's
// skip branch actually CALLS the publisher. A publisher that is never invoked
// produces exactly the `reviewerCheckRunState: "absent"` this change exists to
// end — with every payload test still green, which is why the reviewer flagged
// its absence as blocking rather than cosmetic.
//
// Drain rather than sleep: `gracefulShutdown()` awaits the in-flight review
// promise, and the injected publisher records synchronously before its first
// await, so the assertion is deterministic instead of timing-dependent.
// ---------------------------------------------------------------------------

describe("terminal check-run publication wiring (mt#4271)", () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  let shutdown: (() => Promise<void>) | undefined;
  let published: TerminalCheckRunPublication[];
  let baseUrl: string;

  let comments: string[];

  function startWithResult(result: ReviewResult | RunReviewFn): void {
    published = [];
    comments = [];
    const runReviewFn: RunReviewFn = typeof result === "function" ? result : async () => result;
    const app = createApp(
      BASE_CONFIG,
      runReviewFn,
      undefined,
      undefined,
      undefined,
      async (p) => {
        published.push(p);
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        writeStatusComment: async (_owner, _repo, _number, body) => {
          comments.push(body);
        },
      }
    );
    server = app.server;
    shutdown = app.gracefulShutdown;
    baseUrl = `http://localhost:${server.port}`;
  }

  afterEach(() => {
    server?.stop(true);
    server = undefined;
    shutdown = undefined;
  });

  // mt#6687: a failed stream appears in two GitHub surfaces.
  const overloadCode = "server_is_overloaded";
  const privateMarker = "synthetic-private-provider-detail";
  const overload = { code: overloadCode, message: privateMarker };
  const failed = { type: "response.failed", response: { error: overload } } as const;
  const message = `${overloadCode} ${privateMarker}`;
  const unrelated = { type: "error", code: "server_error", message } as const;
  const generic = "an internal error occurred";

  test.each([
    ["error", { type: "error", ...overload }, "OpenAI was overloaded"],
    ["response.failed", failed, "OpenAI was overloaded"],
    ["unrelated failure", unrelated, generic],
    ["timeout prefix", new Error(`timeout: ${privateMarker}`), generic],
    ["thrown string", `routing: ${privateMarker}`, generic],
  ] as const)("%s publishes only safe failure details", async (_, terminal, expected) => {
    startWithResult(async () => {
      if (terminal instanceof Error || typeof terminal === "string") throw terminal;
      foldResponsesStream([terminal], BASE_CONFIG.providerModel, 0);
      return STUB_REVIEW_RESULT;
    });

    const response = await sendWebhook(baseUrl, buildPRPayload());
    expect(response.status).toBe(200);
    await shutdown?.();
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ kind: "failure", headSha: "abc123", prNumber: 42 });
    const payload = buildCheckRunPayload({
      toolCalls: [],
      convergenceState: { roundNumber: null, blockingCount: 0 },
      failureSummary: published[0]?.detail,
    });
    expect(payload.conclusion).toBe("failure");
    // The pending and in-progress updates precede the single terminal status.
    expect(comments).toHaveLength(3);
    expect(comments[2]).toContain("Review failed");
    for (const visible of [payload.output.summary, ...comments]) {
      expect(visible).not.toContain(privateMarker);
    }
    expect(comments[2]).toContain(expected);
    expect(payload.output.summary).toContain(expected);
  });

  test("a DECLINED review publishes a skip check-run carrying the reason", async () => {
    startWithResult({ status: "skipped", reason: "concurrent_inflight", tier: 3 });

    const res = await sendWebhook(baseUrl, buildPRPayload({ prNumber: 4271 }));
    expect(res.status).toBe(200);
    await shutdown?.();

    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      kind: "skip",
      detail: "concurrent_inflight",
      prNumber: 4271,
      headSha: "abc123",
      owner: "edobry",
      repo: "minsky",
    });
  });

  test("a REVIEWED review publishes no terminal check-run — finalize owns that path", async () => {
    // The control for the test above: without it, a wiring that fired on every
    // outcome would pass the skip assertion while overwriting the real findings
    // conclusion on every successful review.
    startWithResult(STUB_REVIEW_RESULT);

    const res = await sendWebhook(baseUrl, buildPRPayload({ prNumber: 4272 }));
    expect(res.status).toBe(200);
    await shutdown?.();

    expect(published).toHaveLength(0);
  });
});

describe("gracefulShutdown", () => {
  test("a stalled review causes one explicit shutdown failure across repeated calls", async () => {
    const active = Promise.withResolvers<ReviewResult>();
    const { server, gracefulShutdown } = createApp(
      BASE_CONFIG,
      () => active.promise,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      5
    );
    try {
      const base = `http://localhost:${server.port}`;
      expect((await sendWebhook(base, buildPRPayload())).status).toBe(200);
      const stop = gracefulShutdown();
      expect(gracefulShutdown()).toBe(stop);
      await expect(stop).rejects.toThrow("Reviewer shutdown drain timed out");
    } finally {
      active.resolve(STUB_REVIEW_RESULT);
      server.stop(true);
    }
  });

  test("logs shutdown_drain_start with correct inflightCount, then shutdown_drain_complete", async () => {
    const { logs, restore } = captureConsoleLogs();

    try {
      // Use a blocking runReview to keep reviews in inflight during drain.
      let releaseReviews: () => void = () => {};
      const reviewsBlocked = new Promise<void>((res) => {
        releaseReviews = res;
      });

      let started = 0;
      const bothStarted = Promise.withResolvers<void>();
      const blockingRunReview: RunReviewFn = async () => {
        if (++started === 2) bothStarted.resolve();
        await reviewsBlocked;
        return STUB_REVIEW_RESULT;
      };

      const { server: blockServer, gracefulShutdown: blockShutdown } = createApp(
        BASE_CONFIG,
        blockingRunReview
      );
      const blockBase = `http://localhost:${blockServer.port}`;

      // Send two webhooks — both will be in inflight (blocked on reviewsBlocked).
      await Promise.all([
        sendWebhook(blockBase, buildPRPayload({ prNumber: 1 })),
        sendWebhook(blockBase, buildPRPayload({ prNumber: 2 })),
      ]);

      // Both reviews are running once runReview has been entered twice.
      await bothStarted.promise;

      // Start shutdown, then release reviews so drain completes.
      const shutdownPromise = blockShutdown();
      releaseReviews();
      await shutdownPromise;

      const drainStart = findLogEvent(logs, EVENT_DRAIN_START);
      const drainComplete = findLogEvent(logs, EVENT_DRAIN_COMPLETE);

      expect(drainStart).toBeTruthy();
      expect(drainComplete).toBeTruthy();

      // drain_start must appear before drain_complete in log order.
      const startIdx = logs.findIndex((l) => l.includes(EVENT_DRAIN_START));
      const completeIdx = logs.findIndex((l) => l.includes(EVENT_DRAIN_COMPLETE));
      expect(startIdx).toBeLessThan(completeIdx);

      expect((drainStart as Record<string, unknown>)["inflightCount"]).toBe(2);
    } finally {
      // Always restore stdout, even if an assertion above threw — otherwise
      // the patched write leaks into sibling tests and causes flake.
      restore();
    }
  });

  test("shutdown_drain_start carries inflightCount=0 when no reviews in flight", async () => {
    const { logs, restore } = captureConsoleLogs();

    try {
      const { gracefulShutdown } = createApp(BASE_CONFIG, async () => STUB_REVIEW_RESULT);
      await gracefulShutdown();

      const drainStart = findLogEvent(logs, EVENT_DRAIN_START);
      expect(drainStart).toBeTruthy();
      expect((drainStart as Record<string, unknown>)["inflightCount"]).toBe(0);
    } finally {
      restore();
    }
  });

  test("review errors do NOT prevent graceful shutdown from completing", async () => {
    const errorRunReview: RunReviewFn = async () => {
      throw new Error("simulated review failure");
    };

    const { server: errServer, gracefulShutdown } = createApp(BASE_CONFIG, errorRunReview);
    const errBase = `http://localhost:${errServer.port}`;

    // Kick off a review that will error.
    await sendWebhook(errBase, buildPRPayload());
    await new Promise<void>((r) => setTimeout(r, 20));

    // Shutdown must complete even though the review errored.
    await expect(gracefulShutdown()).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Drain gate (mt#2799 SC#2): /webhook rejects new work once draining starts.
// ---------------------------------------------------------------------------

describe("drain gate rejects new webhook work (mt#2799 SC#2)", () => {
  test("health stays busy until the accepted review's terminal write completes", async () => {
    const pending = Promise.withResolvers<void>();
    const { server, work, gracefulShutdown, inflightCount } = createApp(
      BASE_CONFIG,
      async () => STUB_REVIEW_RESULT
    );
    try {
      await work.review(async () => {
        work.follow(pending.promise);
      });
      const response = await fetch(`http://localhost:${server.port}/health`);
      const body = (await response.json()) as { inflightCount: number };
      expect(body.inflightCount).toBeGreaterThan(0);
      expect(inflightCount()).toBe(body.inflightCount);
    } finally {
      pending.resolve();
      await gracefulShutdown();
    }
    expect(inflightCount()).toBe(0);
  });

  test("a partially read webhook cannot hold a drain open or dispatch after verification", async () => {
    const body = buildPRPayload();
    const signature = await signPayload(body);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let reviews = 0;
    const { server, work, gracefulShutdown } = createApp(BASE_CONFIG, async () => {
      reviews++;
      return STUB_REVIEW_RESULT;
    });
    const request = new Request("http://localhost/webhook", {
      method: "POST",
      headers: { [HEADER_SIGNATURE]: signature, [HEADER_EVENT]: "pull_request" },
      body: new ReadableStream({
        async pull(controller) {
          started.resolve();
          await release.promise;
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        },
      }),
    });
    try {
      const delivery = server.fetch(request);
      await started.promise;
      expect(work.pending).toBe(0);
      const stop = gracefulShutdown();
      release.resolve();
      expect((await delivery).status).toBe(503);
      await stop;
      expect(reviews).toBe(0);
    } finally {
      release.resolve();
      server.stop(true);
    }
  });

  test("an unrelated alert request cannot consume the review shutdown budget", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sink: AlertSink = {
      notify: () => {
        entered.resolve();
        return release.promise;
      },
    };
    const { server, work, gracefulShutdown } = createApp(
      { ...BASE_CONFIG, mcpToken: "alert-only" },
      async () => STUB_REVIEW_RESULT,
      undefined,
      undefined,
      sink
    );
    const alert = fetch(`http://localhost:${server.port}/alert-test`, {
      method: "POST",
      headers: { authorization: "Bearer alert-only" },
    });
    try {
      await entered.promise;
      expect(work.pending).toBe(0);
    } finally {
      release.resolve();
      await alert;
      await gracefulShutdown();
    }
  });

  test("rejects authenticated retriggers and fails readiness throughout a single drain", async () => {
    const active = Promise.withResolvers<ReviewResult>();
    const token = "synthetic-mcp-token";
    const { server, gracefulShutdown } = createApp(
      { ...BASE_CONFIG, mcpToken: token },
      () => active.promise
    );
    const base = `http://localhost:${server.port}`;
    try {
      expect((await fetch(`${base}/ready`)).status).toBe(200);
      expect((await sendWebhook(base, buildPRPayload())).status).toBe(200);
      const shutdown = gracefulShutdown();
      expect(gracefulShutdown()).toBe(shutdown);
      const trigger = (bearer: string) =>
        fetch(`${base}/retrigger`, {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}` },
          // Reject before parsing, without a GitHub call even on a regression.
          body: "{}",
        });
      expect((await trigger("incorrect")).status).toBe(401);
      expect((await trigger(token)).status).toBe(503);
      expect((await fetch(`${base}/ready`)).status).toBe(503);
      expect((await fetch(`${base}/health`)).status).toBe(200);
      active.resolve(STUB_REVIEW_RESULT);
      await shutdown;
    } finally {
      active.resolve(STUB_REVIEW_RESULT);
      server.stop(true);
    }
  });

  test("drains a request admitted before its readiness lookup and the review it starts", async () => {
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const active = Promise.withResolvers<ReviewResult>();
    const { server, gracefulShutdown, inflightCount } = createApp(
      BASE_CONFIG,
      () => active.promise,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => {
        entered.resolve();
        await proceed.promise;
        return { state: "open", draft: false, headSha: "abc123" };
      }
    );
    try {
      const delivery = sendWebhook(
        `http://localhost:${server.port}`,
        buildPRPayload({ action: READY_FOR_REVIEW })
      );
      await entered.promise;
      let stopped = false;
      const shutdown = gracefulShutdown().then(() => {
        stopped = true;
      });
      proceed.resolve();
      expect((await delivery).status).toBe(200);
      expect(inflightCount()).toBe(1);
      expect(stopped).toBe(false);
      active.resolve(STUB_REVIEW_RESULT);
      await shutdown;
      expect(inflightCount()).toBe(0);
    } finally {
      proceed.resolve();
      active.resolve(STUB_REVIEW_RESULT);
      server.stop(true);
    }
  });

  test("returns 503 for /webhook once gracefulShutdown has begun draining, then completes after release", async () => {
    let releaseReviews: () => void = () => {};
    const reviewsBlocked = new Promise<void>((res) => {
      releaseReviews = res;
    });
    const blockingRunReview: RunReviewFn = async () => {
      await reviewsBlocked;
      return STUB_REVIEW_RESULT;
    };

    const { server, gracefulShutdown } = createApp(BASE_CONFIG, blockingRunReview);
    const baseUrl = `http://localhost:${server.port}`;

    try {
      // Kick off one review so there's real inflight work to drain.
      await sendWebhook(baseUrl, buildPRPayload({ prNumber: 1 }));
      await new Promise<void>((r) => setTimeout(r, 20));

      // Start shutdown — draining flips to true synchronously before the
      // first await inside gracefulShutdown, so the very next request sees it.
      const shutdownPromise = gracefulShutdown();

      const rejectedRes = await sendWebhook(baseUrl, buildPRPayload({ prNumber: 2 }));
      expect(rejectedRes.status).toBe(503);

      releaseReviews();
      await shutdownPromise;
    } finally {
      server.stop(true);
    }
  });

  test("/health still responds while draining (server stays up through the drain window)", async () => {
    let releaseReviews: () => void = () => {};
    const reviewsBlocked = new Promise<void>((res) => {
      releaseReviews = res;
    });
    const blockingRunReview: RunReviewFn = async () => {
      await reviewsBlocked;
      return STUB_REVIEW_RESULT;
    };

    const { server, gracefulShutdown } = createApp(BASE_CONFIG, blockingRunReview);
    const baseUrl = `http://localhost:${server.port}`;

    try {
      await sendWebhook(baseUrl, buildPRPayload());
      await new Promise<void>((r) => setTimeout(r, 20));

      const shutdownPromise = gracefulShutdown();

      const healthRes = await fetch(`${baseUrl}/health`);
      expect(healthRes.status).toBe(200);

      releaseReviews();
      await shutdownPromise;
    } finally {
      server.stop(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Pre-ACK webhook persistence (mt#2799 SC#3): the durable row must exist
// before the 200 ACK returns, not fire-and-forget.
// ---------------------------------------------------------------------------

describe("while a restart is due (mt#5914)", () => {
  test("a push is answered and recorded, and its review is left to the next process", async () => {
    const outcomes: string[] = [];
    const db = {
      insert: () => ({
        values: ({ outcome }: { outcome: string }) => ({
          onConflictDoNothing: async () => outcomes.push(outcome),
        }),
      }),
      update: () => ({
        set: ({ outcome }: { outcome: string }) => ({
          where: async () => outcomes.push(outcome),
        }),
      }),
    };
    const reviews: number[] = [];
    const { server, work } = createApp(
      BASE_CONFIG,
      async (_config, _owner, _repo, pr) => {
        reviews.push(pr);
        return STUB_REVIEW_RESULT;
      },
      db as unknown as Parameters<typeof createApp>[2]
    );
    const baseUrl = `http://localhost:${server.port}`;
    try {
      work.hold();
      const res = await sendWebhook(baseUrl, buildPRPayload({ prNumber: 7 }));

      expect(res.status).toBe(200);
      expect(reviews).toEqual([]);
      // Boot recovery reads the records that are still "received".
      expect(outcomes).toEqual(["received"]);
    } finally {
      server.stop(true);
    }
  });
});

describe("webhook storage and held requests", () => {
  const TOKEN = "synthetic-mcp-token";
  const LEFT = "review_left_to_next_process";

  /** An app, whose inserts fail for the delivery ids that `fails` picks. */
  function requestApp(fails: (deliveryId: string) => boolean, hold = false) {
    const stored: string[] = [];
    const reviews: number[] = [];
    const skipped: unknown[] = [];
    const statusTargets: number[] = [];
    const db = {
      insert: () => ({
        values: ({ deliveryId }: { deliveryId: string }) => ({
          onConflictDoNothing: async () => {
            if (fails(deliveryId)) throw new Error("insert failed (injected)");
            stored.push(deliveryId);
          },
        }),
      }),
      update: () => ({ set: () => ({ where: async () => {} }) }),
    };
    const github = {
      pulls: {
        get: async () => ({
          data: { state: "open", draft: false, user: { login: "a" }, head: { sha: "abc123" } },
        }),
      },
    };
    const app = createApp(
      { ...BASE_CONFIG, mcpToken: TOKEN },
      async (_config, _owner, _repo, pr) => {
        reviews.push(pr);
        return STUB_REVIEW_RESULT;
      },
      db as unknown as Parameters<typeof createApp>[2],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => github as unknown as Awaited<ReturnType<typeof createOctokit>>,
      undefined,
      {
        skipLogger: { info: (_message, fields) => skipped.push(fields) },
        writeStatusComment: async (_owner, _repo, number) => {
          statusTargets.push(number);
        },
      }
    );
    if (hold) app.work.hold();
    const base = `http://localhost:${app.server.port}`;
    const retrigger = () =>
      fetch(`${base}/retrigger`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ pr: 7, owner: "edobry", repo: "minsky" }),
      });
    const push = () => sendWebhook(base, buildPRPayload({ prNumber: 7 }));
    return { ...app, base, skipped, statusTargets, retrigger, push, stored, reviews };
  }

  const COMMENT_EVENT = "issue_comment";
  const issue = { id: 123, number: 7, state: "open" };
  const comment = { id: 456, body: "hello", author_association: "OWNER" };
  const repository = { owner: { login: "edobry" }, name: "minsky" };
  const pr = { ...issue, pull_request: { url: "https://example.org/pulls/7" } };

  function commentBody(target: unknown, body = comment.body, action = "created") {
    return JSON.stringify({ action, issue: target, comment: { ...comment, body }, repository });
  }

  for (const action of ["created", "edited", "deleted"]) {
    test(`acknowledges and logs a ${action} issue comment without storing it`, async () => {
      const app = requestApp(() => false);
      try {
        const body = commentBody(issue, "/review", action);
        const res = await sendWebhook(app.base, body, COMMENT_EVENT);
        expect(res.status).toBe(200);
        expect(app.stored).toEqual([]);
        expect(app.reviews).toEqual([]);
        expect(app.statusTargets).toEqual([]);
        expect(app.skipped).toEqual([{ event: "webhook_skipped_issue_comment" }]);
      } finally {
        app.server.stop(true);
      }
    });
  }

  test("rejects a bad signature before counting an issue comment", async () => {
    const app = requestApp(() => false);
    try {
      const res = await fetch(`${app.base}/webhook`, {
        method: "POST",
        headers: { [HEADER_EVENT]: COMMENT_EVENT, [HEADER_SIGNATURE]: await signPayload("other") },
        body: commentBody(issue),
      });
      expect(res.status).toBe(401);
      expect(app.skipped).toEqual([]);
      expect(app.stored).toEqual([]);
    } finally {
      app.server.stop(true);
    }
  });

  for (const [name, overrides] of [
    ["a PR", { issue: pr }],
    ["a missing issue number", { issue: { id: issue.id } }],
    ["a fractional issue number", { issue: { ...issue, number: 1.5 } }],
    ["an invalid issue id", { issue: { ...issue, id: 0 } }],
    ["an ambiguous marker", { issue: { ...issue, pull_request: null } }],
    ["an empty repository", { repository: {} }],
    ["a missing owner", { repository: { name: repository.name } }],
    ["a blank login", { repository: { ...repository, owner: { login: " " } } }],
    ["a non-string login", { repository: { ...repository, owner: { login: 1 } } }],
    ["a blank name", { repository: { ...repository, name: " " } }],
    ["a missing comment id", { comment: { body: comment.body } }],
    ["a string comment id", { comment: { ...comment, id: "456" } }],
    ["a missing body", { comment: { id: comment.id } }],
    ["a blank body", { comment: { ...comment, body: " " } }],
  ] as const) {
    test(`keeps the comment receipt for ${name}`, async () => {
      const app = requestApp(() => false);
      try {
        const base = { action: "created", issue, comment, repository };
        const body = JSON.stringify({ ...base, ...overrides });
        const res = await sendWebhook(app.base, body, COMMENT_EVENT);
        expect(res.status).toBe(200);
        expect(app.stored).toEqual(["delivery-001"]);
        expect(app.skipped).toEqual([]);
      } finally {
        app.server.stop(true);
      }
    });
  }

  test("stores a PR /review and its recovery request and starts the review", async () => {
    const app = requestApp(() => false);
    try {
      const res = await sendWebhook(app.base, commentBody(pr, "/review"), COMMENT_EVENT);
      expect(res.status).toBe(200);
      expect(app.stored).toEqual(["delivery-001", "held-delivery-001"]);
      await app.work.close(app.drainTimeoutMs);
      expect(app.reviews).toEqual([issue.number]);
      // Pending, in progress and completed all update the PR that received /review.
      expect(app.statusTargets).toEqual([issue.number, issue.number, issue.number]);
    } finally {
      app.server.stop(true);
    }
  });

  async function run(
    fails: (deliveryId: string) => boolean,
    send: "retrigger" | "push"
  ): Promise<{ status: number; reviews: number[]; stored: string[]; left: boolean }> {
    const app = requestApp(fails, true);
    const { logs, restore } = captureConsoleLogs();
    try {
      const { status } = await app[send]();
      return {
        status,
        reviews: app.reviews,
        stored: app.stored,
        left: findLogEvent(logs, LEFT) !== null,
      };
    } finally {
      restore();
      app.server.stop(true);
    }
  }

  test("a stored /retrigger is left to the next process", async () => {
    const result = await run(() => false, "retrigger");
    expect(result).toMatchObject({ status: 200, reviews: [], left: true });
    expect(result.stored).toHaveLength(1);
  });

  test("a /retrigger that was not stored is reviewed by this process", async () => {
    const result = await run(() => true, "retrigger");
    expect(result).toMatchObject({ status: 200, reviews: [7], stored: [], left: false });
  });

  test("a push whose webhook record failed gets a record of its own", async () => {
    const result = await run((id) => !id.startsWith("held-"), "push");
    expect(result).toMatchObject({ status: 200, reviews: [], left: true });
    expect(result.stored).toEqual(["held-delivery-001"]);
  });

  test("a push that cannot be stored at all is reviewed by this process", async () => {
    const result = await run(() => true, "push");
    expect(result).toMatchObject({ status: 200, reviews: [7], stored: [], left: false });
  });
});

describe("stopAfterReviews (mt#5914)", () => {
  /** An app whose reviews run until `finish()`, with a drain of 5 ms. */
  function blockedApp(stopLimitMs: number | undefined) {
    const active = Promise.withResolvers<ReviewResult>();
    const reviews: number[] = [];
    const db = {
      insert: () => ({ values: () => ({ onConflictDoNothing: async () => {} }) }),
      update: () => ({ set: () => ({ where: async () => {} }) }),
    };
    const app = createApp(
      BASE_CONFIG,
      (_config, _owner, _repo, pr) => {
        reviews.push(pr);
        return active.promise;
      },
      db as unknown as Parameters<typeof createApp>[2],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      5,
      undefined,
      stopLimitMs
    );
    const base = `http://localhost:${app.server.port}`;
    const push = async (prNumber: number) =>
      (await sendWebhook(base, buildPRPayload({ prNumber }))).status;
    const health = async () =>
      (await (await fetch(`${base}/health`)).json()) as {
        onHold: boolean;
        stopLimitSeconds: number;
      };
    return { ...app, push, health, reviews, finish: () => active.resolve(STUB_REVIEW_RESULT) };
  }

  test("a running review finishes, and a push meanwhile is accepted but not started", async () => {
    const app = blockedApp(10_000);
    try {
      expect(await app.push(1)).toBe(200);
      expect(await app.health()).toMatchObject({ onHold: false, stopLimitSeconds: 10 });
      let stopped = false;
      const stop = app.stopAfterReviews().then(() => {
        stopped = true;
      });
      expect(await app.push(2)).toBe(200);
      expect(await app.health()).toMatchObject({ onHold: true });
      await Bun.sleep(150);
      expect(stopped).toBe(false);

      app.finish();
      await stop;
      expect(app.reviews).toEqual([1]);
    } finally {
      app.finish();
      app.server.stop(true);
    }
  });

  test("a review that outlasts the limit is cut off", async () => {
    const app = blockedApp(50);
    try {
      expect(await app.push(1)).toBe(200);
      await expect(app.stopAfterReviews()).rejects.toThrow("Reviewer shutdown drain timed out");
    } finally {
      app.finish();
      app.server.stop(true);
    }
  });

  test("gracefulShutdown ends the wait", async () => {
    const app = blockedApp(60_000);
    try {
      expect(await app.push(1)).toBe(200);
      const stop = app.stopAfterReviews();
      stop.catch(() => {});
      await expect(app.gracefulShutdown()).rejects.toThrow("drain timed out");
      await expect(stop).rejects.toThrow("drain timed out");
    } finally {
      app.finish();
      app.server.stop(true);
    }
  });

  test("without a limit there is the drain and nothing before it", async () => {
    const app = blockedApp(undefined);
    try {
      expect(await app.push(1)).toBe(200);
      expect(await app.health()).toMatchObject({ stopLimitSeconds: 0.005 });
      const stop = app.stopAfterReviews();
      expect(app.work.closed).toBe(true);
      await expect(stop).rejects.toThrow("drain timed out");
    } finally {
      app.finish();
      app.server.stop(true);
    }
  });

  test("a limit shorter than the drain shortens the drain", () => {
    const app = blockedApp(2);
    try {
      expect(app.drainTimeoutMs).toBe(2);
    } finally {
      app.finish();
      app.server.stop(true);
    }
  });
});

describe("pre-ACK webhook persistence (mt#2799 SC#3)", () => {
  test("leaves a signed readiness delivery recoverable when the GitHub lookup fails", async () => {
    const outcomes: string[] = [];
    const db = {
      insert: () => ({
        values: ({ outcome }: { outcome: string }) => ({
          onConflictDoNothing: async () => outcomes.push(outcome),
        }),
      }),
      update: () => ({
        set: ({ outcome }: { outcome: string }) => ({
          where: async () => outcomes.push(outcome),
        }),
      }),
    };
    let reviews = 0;
    const { server } = createApp(
      BASE_CONFIG,
      async () => {
        reviews++;
        return STUB_REVIEW_RESULT;
      },
      db as unknown as Parameters<typeof createApp>[2],
      undefined,
      undefined,
      undefined,
      async () => {
        throw new Error("GitHub 502");
      }
    );
    try {
      const res = await sendWebhook(
        `http://localhost:${server.port}`,
        buildPRPayload({ action: READY_FOR_REVIEW })
      );
      expect(outcomes).toEqual(["received"]);
      expect(reviews).toBe(0);
      expect(res.status).toBe(503);
    } finally {
      server.stop(true);
    }
  });

  test("recordWebhookReceipt is AWAITED before the 200 response returns", async () => {
    let insertSettled = false;

    // Delay the fake insert's resolution so a fire-and-forget regression
    // (the pre-mt#2799 behavior) would return 200 BEFORE insertSettled
    // flips to true — making this a meaningful regression test rather than
    // one that passes regardless of await-vs-void.
    const fakeDb = {
      insert: () => ({
        values: () => ({
          onConflictDoNothing: () =>
            new Promise((resolve) => {
              setTimeout(() => {
                insertSettled = true;
                resolve(undefined);
              }, 20);
            }),
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => Promise.resolve([]),
        }),
      }),
    };

    const { server } = createApp(
      BASE_CONFIG,
      async () => STUB_REVIEW_RESULT,
      fakeDb as unknown as Parameters<typeof createApp>[2]
    );
    const baseUrl = `http://localhost:${server.port}`;

    try {
      const res = await sendWebhook(baseUrl, buildPRPayload());
      expect(res.status).toBe(200);
      expect(insertSettled).toBe(true);
    } finally {
      server.stop(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Verify-before-persist ordering (mt#2799 PR #1990 R1): an unauthenticated
// webhook must never produce a durable row, because any row is now a
// boot-recovery candidate. Covers both rejection paths that precede
// persistence: invalid signature (401) and missing signature/event headers
// (400).
// ---------------------------------------------------------------------------

describe("verify-before-persist ordering (mt#2799 PR #1990 R1)", () => {
  test("invalid signature -> 401, NO row persisted, and boot recovery finds nothing", async () => {
    // A shared in-memory row array: the fake `insert` pushes into it, the
    // fake `select...limit` returns whatever's in it. This lets the SAME
    // fake db back both the server's webhook handler and a direct
    // recoverPendingReviews call, proving the full chain: no row persisted
    // by the server => boot recovery (reading the same store) finds nothing.
    const rows: unknown[] = [];
    const fakeDb = {
      insert: () => ({
        values: (v: unknown) => {
          rows.push(v);
          return { onConflictDoNothing: () => Promise.resolve(undefined) };
        },
      }),
      update: () => ({ set: () => ({ where: () => Promise.resolve([]) }) }),
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({ limit: () => Promise.resolve(rows) }),
          }),
        }),
      }),
    };

    const { server } = createApp(
      BASE_CONFIG,
      async () => STUB_REVIEW_RESULT,
      fakeDb as unknown as Parameters<typeof createApp>[2]
    );
    const baseUrl = `http://localhost:${server.port}`;

    try {
      const body = buildPRPayload();
      const res = await fetch(`${baseUrl}/webhook`, {
        method: "POST",
        headers: {
          "content-type": CONTENT_TYPE_JSON,
          [HEADER_SIGNATURE]: `sha256=${"0".repeat(64)}`,
          [HEADER_DELIVERY]: "delivery-unauth-1",
          [HEADER_EVENT]: "pull_request",
        },
        body,
      });

      expect(res.status).toBe(401);
      expect(rows.length).toBe(0);

      const recoveryResult = await recoverPendingReviews(
        fakeDb as never,
        BASE_CONFIG,
        { enabled: true, maxAgeMs: 30 * 60_000, maxRows: 20 },
        async () => STUB_REVIEW_RESULT
      );
      expect(recoveryResult).toEqual({ candidates: 0, dispatched: 0, malformed: 0 });
    } finally {
      server.stop(true);
    }
  });

  test("missing signature/event headers -> 400, NO row persisted", async () => {
    let insertCalled = false;
    const fakeDb = {
      insert: () => {
        insertCalled = true;
        return { values: () => ({ onConflictDoNothing: () => Promise.resolve(undefined) }) };
      },
      update: () => ({ set: () => ({ where: () => Promise.resolve([]) }) }),
    };

    const { server } = createApp(
      BASE_CONFIG,
      async () => STUB_REVIEW_RESULT,
      fakeDb as unknown as Parameters<typeof createApp>[2]
    );
    const baseUrl = `http://localhost:${server.port}`;

    try {
      const body = buildPRPayload();
      const res = await fetch(`${baseUrl}/webhook`, {
        method: "POST",
        headers: {
          "content-type": CONTENT_TYPE_JSON,
          [HEADER_DELIVERY]: "delivery-missing-1",
          [HEADER_EVENT]: "pull_request",
          // x-hub-signature-256 deliberately omitted
        },
        body,
      });

      expect(res.status).toBe(400);
      expect(insertCalled).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("valid signature -> 200 AND a row IS persisted (control case — proves the fix doesn't block legitimate webhooks)", async () => {
    let insertCalled = false;
    const fakeDb = {
      insert: () => {
        insertCalled = true;
        return { values: () => ({ onConflictDoNothing: () => Promise.resolve(undefined) }) };
      },
      update: () => ({ set: () => ({ where: () => Promise.resolve([]) }) }),
    };

    const { server } = createApp(
      BASE_CONFIG,
      async () => STUB_REVIEW_RESULT,
      fakeDb as unknown as Parameters<typeof createApp>[2]
    );
    const baseUrl = `http://localhost:${server.port}`;

    try {
      const res = await sendWebhook(baseUrl, buildPRPayload());
      expect(res.status).toBe(200);
      expect(insertCalled).toBe(true);
    } finally {
      server.stop(true);
    }
  });
});

// ---------------------------------------------------------------------------
// /retrigger auth (mt#2346): authenticated by the MCP auth token (cfg.mcpToken,
// from MINSKY_MCP_AUTH_TOKEN), NOT the webhook HMAC secret.
// ---------------------------------------------------------------------------

describe("/retrigger auth (mt#2346)", () => {
  const MCP_TOKEN = "test-mcp-auth-token";
  const CONFIG_WITH_MCP_TOKEN: ReviewerConfig = { ...BASE_CONFIG, mcpToken: MCP_TOKEN };

  // runReview is never reached by these auth-focused tests: they either fail
  // auth, or pass auth and fail body validation before any dispatch.
  const noopRunReview: RunReviewFn = async () => STUB_REVIEW_RESULT;

  async function postRetrigger(
    baseUrl: string,
    auth: string | undefined,
    body: unknown
  ): Promise<Response> {
    return fetch(`${baseUrl}/retrigger`, {
      method: "POST",
      headers: {
        "content-type": CONTENT_TYPE_JSON,
        ...(auth !== undefined ? { authorization: auth } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  test("accepts the MCP auth token — passes auth, reaches body validation (400, not 401)", async () => {
    const { server } = createApp(CONFIG_WITH_MCP_TOKEN, noopRunReview);
    try {
      // Correct token but an invalid (empty) body: a 400 — rather than 401 —
      // proves the request got PAST the auth gate to body validation.
      const res = await postRetrigger(`http://localhost:${server.port}`, `Bearer ${MCP_TOKEN}`, {});
      expect(res.status).toBe(400);
    } finally {
      server.stop(true);
    }
  });

  test("rejects the webhook HMAC secret — no longer valid retrigger auth (SC: secret is webhook-only)", async () => {
    const { server } = createApp(CONFIG_WITH_MCP_TOKEN, noopRunReview);
    try {
      const res = await postRetrigger(
        `http://localhost:${server.port}`,
        `Bearer ${CONFIG_WITH_MCP_TOKEN.webhookSecret}`,
        { pr: 1, owner: "o", repo: "r" }
      );
      expect(res.status).toBe(401);
    } finally {
      server.stop(true);
    }
  });

  test("rejects a missing Authorization header with 401", async () => {
    const { server } = createApp(CONFIG_WITH_MCP_TOKEN, noopRunReview);
    try {
      const res = await postRetrigger(`http://localhost:${server.port}`, undefined, {
        pr: 1,
        owner: "o",
        repo: "r",
      });
      expect(res.status).toBe(401);
    } finally {
      server.stop(true);
    }
  });

  test("returns 503 when MINSKY_MCP_AUTH_TOKEN is unset on the service (fail closed)", async () => {
    // BASE_CONFIG has mcpToken: undefined.
    const { server } = createApp(BASE_CONFIG, noopRunReview);
    try {
      const res = await postRetrigger(`http://localhost:${server.port}`, `Bearer anything`, {
        pr: 1,
        owner: "o",
        repo: "r",
      });
      expect(res.status).toBe(503);
    } finally {
      server.stop(true);
    }
  });

  // A locally supervised reviewer gets only this token (mt#5786).
  describe("with a retrigger token and no MCP token", () => {
    const RETRIGGER_TOKEN = "test-retrigger-token";
    const CONFIG: ReviewerConfig = { ...BASE_CONFIG, retriggerToken: RETRIGGER_TOKEN };

    test("accepts the retrigger token (400 from body validation, not 503)", async () => {
      const { server } = createApp(CONFIG, noopRunReview);
      try {
        const res = await postRetrigger(
          `http://localhost:${server.port}`,
          `Bearer ${RETRIGGER_TOKEN}`,
          {}
        );
        expect(res.status).toBe(400);
      } finally {
        server.stop(true);
      }
    });

    test("rejects a wrong token with 401", async () => {
      const { server } = createApp(CONFIG, noopRunReview);
      try {
        const res = await postRetrigger(`http://localhost:${server.port}`, "Bearer wrong", {
          pr: 1,
          owner: "o",
          repo: "r",
        });
        expect(res.status).toBe(401);
      } finally {
        server.stop(true);
      }
    });

    test("leaves /alert-test switched off", async () => {
      const { server } = createApp(CONFIG, noopRunReview, undefined, undefined, null);
      try {
        const res = await fetch(`http://localhost:${server.port}/alert-test`, {
          method: "POST",
          headers: { authorization: `Bearer ${RETRIGGER_TOKEN}` },
        });
        expect(res.status).toBe(503);
        expect(((await res.json()) as { error: string }).error).toBe(
          "alert-test auth not configured"
        );
      } finally {
        server.stop(true);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// /alert-test (mt#2451): on-demand test send through the deployed alert sink.
// Same bearer auth as /retrigger (cfg.mcpToken). Mirrors the /retrigger tests.
// ---------------------------------------------------------------------------

describe("/alert-test (mt#2451)", () => {
  const MCP_TOKEN = "test-mcp-auth-token";
  const CONFIG_WITH_MCP_TOKEN: ReviewerConfig = { ...BASE_CONFIG, mcpToken: MCP_TOKEN };
  const noopRunReview: RunReviewFn = async () => STUB_REVIEW_RESULT;

  type RecordingSink = AlertSink & {
    calls: Array<{ severity: string; title: string; body: string }>;
  };

  /** Fake AlertSink that records each notify() call. */
  function makeFakeSink(): RecordingSink {
    const calls: Array<{ severity: string; title: string; body: string }> = [];
    return {
      calls,
      async notify(severity, title, body) {
        calls.push({ severity, title, body });
      },
    };
  }

  async function postAlertTest(baseUrl: string, auth: string | undefined): Promise<Response> {
    return fetch(`${baseUrl}/alert-test`, {
      method: "POST",
      headers: { ...(auth !== undefined ? { authorization: auth } : {}) },
    });
  }

  test("returns 503 when MINSKY_MCP_AUTH_TOKEN is unset (fail closed)", async () => {
    // BASE_CONFIG has mcpToken: undefined.
    const { server } = createApp(BASE_CONFIG, noopRunReview);
    try {
      const res = await postAlertTest(`http://localhost:${server.port}`, "Bearer anything");
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("alert-test auth not configured");
    } finally {
      server.stop(true);
    }
  });

  test("rejects a missing Authorization header with 401", async () => {
    const { server } = createApp(
      CONFIG_WITH_MCP_TOKEN,
      noopRunReview,
      undefined,
      undefined,
      makeFakeSink()
    );
    try {
      const res = await postAlertTest(`http://localhost:${server.port}`, undefined);
      expect(res.status).toBe(401);
    } finally {
      server.stop(true);
    }
  });

  test("rejects a wrong bearer token with 401", async () => {
    const { server } = createApp(
      CONFIG_WITH_MCP_TOKEN,
      noopRunReview,
      undefined,
      undefined,
      makeFakeSink()
    );
    try {
      const res = await postAlertTest(`http://localhost:${server.port}`, "Bearer wrong-token");
      expect(res.status).toBe(401);
    } finally {
      server.stop(true);
    }
  });

  test("returns 503 with an actionable message when authed but no sink is configured", async () => {
    // Inject null to represent ALERT_SINK_TYPE unset/off.
    const { server } = createApp(CONFIG_WITH_MCP_TOKEN, noopRunReview, undefined, undefined, null);
    try {
      const res = await postAlertTest(`http://localhost:${server.port}`, `Bearer ${MCP_TOKEN}`);
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: string; hint?: string };
      expect(body.error).toBe("no alert sink configured");
      expect(body.hint).toContain("ALERT_SINK_TYPE");
    } finally {
      server.stop(true);
    }
  });

  test("authed + sink configured → 200 and sends an info-severity message through the PROVIDED sink instance", async () => {
    // Injecting the sink exercises the same code path server-main uses: it
    // builds one sink at start and passes that single instance to createApp.
    // Asserting on `fake.calls` proves the route used the PROVIDED instance
    // (not a freshly-built one). The undefined→build-fresh fallback is a
    // separate path, only hit when no instance is passed (e.g. minimal tests).
    const fake = makeFakeSink();
    const { server } = createApp(CONFIG_WITH_MCP_TOKEN, noopRunReview, undefined, undefined, fake);
    try {
      const res = await postAlertTest(`http://localhost:${server.port}`, `Bearer ${MCP_TOKEN}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; deliveryAttempted: boolean };
      expect(body.ok).toBe(true);
      expect(body.deliveryAttempted).toBe(true);
      // The send path was actually invoked on the injected (shared) sink.
      expect(fake.calls.length).toBe(1);
      expect(fake.calls[0]?.severity).toBe("info");
      expect(fake.calls[0]?.title).toContain("alert test");
    } finally {
      server.stop(true);
    }
  });

  test("a throwing sink yields 503 (never 500) and does not echo the raw error", async () => {
    // AlertSink is contracted fail-open; a throw is a contract violation. The
    // probe must stay resilient (no 500) and must not leak the error body,
    // which could carry credentials (mt#2463 redaction lesson).
    const secretLeak = "boom postgres://user:pw@host/db";
    const throwingSink: AlertSink = {
      async notify() {
        throw new Error(secretLeak);
      },
    };
    const { server } = createApp(
      CONFIG_WITH_MCP_TOKEN,
      noopRunReview,
      undefined,
      undefined,
      throwingSink
    );
    try {
      const res = await postAlertTest(`http://localhost:${server.port}`, `Bearer ${MCP_TOKEN}`);
      expect(res.status).toBe(503);
      const raw = await res.text();
      expect(raw).toContain("alert sink threw");
      expect(raw).not.toContain("pw@host");
    } finally {
      server.stop(true);
    }
  });
});

// ---------------------------------------------------------------------------
// inflightCount: the idle signal the staleness exit waits on. It must be the
// same number /health reports, because the tray's restart gate reads that one
// and the two must agree on what "idle" means.
// ---------------------------------------------------------------------------

describe("createApp inflightCount", () => {
  test("is 0 at rest, counts a review in flight like /health does, and returns to 0", async () => {
    let releaseReviews: () => void = () => {};
    const reviewsBlocked = new Promise<void>((res) => {
      releaseReviews = res;
    });
    const reviewStarted = Promise.withResolvers<void>();
    const blockingRunReview: RunReviewFn = async () => {
      reviewStarted.resolve();
      await reviewsBlocked;
      return STUB_REVIEW_RESULT;
    };

    const { server, gracefulShutdown, inflightCount } = createApp(BASE_CONFIG, blockingRunReview);
    const baseUrl = `http://localhost:${server.port}`;

    try {
      expect(inflightCount()).toBe(0);

      await sendWebhook(baseUrl, buildPRPayload({ prNumber: 1 }));
      await reviewStarted.promise;
      expect(inflightCount()).toBe(1);

      const health = (await (await fetch(`${baseUrl}/health`)).json()) as Record<string, unknown>;
      expect(health["inflightCount"]).toBe(inflightCount());

      releaseReviews();
      await gracefulShutdown();
      expect(inflightCount()).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});

test("/health reports what is holding a restart, only while something is (mt#5830)", async () => {
  const app = createApp(BASE_CONFIG, async () => STUB_REVIEW_RESULT);
  const health = async () =>
    (await (await fetch(`http://localhost:${app.server.port}/health`)).json()) as {
      restartWait?: unknown;
    };
  const wait = { waitsFor: "running-work", waitedSeconds: 3, maxWaitSeconds: 2080 } as const;
  try {
    expect(await health()).not.toHaveProperty("restartWait");
    app.reportRestartWait(() => wait);
    expect((await health()).restartWait).toEqual(wait);
  } finally {
    app.server.stop(true);
  }
});
