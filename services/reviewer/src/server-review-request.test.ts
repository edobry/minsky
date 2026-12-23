/**
 * A `/review` comment whose pull request cannot be read at once (mt#6129).
 */

import { describe, test, expect } from "bun:test";
import { createHmac } from "crypto";
import { createApp } from "./server";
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

/** An app whose reads of the pull request fail with `failures`, one each, then succeed. */
function appWith(failures: Error[]) {
  const reviews: string[] = [];
  const rows = new Map<string, { body: unknown; outcome: string }>();
  let reads = 0;
  let updating = "";
  const db = {
    insert: () => ({
      values: (row: { deliveryId: string; body: unknown; outcome: string }) => ({
        onConflictDoNothing: async () => {
          if (!rows.has(row.deliveryId)) rows.set(row.deliveryId, row);
        },
      }),
    }),
    // The fake cannot read the `where` clause, so it keeps each written outcome in turn.
    update: () => ({
      set: ({ outcome }: { outcome: string }) => ({
        where: async () => {
          updating = outcome;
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
        return PULL_REQUEST;
      },
    },
  };
  const app = createApp(
    CONFIG,
    async (_config, _owner, _repo, _pr, _author, _delivery, headSha) => {
      reviews.push(headSha ?? "");
      return { status: "reviewed", reason: "", tier: 3, scope: "normal" };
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
  return { ...app, comment, reviews, rows, reads: () => reads, lastOutcome: () => updating };
}

/** Long enough for every retry at a 1 ms base delay. */
const settle = () => Bun.sleep(400);

describe("/review when the pull request cannot be read", () => {
  async function run(failures: Error[], command = "/review") {
    const app = appWith(failures);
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
    expect(result.reads).toBeGreaterThan(3);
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
