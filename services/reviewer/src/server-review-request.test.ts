/**
 * A `/review` comment whose pull request cannot be read at once (mt#6129).
 */

import { afterEach, beforeEach, describe, test, expect } from "bun:test";
import { clock, pass } from "@minsky/shared/test-support/fake-clock";
import { createHmac } from "crypto";
import { createApp, type RunReviewFn } from "./server";
import { extractPrCoordinates } from "./failure-alert";
import type { ReviewerConfig } from "./config";
import type { createOctokit } from "./github-client";

const SECRET = "synthetic-webhook-secret";

const CONFIG: ReviewerConfig = {
  appId: 1,
  privateKey: "fake-key",
  installationId: 1,
  webhookSecret: SECRET,
  provider: "openai",
  providerApiKey: "fake",
  providerModel: "gpt-5",
  tier2Enabled: false,
  mcpUrl: undefined,
  mcpToken: undefined,
  port: 0,
  logLevel: "error",
  modelTimeoutMs: 5000,
  githubTimeoutMs: 5000,
};

const PULL_REQUEST = {
  data: { state: "open", draft: false, user: { login: "a" }, head: { sha: "abc123" } },
};

function httpError(status: number): Error {
  return Object.assign(new Error(`HTTP ${status} (injected)`), { status });
}

/** The delivery id that an `eq(deliveryId, id)` condition names. */
function addressedId(condition: unknown): string {
  const { queryChunks } = condition as { queryChunks: Array<object | undefined> };
  const param = queryChunks.find((chunk) => chunk?.constructor.name === "Param");
  return String((param as { value?: unknown } | undefined)?.value);
}

type Result = Awaited<ReturnType<RunReviewFn>>;

const REVIEWED: Result = { status: "reviewed", reason: "", tier: 3, scope: "normal" };

/** An app whose reads of the pull request fail with `failures`, one each, then succeed. */
function appWith(failures: Error[], review: () => Promise<Result>, pullRequest = PULL_REQUEST) {
  const reviews: string[] = [];
  const rows = new Map<string, { body: unknown; outcome: string }>();
  let reads = 0;
  const db = {
    insert: () => ({
      values: (row: { deliveryId: string; body: unknown; outcome: string }) => ({
        onConflictDoNothing: async () => {
          if (!rows.has(row.deliveryId)) rows.set(row.deliveryId, row);
        },
      }),
    }),
    update: () => ({
      set: ({ outcome }: { outcome: string }) => ({
        where: async (condition: unknown) => {
          const row = rows.get(addressedId(condition));
          if (row) row.outcome = outcome;
        },
      }),
    }),
  };
  const github = {
    pulls: {
      get: async () => {
        reads++;
        const failure = failures.shift();
        if (failure) throw failure;
        return pullRequest;
      },
    },
  };
  const app = createApp(
    CONFIG,
    async (_config, _owner, _repo, _pr, _author, _delivery, headSha) => {
      reviews.push(headSha ?? "");
      return review();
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
    1
  );
  const comment = async (command: string) => {
    const body = JSON.stringify({
      action: "created",
      issue: { number: 7, state: "open", pull_request: {}, user: { login: "a" } },
      comment: { id: 1, body: command, user: { login: "c" }, author_association: "MEMBER" },
      repository: { owner: { login: "edobry" }, name: "minsky" },
    });
    return fetch(`http://localhost:${app.server.port}/webhook`, {
      method: "POST",
      headers: {
        "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`,
        "x-github-delivery": "delivery-1",
        "x-github-event": "issue_comment",
        "content-type": "application/json",
      },
      body,
    });
  };
  return { ...app, comment, reviews, rows, reads: () => reads };
}

/** How often a read that always fails is made: at once, then the first and six further tries. */
const READS_BEFORE_GIVING_UP = 8;

beforeEach(() => clock.useFakeTimers());
afterEach(() => clock.useRealTimers());

/** Longer than every pause between the tries, at a 1 ms base delay, taken together. */
const settle = () => pass(400);

describe("/review when the pull request cannot be read", () => {
  async function run(failures: Error[], command = "/review") {
    const app = appWith(failures, async () => REVIEWED);
    try {
      const res = await app.comment(command);
      await settle();
      return {
        status: res.status,
        reviews: app.reviews,
        reads: app.reads(),
        requests: [...app.rows.keys()].filter((id) => id.startsWith("held-")),
      };
    } finally {
      await app.gracefulShutdown();
    }
  }

  test("a read that succeeds at once starts one review", async () => {
    const result = await run([]);
    expect(result).toMatchObject({ status: 200, reviews: ["abc123"], reads: 1 });
  });

  test("a read that fails and then succeeds starts exactly one review", async () => {
    const result = await run([httpError(502), httpError(502)]);
    expect(result).toMatchObject({ status: 200, reviews: ["abc123"], reads: 3 });
  });

  test("the request is stored when every read fails", async () => {
    const result = await run(Array.from({ length: 20 }, () => httpError(503)));
    expect(result.reviews).toEqual([]);
    expect(result.reads).toBe(READS_BEFORE_GIVING_UP);
    expect(result.requests).toEqual(["held-delivery-1"]);
  });

  test("a pull request that does not exist is not read again", async () => {
    const result = await run([httpError(404)]);
    expect(result).toMatchObject({ reviews: [], reads: 1 });
  });

  test("/resolve stores no request and starts no review", async () => {
    const result = await run([httpError(502)], "/resolve");
    expect(result).toMatchObject({ reviews: [], reads: 1, requests: [] });
  });
});

/** The `willRetry` of every `comment_command.pr_fetch_failed` that `run` logs. */
async function willRetryOf(run: () => Promise<void>): Promise<unknown[]> {
  const written: string[] = [];
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    await run();
  } finally {
    process.stdout.write = write;
  }
  return written
    .flatMap((chunk) => chunk.split("\n"))
    .filter((line) => line.includes("comment_command.pr_fetch_failed"))
    .map((line) => (JSON.parse(line) as { willRetry?: unknown }).willRetry);
}

describe("the log of a /review whose read fails (mt#6144)", () => {
  for (const [name, failures, expected] of [
    ["is still being tried", [502], [true]],
    ["is given up", Array.from({ length: 20 }, () => 503), [true, false]],
    ["asks for a pull request that does not exist", [404], [false]],
  ] as const) {
    test(`says whether a request that ${name} will be tried again`, async () => {
      const app = appWith(failures.map(httpError), async () => REVIEWED);
      try {
        const logged = await willRetryOf(async () => {
          await app.comment("/review");
          await settle();
        });
        expect(logged).toEqual([...expected]);
      } finally {
        await app.gracefulShutdown();
      }
    });
  }
});

describe("the stored request of a /review", () => {
  async function outcomes(
    review: () => Promise<Result> = async () => REVIEWED,
    failures: Error[] = [],
    pullRequest = PULL_REQUEST
  ) {
    const app = appWith(failures, review, pullRequest);
    try {
      await app.comment("/review");
      await settle();
      const rows = [...app.rows.entries()];
      return {
        request: app.rows.get("held-delivery-1")?.outcome,
        // What `failure-alert.ts` counts: failed rows that name a pull request.
        failures: rows.filter(
          ([, row]) => row.outcome === "failed_at_reviewer" && extractPrCoordinates(row.body)
        ).length,
      };
    } finally {
      await app.gracefulShutdown();
    }
  }

  test("ends as submitted after a review", async () => {
    expect(await outcomes()).toEqual({ request: "review_submitted", failures: 0 });
  });

  test("ends as skipped for a pull request that does not exist, and for a draft", async () => {
    const draft = { data: { ...PULL_REQUEST.data, draft: true } };
    expect((await outcomes(undefined, [httpError(404)])).request).toBe("skipped");
    expect((await outcomes(undefined, [], draft)).request).toBe("skipped");
  });

  test("one review that throws is counted as one failure", async () => {
    const result = await outcomes(async () => {
      throw new Error("provider failed (injected)");
    });
    expect(result).toEqual({ request: "skipped", failures: 1 });
  });

  test("one review that ends in an error is counted as one failure", async () => {
    const result = await outcomes(async () => ({ ...REVIEWED, status: "error" }));
    expect(result).toEqual({ request: "skipped", failures: 1 });
  });

  test("stays open while another process reviews the same head", async () => {
    const result = await outcomes(async () => ({
      ...REVIEWED,
      status: "skipped",
      reason: "concurrent_inflight",
    }));
    expect(result.request).toBe("reviewer_called");
  });
});
