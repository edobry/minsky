/**
 * End-to-end behavioral tests for confirmed diff-too-large routing, head-checked
 * notices, circuit persistence, and sweeper alert ownership (mt#4955).
 *
 * All dependencies are synthetic and injected (no live GitHub, DB, or LLM).
 */

import { describe, expect, test, mock } from "bun:test";
import crypto from "node:crypto";
import type { Octokit } from "@octokit/rest";
import type { ReviewerConfig } from "./config";
import type { ReviewerDb } from "./db/client";
import type { AskEmitter, AskEmitOutcome, CircuitBreakerAlertContext } from "./ask-emitter";
import type { AlertSink } from "./alert-sink";
import { createApp, type TerminalCheckRunPublication } from "./server";
import { runReview } from "./review-worker";
import { recoverPendingReviews } from "./boot-recovery";
import { runSweep, type SweeperConfig, type SweeperDeps } from "./sweeper";
import { UnavailableDiffError } from "./diff-reconstruction";
import { MAX_FILES_FETCHED, fetchPullRequestContext } from "./github-client";
import { publicFailureReason } from "./status-comment";
import {
  DIFF_TOO_LARGE_ERROR_CLASS,
  submissionFailureKey,
  type OpenCircuit,
} from "./submission-failure-tracker";
import { REVIEW_STOPPED_MARKER } from "./failed-review";
import { buildCheckRunPayload } from "./check-run-publisher";
import { ReviewDrain } from "./review-drain";
import {
  shouldWriteSizeSkippedNotice,
  updateSizeSkippedStatusCommentSafe,
} from "./diff-too-large-notice";
import { alertReviewFailure, recordReviewFailure, SUPPRESSION_WINDOW_MS } from "./failure-alert";
import { submissionFailuresTable } from "./db/schemas/submission-failures-schema";
import { webhookEventsTable, type WebhookEventRecord } from "./db/schemas/webhook-events-schema";

const SECRET = "test-webhook-secret-mt4955";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const HEAD_C = "c".repeat(40);
const REVIEWER_LOGIN = "minsky-reviewer[bot]";
const REVIEW_SKIPPED_PREFIX = "Review skipped —";
const RETRY_FOOTER = "- `/review` — request a fresh review";

const BASE_CONFIG: ReviewerConfig = {
  appId: 12345,
  privateKey: "unused-in-tests",
  installationId: 67890,
  webhookSecret: SECRET,
  port: 0,
  provider: "openai",
  providerApiKey: "test-key",
  providerModel: "gpt-5",
  tier2Enabled: true,
  mcpUrl: undefined,
  mcpToken: undefined,
  logLevel: "error",
  githubTimeoutMs: 5_000,
  modelTimeoutMs: 5_000,
};

const SWEEPER_CFG: SweeperConfig = {
  enabled: true,
  intervalMs: 600_000,
  owner: "edobry",
  repo: "minsky",
  ownerDefaulted: false,
  repoDefaulted: false,
  bootCatchupEnabled: false,
};

function signWebhook(body: string): string {
  return `sha256=${crypto.createHmac("sha256", SECRET).update(body).digest("hex")}`;
}

async function sendSignedPrWebhook(baseUrl: string, prNumber: number, headSha: string) {
  const payload = JSON.stringify({
    action: "synchronize",
    pull_request: {
      number: prNumber,
      draft: false,
      user: { login: "minsky-ai[bot]" },
      head: { sha: headSha, ref: "task/mt-4955" },
      base: { ref: "main", sha: "0".repeat(40) },
    },
    repository: {
      full_name: "edobry/minsky",
      owner: { login: "edobry" },
      name: "minsky",
    },
  });
  return fetch(`${baseUrl}/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "pull_request",
      "x-github-delivery": `del-${crypto.randomUUID()}`,
      "x-hub-signature-256": signWebhook(payload),
    },
    body: payload,
  });
}

function tooLarge406(): Error {
  const err = new Error(
    'Sorry, the diff exceeded the maximum number of files (300).: {"resource":"PullRequest","field":"diff","code":"too_large"}'
  ) as Error & { status: number; response: unknown };
  err.status = 406;
  err.response = {
    data: { errors: [{ resource: "PullRequest", field: "diff", code: "too_large" }] },
  };
  return err;
}

/** In-memory fake DB recording submission-failure upserts and webhook outcomes. */
function createRecordingDb(initialCircuits: OpenCircuit[] = [], rejectCircuitWrite = false) {
  const circuits = new Map<string, OpenCircuit>();
  const reads = { webhookHistory: 0 };
  for (const c of initialCircuits) {
    circuits.set(submissionFailureKey("edobry", "minsky", c.prNumber, c.headSha), c);
  }
  const executedSql: Array<{ sqlText: string; params: unknown[] }> = [];
  const outcomes: Array<{ deliveryId?: string; outcome?: string }> = [];

  const db = {
    execute: (query: { queryChunks?: unknown[] }) => {
      const chunks: string[] = [];
      const params: unknown[] = [];
      for (const chunk of query.queryChunks ?? []) {
        if (chunk && typeof chunk === "object" && "value" in chunk) {
          chunks.push(String((chunk as { value: unknown }).value));
        } else {
          params.push(chunk);
        }
      }
      const sqlText = chunks.join("");
      executedSql.push({ sqlText, params });
      if (sqlText.includes("INSERT INTO reviewer_submission_failures")) {
        if (rejectCircuitWrite) return Promise.reject(new Error("circuit write rejected"));
        const [owner, repo, prNumber, headSha, errorClass, lastStatus, lastMessage, initialOpen] =
          params as [string, string, number, string, string, number | null, string, boolean];
        const key = submissionFailureKey(owner, repo, prNumber, headSha);
        const existing = circuits.get(key);
        const nextCount = (existing?.consecutiveCount ?? 0) + 1;
        circuits.set(key, {
          id: existing?.id ?? `circuit-${prNumber}-${headSha.slice(0, 6)}`,
          prNumber,
          headSha,
          errorClass,
          lastStatus,
          lastMessage,
          consecutiveCount: nextCount,
          alerted: existing?.alerted ?? false,
        });
        void initialOpen;
      } else if (sqlText.includes("UPDATE reviewer_submission_failures SET alerted = true")) {
        const [id] = params as [string];
        for (const c of circuits.values()) {
          if (c.id === id) c.alerted = true;
        }
      }
      return Promise.resolve([]);
    },
    insert: () => ({
      values: () => ({
        onConflictDoNothing: () => Promise.resolve([]),
      }),
    }),
    update: () => ({
      set: (vals: { outcome?: string }) => ({
        where: () => {
          outcomes.push({ outcome: vals.outcome });
          return Promise.resolve([]);
        },
      }),
    }),
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          if (table === webhookEventsTable) reads.webhookHistory++;
          const rows =
            table === submissionFailuresTable
              ? [...circuits.values()].map((c) => ({
                  ...c,
                  owner: "edobry",
                  repo: "minsky",
                  circuitOpen: true,
                }))
              : [];
          return Object.assign(Promise.resolve(rows), {
            limit: () => Promise.resolve(rows.slice(0, 1)),
            orderBy: () => Promise.resolve(rows),
          });
        },
      }),
    }),
  } as unknown as ReviewerDb;

  return { db, circuits, executedSql, outcomes, reads };
}

function makeOverCapOctokit(headSha: string, listError?: Error): Octokit {
  const overCapFiles = Array.from({ length: MAX_FILES_FETCHED + 1 }, (_, i) => ({
    filename: `src/f-${i}.ts`,
    status: "modified",
    additions: 1,
    deletions: 0,
    patch: "@@ -1,1 +1,2 @@\n a\n+b",
  }));
  return {
    request: mock(async () => {
      throw tooLarge406();
    }),
    paginate: mock(async () => {
      if (listError) throw listError;
      return overCapFiles;
    }),
    rest: {
      pulls: {
        listFiles: mock(async () => ({ data: [] })),
        get: mock(async () => ({
          data: {
            number: 42,
            state: "open",
            draft: false,
            title: "Huge PR",
            body: "<!-- minsky:tier=2 -->",
            changed_files: MAX_FILES_FETCHED + 1,
            head: {
              ref: "task/mt-4955",
              sha: headSha,
              repo: { owner: { login: "edobry" }, name: "minsky" },
            },
            base: { ref: "main", sha: "0".repeat(40) },
          },
        })),
      },
    },
  } as unknown as Octokit;
}

describe("shouldWriteSizeSkippedNotice (head-recheck guard)", () => {
  test("a draft or unverifiable PR never gets a PR-wide size notice", async () => {
    const comments: string[] = [];
    const notice = {
      owner: "edobry",
      repo: "minsky",
      prNumber: 42,
      examinedHeadSha: HEAD_B,
      timeoutMs: 1_000,
      writeComment: async (_o: string, _r: string, _n: number, body: string) => {
        comments.push(body);
      },
    };
    await updateSizeSkippedStatusCommentSafe(notice);
    await updateSizeSkippedStatusCommentSafe({
      ...notice,
      lookupSnapshot: async () => ({
        state: "open",
        draft: true,
        headSha: HEAD_B,
        lastOwnReviewAtHead: null,
      }),
    });
    await updateSizeSkippedStatusCommentSafe({
      ...notice,
      lookupSnapshot: async () => {
        throw new Error("snapshot unavailable");
      },
    });
    expect(comments).toEqual([]);
  });

  test("allows write only when PR is open, on examinedHeadSha, and not yet reviewed", () => {
    expect(
      shouldWriteSizeSkippedNotice(
        { state: "open", draft: false, headSha: HEAD_B, lastOwnReviewAtHead: null },
        HEAD_B
      )
    ).toEqual({ write: true });

    expect(
      shouldWriteSizeSkippedNotice(
        { state: "open", draft: false, headSha: HEAD_C, lastOwnReviewAtHead: null },
        HEAD_B
      )
    ).toEqual({ write: false, reason: "head_superseded" });

    expect(
      shouldWriteSizeSkippedNotice(
        { state: "open", draft: false, headSha: HEAD_B, lastOwnReviewAtHead: new Date() },
        HEAD_B
      )
    ).toEqual({ write: false, reason: "already_reviewed" });

    expect(
      shouldWriteSizeSkippedNotice(
        { state: "closed", draft: false, headSha: HEAD_B, lastOwnReviewAtHead: null },
        HEAD_B
      )
    ).toEqual({ write: false, reason: "pr_closed" });
  });
});

describe("Webhook entry path — size refusal vs failed listing control (AT1 & AT2)", () => {
  test("AT1: confirmed size refusal renders skipped comment (no /review), persists circuit on examined head B, publishes blocking failure check on B, and keeps late in-progress from overwriting", async () => {
    const { db, circuits } = createRecordingDb();
    const comments: string[] = [];
    const checks: TerminalCheckRunPublication[] = [];
    let releaseInProgress!: () => void;
    const inProgressGate = new Promise<void>((resolve) => {
      releaseInProgress = resolve;
    });

    const octokit = makeOverCapOctokit(HEAD_B);
    const app = createApp(
      BASE_CONFIG,
      (cfg, owner, repo, pr, author, deliveryId, headSha, deps) =>
        runReview(cfg, owner, repo, pr, author, deliveryId, headSha, {
          ...deps,
          octokitFactory: async () => octokit,
        }),
      db,
      undefined,
      undefined,
      async (p) => {
        checks.push(p);
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        lookupPullRequest: async () => ({
          state: "open",
          draft: false,
          headSha: HEAD_B,
          lastOwnReviewAtHead: null,
        }),
        writeStatusComment: async (_o, _r, _pr, body) => {
          if (body.includes("Review in progress")) {
            await inProgressGate;
          }
          comments.push(body);
        },
      }
    );

    try {
      const res = await sendSignedPrWebhook(`http://localhost:${app.server.port}`, 42, HEAD_A);
      expect(res.status).toBe(200);
      // Release the slow in-progress write after runReview has started/thrown.
      releaseInProgress();
      await app.gracefulShutdown();

      // Final comment is skipped (NOT Review failed) and carries NO /review retry footer.
      const finalComment = comments.at(-1) ?? "";
      expect(finalComment).toContain(REVIEW_SKIPPED_PREFIX);
      expect(finalComment).toContain(UnavailableDiffError.advice);
      expect(finalComment).not.toContain(RETRY_FOOTER);
      expect(finalComment).not.toContain("Review failed");

      // Blocking failure check targets authoritative examined head B, not stale delivery head A.
      expect(checks).toHaveLength(1);
      const firstCheck = checks[0];
      expect(firstCheck).toMatchObject({ kind: "failure", prNumber: 42, headSha: HEAD_B });
      const checkPayload = buildCheckRunPayload({
        toolCalls: [],
        convergenceState: { roundNumber: null, blockingCount: 0 },
        failureSummary: firstCheck?.detail,
      });
      expect(checkPayload.conclusion).toBe("failure");

      // Circuit row persisted under examined head B (not stale A).
      expect(circuits.has(submissionFailureKey("edobry", "minsky", 42, HEAD_B))).toBe(true);
      expect(circuits.has(submissionFailureKey("edobry", "minsky", 42, HEAD_A))).toBe(false);
    } finally {
      app.server.stop(true);
    }
  });

  test("AT2 (control): failed file listing paired with 406 renders Review failed WITH /review footer and does NOT open size circuit", async () => {
    const { db, circuits } = createRecordingDb();
    const comments: string[] = [];
    const list503 = Object.assign(new Error("Service Unavailable"), { status: 503 });
    const octokit = makeOverCapOctokit(HEAD_B, list503);

    const app = createApp(
      BASE_CONFIG,
      (cfg, owner, repo, pr, author, deliveryId, headSha, deps) =>
        runReview(cfg, owner, repo, pr, author, deliveryId, headSha, {
          ...deps,
          octokitFactory: async () => octokit,
        }),
      db,
      undefined,
      undefined,
      async () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        writeStatusComment: async (_o, _r, _pr, body) => {
          comments.push(body);
        },
      }
    );

    try {
      const res = await sendSignedPrWebhook(`http://localhost:${app.server.port}`, 42, HEAD_A);
      expect(res.status).toBe(200);
      await app.gracefulShutdown();

      const finalComment = comments.at(-1) ?? "";
      expect(finalComment).toContain("Review failed —");
      expect(finalComment).toContain(RETRY_FOOTER);
      expect(circuits.size).toBe(0);
    } finally {
      app.server.stop(true);
    }
  });

  test("concurrent push to head C prevents stale head B skipped notice from overwriting status comment", async () => {
    const comments: string[] = [];
    const app = createApp(
      BASE_CONFIG,
      async () => {
        throw new UnavailableDiffError("over cap", HEAD_B);
      },
      undefined,
      undefined,
      undefined,
      async () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        lookupPullRequest: async () => ({
          state: "open",
          draft: false,
          headSha: HEAD_C,
          lastOwnReviewAtHead: null,
        }),
        writeStatusComment: async (_o, _r, _pr, body) => {
          comments.push(body);
        },
      }
    );

    try {
      const res = await sendSignedPrWebhook(`http://localhost:${app.server.port}`, 42, HEAD_A);
      expect(res.status).toBe(200);
      await app.gracefulShutdown();

      expect(comments.some((c) => c.includes(REVIEW_SKIPPED_PREFIX))).toBe(false);
    } finally {
      app.server.stop(true);
    }
  });
});

describe("Boot recovery entry path — size refusal & alert suppression", () => {
  test("posts head-checked skipped comment + failure check on examined head B, suppresses duplicate failure-alert when circuit persisted", async () => {
    const { db } = createRecordingDb([
      {
        id: "c-boot",
        prNumber: 42,
        headSha: HEAD_B,
        errorClass: DIFF_TOO_LARGE_ERROR_CLASS,
        lastStatus: 406,
        lastMessage: UnavailableDiffError.advice,
        consecutiveCount: 1,
        alerted: false,
      },
    ]);
    const row: WebhookEventRecord = {
      id: "row-1",
      deliveryId: "orig-del-1",
      eventType: "pull_request",
      outcome: "reviewer_called",
      receivedAt: new Date(),
      processedAt: null,
      headers: {},
      body: {
        action: "synchronize",
        pull_request: {
          number: 42,
          user: { login: "minsky-ai[bot]" },
          head: { sha: HEAD_A },
        },
        repository: { owner: { login: "edobry" }, name: "minsky", full_name: "edobry/minsky" },
      },
      errorDetails: null,
    };

    // Custom db returning our interrupted row for boot-recovery's query while keeping
    // circuit lookup returning the persisted diff_too_large row for HEAD_B.
    let selectCall = 0;
    const bootDb = {
      ...db,
      select: () => ({
        from: () => ({
          where: () => {
            selectCall++;
            if (selectCall === 1) {
              // held query
              return { orderBy: () => Promise.resolve([]) };
            }
            if (selectCall === 2) {
              // others query
              return { orderBy: () => ({ limit: () => Promise.resolve([row]) }) };
            }
            // isOwnedByCircuitBreaker query
            return {
              limit: () =>
                Promise.resolve([{ errorClass: DIFF_TOO_LARGE_ERROR_CLASS, circuitOpen: true }]),
            };
          },
        }),
      }),
    } as unknown as ReviewerDb;

    const emittedReviewAlerts: unknown[] = [];
    const emitter: AskEmitter = {
      emitCircuitBreakerAlert: async () => "created",
      emitOperatorIncidentAlert: async () => "created",
      emitReviewFailureAlert: async (ctx) => {
        emittedReviewAlerts.push(ctx);
        return "created";
      },
    };
    const comments: string[] = [];
    const checks: TerminalCheckRunPublication[] = [];
    const work = new ReviewDrain();

    let lookupCount = 0;
    await recoverPendingReviews(
      bootDb,
      BASE_CONFIG,
      { enabled: true, maxAgeMs: 3_600_000, maxRows: 20 },
      async () => {
        throw new UnavailableDiffError("over cap", HEAD_B);
      },
      {},
      emitter,
      {
        work,
        lookupPullRequest: async () => {
          lookupCount++;
          // First call is recovery snapshot (matches HEAD_A); second call is head recheck (HEAD_B).
          return {
            state: "open",
            draft: false,
            headSha: lookupCount === 1 ? HEAD_A : HEAD_B,
            lastOwnReviewAtHead: null,
          };
        },
        writeStatusComment: async (_o, _r, _pr, body) => {
          comments.push(body);
        },
        publishTerminalCheckRun: async (p) => {
          checks.push(p);
        },
      }
    );
    await work.close(5_000);

    expect(emittedReviewAlerts).toHaveLength(0);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain(REVIEW_SKIPPED_PREFIX);
    expect(comments[0]).not.toContain(RETRY_FOOTER);
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ kind: "failure", prNumber: 42, headSha: HEAD_B });
  });

  test("failure-alert falls back to emitting when circuit row was not persisted", async () => {
    const { db } = createRecordingDb([]);
    const emitted: unknown[] = [];
    const emitter: AskEmitter = {
      emitCircuitBreakerAlert: async () => "created",
      emitOperatorIncidentAlert: async () => "created",
      emitReviewFailureAlert: async (ctx) => {
        emitted.push(ctx);
        return "created";
      },
    };
    const outcome = await recordReviewFailure(
      db,
      {
        owner: "edobry",
        repo: "minsky",
        prNumber: 42,
        headSha: HEAD_B,
        deliveryId: "del-fallback",
        stage: "reviewer",
        message: new UnavailableDiffError("over cap", HEAD_B).message,
      },
      { askEmitter: emitter }
    );
    expect(outcome).toBe("emitted");
    expect(emitted).toHaveLength(1);
  });
});

describe("Sweeper entry path — suppression, new HEAD eligibility, and single alert ownership (AT3 & AT4)", () => {
  function makeSweeperOctokit(prHeadSha: string, issueCreateCalls?: unknown[]): Octokit {
    return {
      paginate: mock(async (fn: unknown) => {
        if (fn === listPullsSentinel) {
          return [
            {
              number: 42,
              draft: false,
              body: "<!-- minsky:tier=2 -->",
              user: { login: "minsky-ai[bot]" },
              head: { sha: prHeadSha },
            },
          ];
        }
        // listReviews
        return [];
      }),
      rest: {
        pulls: {
          list: listPullsSentinel,
          listReviews: mock(async () => ({ data: [] })),
          get: mock(async () => ({
            data: {
              number: 42,
              state: "open",
              draft: false,
              head: { sha: prHeadSha },
            },
          })),
        },
        issues: {
          listComments: mock(async () => ({ data: [] })),
          createComment: mock(async (args: unknown) => {
            issueCreateCalls?.push(args);
            return { data: { id: 99 } };
          }),
          updateComment: mock(async () => ({ data: { id: 99 } })),
        },
      },
    } as unknown as Octokit;
  }

  const listPullsSentinel = () => Promise.resolve({ data: [] });

  test("AT3 & AT4: sweeper-first refusal opens circuit, suppresses next sweep for HEAD B, emits one size Ask + aligned sink (no generic review-stopped comment), and allows new HEAD C", async () => {
    const { db, circuits } = createRecordingDb();
    const dispatchedHeads: string[] = [];
    const comments: string[] = [];
    const checks: TerminalCheckRunPublication[] = [];
    const asks: CircuitBreakerAlertContext[] = [];
    const fallbackAlerts: unknown[] = [];
    const sinkAlerts: Array<{ title: string; body: string }> = [];

    const askEmitter: AskEmitter = {
      emitCircuitBreakerAlert: async (ctx) => {
        asks.push(ctx);
        return "created";
      },
      emitOperatorIncidentAlert: async () => "created",
      emitReviewFailureAlert: async (ctx) => {
        fallbackAlerts.push(ctx);
        return "created";
      },
    };
    const alertSink: AlertSink = {
      notify: async (_level, title, body) => {
        sinkAlerts.push({ title, body });
      },
    };

    const makeDeps = (headSha: string): SweeperDeps => ({
      octokit: makeSweeperOctokit(headSha),
      botLogin: REVIEWER_LOGIN,
      db,
      askEmitter,
      alertSink,
      writeStatusComment: async (_o, _r, _pr, body) => {
        comments.push(body);
      },
      publishTerminalCheckRun: async (p) => {
        checks.push(p);
      },
      runReviewFn: async (cfg, owner, repo, pr, author, deliveryId, sha, deps) => {
        dispatchedHeads.push(sha ?? "");
        return runReview(cfg, owner, repo, pr, author, deliveryId, sha, {
          ...deps,
          octokitFactory: async () => makeOverCapOctokit(headSha),
        });
      },
    });

    // Sweep 1 (sweeper-first on HEAD_B): dispatches once, hits UnavailableDiffError,
    // persists circuit, posts skipped comment + failure check.
    const drain1 = new ReviewDrain();
    const sweep1 = await runSweep(BASE_CONFIG, SWEEPER_CFG, makeDeps(HEAD_B), drain1);
    await drain1.close(5_000);

    expect(sweep1.retriggeredCount).toBe(1);
    expect(dispatchedHeads).toEqual([HEAD_B]);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain(REVIEW_SKIPPED_PREFIX);
    expect(comments[0]).not.toContain(RETRY_FOOTER);
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ kind: "failure", headSha: HEAD_B });
    expect(circuits.has(submissionFailureKey("edobry", "minsky", 42, HEAD_B))).toBe(true);

    // Sweep 2 (AT3: same HEAD_B): suppressed (0 dispatches), 1 size Ask + aligned sink,
    // NO generic review-stopped comment.
    const drain2 = new ReviewDrain();
    const sweep2 = await runSweep(BASE_CONFIG, SWEEPER_CFG, makeDeps(HEAD_B), drain2);
    await drain2.close(5_000);

    expect(sweep2.retriggeredCount).toBe(0);
    expect(dispatchedHeads).toEqual([HEAD_B]);
    expect(asks).toHaveLength(1);
    expect(asks[0]?.errorClass).toBe(DIFF_TOO_LARGE_ERROR_CLASS);
    expect(fallbackAlerts).toHaveLength(0);
    expect(sinkAlerts).toHaveLength(1);
    expect(sinkAlerts[0]?.title.toLowerCase()).toContain("too large");
    expect(sinkAlerts[0]?.body).not.toContain("/review");
    expect(comments.some((c) => c.includes(REVIEW_STOPPED_MARKER))).toBe(false);

    // Sweep 3 (same HEAD_B, already alerted): 0 dispatches, 0 new asks.
    const drain3 = new ReviewDrain();
    const sweep3 = await runSweep(BASE_CONFIG, SWEEPER_CFG, makeDeps(HEAD_B), drain3);
    await drain3.close(5_000);
    expect(sweep3.retriggeredCount).toBe(0);
    expect(asks).toHaveLength(1);

    // Sweep 4 (AT4: new HEAD_C pushed): eligible again and dispatches!
    const drain4 = new ReviewDrain();
    const sweep4 = await runSweep(BASE_CONFIG, SWEEPER_CFG, makeDeps(HEAD_C), drain4);
    await drain4.close(5_000);
    expect(sweep4.retriggeredCount).toBe(1);
    expect(dispatchedHeads).toEqual([HEAD_B, HEAD_C]);
  });

  test("only a delivered sweep alert suppresses the same head within the existing window", async () => {
    const { db, outcomes } = createRecordingDb();
    const alerts: string[] = [];
    const askEmitter: AskEmitter = {
      emitOperatorIncidentAlert: async () => "created",
      emitCircuitBreakerAlert: async () => "created",
      emitReviewFailureAlert: async ({ headSha }) => {
        alerts.push(headSha);
        return alerts.length === 1 ? "failed" : "created";
      },
    };
    const notify = (headSha: string, nowMs: number) =>
      alertReviewFailure(
        db,
        {
          owner: "edobry",
          repo: "minsky",
          prNumber: 42,
          stage: "sweeper",
          sizeRefusal: true,
          deliveryId: `sweep-${nowMs}`,
          message: UnavailableDiffError.advice,
          headSha,
        },
        { askEmitter, nowMs }
      );

    expect(await notify(HEAD_A, 0)).toBe("failed");
    expect(await notify(HEAD_A, 1)).toBe("emitted");
    expect(await notify(HEAD_B, 2)).toBe("emitted");
    expect(await notify(HEAD_A, SUPPRESSION_WINDOW_MS)).toBe("suppressed_duplicate");
    expect(await notify(HEAD_A, SUPPRESSION_WINDOW_MS + 1)).toBe("emitted");
    expect(alerts).toEqual([HEAD_A, HEAD_A, HEAD_B, HEAD_A]);
    expect(outcomes).toEqual([]);
  });

  test("a rejected size write falls back to one alert for the examined head", async () => {
    // The sweep found A. The worker read B, where a posting failure had already
    // raised an alert. That receipt cannot stand in for a size refusal.
    const prior: OpenCircuit = {
      id: "posting",
      prNumber: 42,
      headSha: HEAD_B,
      errorClass: "non_retryable_4xx",
      lastStatus: 422,
      lastMessage: "bad line",
      consecutiveCount: 2,
      alerted: true,
    };
    const { db, executedSql, outcomes, circuits, reads } = createRecordingDb([prior], true);
    const alerts: unknown[] = [];
    const checks: TerminalCheckRunPublication[] = [];
    const comments: string[] = [];
    const deps: SweeperDeps = {
      octokit: makeSweeperOctokit(HEAD_A),
      botLogin: REVIEWER_LOGIN,
      db,
      askEmitter: {
        emitCircuitBreakerAlert: async () => "created",
        emitOperatorIncidentAlert: async () => "created",
        emitReviewFailureAlert: async (ctx) => {
          alerts.push(ctx);
          return "created";
        },
      },
      runReviewFn: async (cfg, owner, repo, pr, author, delivery, sha, options) =>
        runReview(cfg, owner, repo, pr, author, delivery, sha, {
          ...options,
          octokitFactory: async () => makeOverCapOctokit(HEAD_B),
        }),
      writeStatusComment: async (_owner, _repo, _pr, body) => {
        comments.push(body);
      },
      publishTerminalCheckRun: async (p) => {
        checks.push(p);
      },
    };
    const drain = new ReviewDrain();
    const sweep = await runSweep(BASE_CONFIG, SWEEPER_CFG, deps, drain);
    await drain.close(5_000);

    expect(sweep.retriggeredCount).toBe(1);
    expect(executedSql.some((q) => q.params.includes(DIFF_TOO_LARGE_ERROR_CLASS))).toBe(true);
    expect([...circuits.values()]).toEqual([prior]);
    expect(reads.webhookHistory).toBe(1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      stage: "sweeper",
      headSha: HEAD_B,
      prNumber: 42,
      errorClass: "github_diff_too_large",
    });
    expect(outcomes).toEqual([]); // A sweep has no webhook delivery to settle.
    expect(comments).toEqual([]); // The final snapshot still names A.
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ kind: "failure", headSha: HEAD_B });

    // Neither attempt can persist the circuit. The second sweep still runs
    // and reports the failed check, but the operator already has this Ask.
    const nextDrain = new ReviewDrain();
    const next = await runSweep(BASE_CONFIG, SWEEPER_CFG, deps, nextDrain);
    await nextDrain.close(5_000);
    expect(next.retriggeredCount).toBe(1);
    expect(reads.webhookHistory).toBe(1);
    expect(checks).toHaveLength(2);
    expect(outcomes).toEqual([]);
    expect(alerts).toHaveLength(1);
  });

  test("failed Ask emit leaves circuit unalerted and retries without re-running review; skipped Ask marks alerted", async () => {
    const outcomes: AskEmitOutcome[] = ["failed", "skipped"];
    let callIdx = 0;
    let markedCount = 0;
    const circuit: OpenCircuit = {
      id: "c-mixed-6",
      prNumber: 42,
      headSha: HEAD_B,
      errorClass: DIFF_TOO_LARGE_ERROR_CLASS,
      lastStatus: 406,
      lastMessage: UnavailableDiffError.advice,
      // Mixed-class count >= 6 must still take size path, never stoppedByFailedReviews!
      consecutiveCount: 6,
      alerted: false,
    };
    const { db } = createRecordingDb([circuit]);
    const dispatched: string[] = [];
    const issueCreateCalls: unknown[] = [];
    const octokit = makeSweeperOctokit(HEAD_B, issueCreateCalls);

    const deps: SweeperDeps = {
      octokit,
      botLogin: REVIEWER_LOGIN,
      db,
      listOpenCircuitsFn: async () =>
        new Map([[submissionFailureKey("edobry", "minsky", 42, HEAD_B), circuit]]),
      markCircuitAlertedFn: async () => {
        markedCount++;
        circuit.alerted = true;
      },
      askEmitter: {
        emitCircuitBreakerAlert: async () => outcomes[callIdx++] ?? "created",
        emitOperatorIncidentAlert: async () => "created",
        emitReviewFailureAlert: async () => "created",
      },
      runReviewFn: async (_c, _o, _r, _p, _a, _d, sha) => {
        dispatched.push(sha ?? "");
        throw new Error("should not dispatch");
      },
    };

    // Sweep 1: emit returns "failed" -> NOT marked alerted, 0 dispatches, 0 review-stopped comments.
    const s1 = await runSweep(BASE_CONFIG, SWEEPER_CFG, deps);
    expect(s1.retriggeredCount).toBe(0);
    expect(dispatched).toHaveLength(0);
    expect(markedCount).toBe(0);
    expect(issueCreateCalls).toHaveLength(0);

    // Sweep 2: emit returns "skipped" -> marked alerted, 0 dispatches.
    const s2 = await runSweep(BASE_CONFIG, SWEEPER_CFG, deps);
    expect(s2.retriggeredCount).toBe(0);
    expect(dispatched).toHaveLength(0);
    expect(markedCount).toBe(1);
    expect(issueCreateCalls).toHaveLength(0);
  });
});

describe("fetchPullRequestContext — proven size refusal vs failed listing (mt#4955)", () => {
  const makePatchedFiles = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      filename: `src/file-${i}.ts`,
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: "@@ -1,1 +1,2 @@\n ctx\n+added",
    }));

  function buildFetchOctokit(
    diffResult: () => Promise<{ data: unknown }>,
    listResult: () => Promise<unknown[]>,
    readHead: () => Promise<string> = async () => HEAD_B
  ): Octokit {
    return {
      request: mock(diffResult),
      paginate: mock(listResult),
      rest: {
        pulls: {
          listFiles: mock(async () => ({ data: [] })),
          get: mock(async () => ({
            data: {
              number: 3412,
              title: "big one",
              body: "",
              changed_files: MAX_FILES_FETCHED + 1,
              head: {
                ref: "task/mt-4955",
                sha: await readHead(),
                repo: { owner: { login: "edobry" }, name: "minsky" },
              },
              base: { ref: "main", sha: "0".repeat(40) },
            },
          })),
        },
      },
    } as unknown as Octokit;
  }

  test("an unprotected PR must stay on the same head throughout the size check", async () => {
    let head = HEAD_A;
    const calls: string[] = [];
    const octokit = buildFetchOctokit(
      async () => {
        calls.push("diff");
        head = HEAD_B;
        throw tooLarge406();
      },
      async () => {
        calls.push("files");
        return [];
      },
      async () => {
        const snapshot = head;
        await Promise.resolve();
        calls.push("metadata");
        return snapshot;
      }
    );

    await expect(fetchPullRequestContext(octokit, "other", "repo", 3412)).rejects.toThrow(
      "changed while fetching the review diff"
    );
    expect(calls).toHaveLength(4);
    expect(calls[0]).toBe("metadata");
    expect(calls.slice(1, 3).sort()).toEqual(["diff", "files"]);
    expect(calls[3]).toBe("metadata");
  });

  test("distinguishes cap-exceeded, exact-cap, patchless, list-503, usable-whole-diff, and plain-406", async () => {
    // 1. Over cap (1001) + 406 too_large -> UnavailableDiffError carrying examined head B
    const overCapErr = await fetchPullRequestContext(
      buildFetchOctokit(
        async () => {
          throw tooLarge406();
        },
        async () => makePatchedFiles(MAX_FILES_FETCHED + 1)
      ),
      "edobry",
      "minsky",
      3412
    ).catch((e: unknown) => e);
    expect(overCapErr).toBeInstanceOf(UnavailableDiffError);
    expect((overCapErr as UnavailableDiffError).headSha).toBe(HEAD_B);

    // 2. Exactly at cap (1000) + 406 too_large -> reconstruction succeeds
    const atCapCtx = await fetchPullRequestContext(
      buildFetchOctokit(
        async () => {
          throw tooLarge406();
        },
        async () => makePatchedFiles(MAX_FILES_FETCHED)
      ),
      "edobry",
      "minsky",
      3412
    );
    expect(atCapCtx.fileEntries).toHaveLength(MAX_FILES_FETCHED);
    expect(atCapCtx.diff).toContain("diff --git a/src/file-0.ts");

    // 3. Patchless file + 406 too_large -> UnavailableDiffError carrying examined head B
    const patchlessErr = await fetchPullRequestContext(
      buildFetchOctokit(
        async () => {
          throw tooLarge406();
        },
        async () => [{ filename: "assets/large.bin", status: "added", additions: 0, deletions: 0 }]
      ),
      "edobry",
      "minsky",
      3412
    ).catch((e: unknown) => e);
    expect(patchlessErr).toBeInstanceOf(UnavailableDiffError);
    expect((patchlessErr as UnavailableDiffError).headSha).toBe(HEAD_B);

    // 4. Listing 503 + 406 too_large -> ordinary retryable Error, NOT UnavailableDiffError
    const listErr = await fetchPullRequestContext(
      buildFetchOctokit(
        async () => {
          throw tooLarge406();
        },
        async () => {
          throw Object.assign(new Error("Service Unavailable"), { status: 503 });
        }
      ),
      "edobry",
      "minsky",
      3412
    ).catch((e: unknown) => e);
    expect(listErr).toBeInstanceOf(Error);
    expect(listErr).not.toBeInstanceOf(UnavailableDiffError);
    expect(publicFailureReason(listErr)).toContain("Use `/review` to retry.");

    // 5. Usable whole diff + listing failure -> succeeds
    const usableCtx = await fetchPullRequestContext(
      buildFetchOctokit(
        async () => ({ data: "REAL DIFF" }),
        async () => {
          throw new Error("listFiles timeout");
        }
      ),
      "edobry",
      "minsky",
      3412
    );
    expect(usableCtx.diff).toBe("REAL DIFF");
    expect(usableCtx.fileEntries).toEqual([]);

    // 6. Plain 406 without too_large -> ordinary error, NOT UnavailableDiffError
    const plain406Err = await fetchPullRequestContext(
      buildFetchOctokit(
        async () => {
          throw Object.assign(new Error("Not Acceptable"), { status: 406 });
        },
        async () => []
      ),
      "edobry",
      "minsky",
      3412
    ).catch((e: unknown) => e);
    expect(plain406Err).not.toBeInstanceOf(UnavailableDiffError);
  });
});
