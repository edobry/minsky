/**
 * Reviewer status widget: process versus public reachability, the shared
 * runtime block, and the webhooks-arriving comparison (mt#5483). Everything is
 * injected: no network, no git, no database.
 */
import { describe, expect, test } from "bun:test";
import type { WidgetContext } from "../types";
import {
  createReviewerBotStatusWidget,
  resolveReviewerEndpoint,
  reviewStartedWithoutWebhook,
  type ReviewerBotStatusPayload,
  type ReviewerEndpoint,
} from "./reviewer-bot-status";
import type { EndpointProbe, StalenessReading } from "./service-runtime";
import type { ServiceRestartData } from "./service-restarts";

const PROCESS_URL = "http://127.0.0.1:3000/health";
const PUBLIC_URL = "https://linkslate.example.ts.net/health";
const RESTART = "the tray menu's Reviewer daemon → Restart";
const REMEDY = `Restart the local daemon: ${RESTART}.`;
const RUNNING = "177d43b12d0b51c8ac811671b53d8f0e854cba4e";
const NOW = Date.parse("2026-12-19T23:50:00Z");
const MINUTE = 60_000;

const ENDPOINT: ReviewerEndpoint = {
  url: PUBLIC_URL,
  remedy: REMEDY,
  runtime: {
    processHealthUrl: PROCESS_URL,
    publicHealthUrl: PUBLIC_URL,
    restartCommand: RESTART,
    restartExpectedWithinSeconds: 120,
  },
};

const BODY = {
  status: "ok",
  commit: RUNNING,
  startedAt: "2026-12-19T23:26:03.419Z",
  inflightCount: 2,
  provider: "openai",
  model: "gpt-5",
  tier2Enabled: true,
};
const UP: EndpointProbe = { ok: true, statusCode: 200, body: BODY };

function isoAgo(minutes: number): string {
  return new Date(NOW - minutes * MINUTE).toISOString();
}

/** A DB with no rows except the two timestamps the webhook comparison reads. */
function queryRows(times: { lastReviewAt?: string | null; lastWebhookAt?: string | null } = {}) {
  return async (sql: string): Promise<Record<string, unknown>[]> => {
    if (sql.includes("last_review_started_at")) {
      return [{ avg_ms: null, p95_ms: null, last_review_started_at: times.lastReviewAt ?? null }];
    }
    if (sql.includes("ORDER BY received_at DESC LIMIT 1") && !sql.includes("failed_at_%")) {
      return times.lastWebhookAt ? [{ received_at: times.lastWebhookAt }] : [];
    }
    return [];
  };
}

async function fetchPayload(over: {
  resolve?: () => Promise<ReviewerEndpoint>;
  probe?: (url: string) => Promise<EndpointProbe>;
  checkStaleness?: () => Promise<StalenessReading>;
  rows?: ReturnType<typeof queryRows>;
  now?: () => number;
  getRestartData?: () => Promise<ServiceRestartData | null>;
}): Promise<ReviewerBotStatusPayload> {
  const widget = createReviewerBotStatusWidget({
    endpoints: {
      resolve: over.resolve ?? (async () => ENDPOINT),
      probe: over.probe ?? (async () => UP),
      checkStaleness: over.checkStaleness,
    },
    queryRows: over.rows ?? queryRows(),
    now: over.now ?? (() => NOW),
    getRestartData: over.getRestartData,
  });
  const data = await widget.fetch({} as WidgetContext);
  if (data.state !== "ok") throw new Error("expected ok");
  return data.payload as ReviewerBotStatusPayload;
}

describe("reviewer reachability (mt#5483)", () => {
  test("both probes answer: healthy, body fields read from the process probe", async () => {
    const payload = await fetchPayload({});

    expect(payload.health.ok).toBe(true);
    expect(payload.health.inflightCount).toBe(2);
    expect(payload.health.provider).toBe("openai");
    expect(payload.anomalies.a1ServiceUnreachable).toBe(false);
    expect(payload.runtime?.reachability.process).toEqual({
      url: PROCESS_URL,
      ok: true,
      statusCode: 200,
    });
    expect(payload.runtime?.reachability.public?.ok).toBe(true);
    expect(payload.runtime?.runningCommit).toBe(RUNNING);
    expect(payload.runtime?.startedAt).toBe(BODY.startedAt);
    // The reviewer does not report a schema state today: no row.
    expect(payload.runtime?.schema).toBeNull();
  });

  test("loopback 200 and public failing: unreachable for GitHub, and the payload says the process is up", async () => {
    const payload = await fetchPayload({
      probe: async (url) => (url === PUBLIC_URL ? { ok: false, statusCode: null } : UP),
    });

    expect(payload.health.ok).toBe(false);
    expect(payload.anomalies.a1ServiceUnreachable).toBe(true);
    expect(payload.runtime?.reachability.process.ok).toBe(true);
    expect(payload.runtime?.reachability.public).toEqual({
      url: PUBLIC_URL,
      ok: false,
      statusCode: null,
    });
    expect(payload.runtime?.anomalies.publicUnreachable).toBe(true);
    // The process answered, so its fields are still real.
    expect(payload.health.inflightCount).toBe(2);
    expect(payload.remedy).toBe(REMEDY);
  });

  test("process down: unreachable, and not reported as a public-URL fault", async () => {
    const payload = await fetchPayload({ probe: async () => ({ ok: false, statusCode: null }) });

    expect(payload.health.ok).toBe(false);
    expect(payload.anomalies.a1ServiceUnreachable).toBe(true);
    expect(payload.runtime?.reachability.process.ok).toBe(false);
    expect(payload.runtime?.anomalies.publicUnreachable).toBe(false);
    expect(payload.health.inflightCount).toBeNull();
  });

  test("A7 fires once the reviewer has been behind past its declared bound plus one poll", async () => {
    let now = NOW;
    const widget = createReviewerBotStatusWidget({
      endpoints: {
        resolve: async () => ENDPOINT,
        probe: async () => UP,
        checkStaleness: async () => ({
          state: "behind",
          files: ["services/reviewer/src/server.ts"],
          head: "c4773be4f98c00b5f1ec72522b0fa3254f2abdde",
        }),
      },
      queryRows: queryRows(),
      now: () => now,
    });
    const poll = async () => {
      const data = await widget.fetch({} as WidgetContext);
      if (data.state !== "ok") throw new Error("expected ok");
      return data.payload as ReviewerBotStatusPayload;
    };

    expect((await poll()).anomalies.a7RestartOverdue).toBe(false);
    now = NOW + 151_000;
    const overdue = await poll();
    expect(overdue.anomalies.a7RestartOverdue).toBe(true);
    expect(overdue.runtime?.checkout?.restartCommand).toBe(RESTART);
  });

  test("a widget built on a ready-made probe result carries no runtime block", async () => {
    const widget = createReviewerBotStatusWidget({
      probeHealth: async () => ({
        ok: true,
        statusCode: 200,
        inflightCount: 0,
        provider: null,
        model: null,
        tier2Enabled: null,
      }),
      queryRows: queryRows(),
      now: () => NOW,
    });
    const data = await widget.fetch({} as WidgetContext);
    if (data.state !== "ok") throw new Error("expected ok");
    const payload = data.payload as ReviewerBotStatusPayload;
    expect(payload.runtime).toBeNull();
    expect(payload.anomalies.a7RestartOverdue).toBe(false);
    expect(payload.anomalies.a8SchemaNotCurrent).toBe(false);
  });
});

describe("resolveReviewerEndpoint: probe targets (mt#5483)", () => {
  const declared = async () => ({
    healthUrl: PUBLIC_URL,
    remedy: REMEDY,
    processHealthUrl: PROCESS_URL,
    publicHealthUrl: PUBLIC_URL,
    restartCommand: RESTART,
    restartExpectedWithinSeconds: 120,
  });

  test("the declaration supplies both probe URLs and the restart facts", async () => {
    expect(await resolveReviewerEndpoint(declared, {})).toEqual(ENDPOINT);
  });

  test("an override is one endpoint the declaration says nothing about", async () => {
    const endpoint = await resolveReviewerEndpoint(declared, {
      MINSKY_REVIEWER_HEALTH_URL: "https://other/health",
    });
    expect(endpoint.runtime).toEqual({
      processHealthUrl: "https://other/health",
      publicHealthUrl: null,
      restartCommand: null,
      restartExpectedWithinSeconds: null,
    });
  });
});

describe("local Reviewer ownership", () => {
  const declared = async () => ({
    ...ENDPOINT.runtime,
    platform: "local",
    healthUrl: PUBLIC_URL,
    remedy: REMEDY,
  });
  const env = { HOME: "/home/test" };
  const external = '{"version":1,"reviewer":"external","packageLifecycle":"native"}';
  const ready = (url: string) => url.replace("/health", "/ready");
  const resolve = () => resolveReviewerEndpoint(declared, env, async () => external);

  test("a parent after a symlink resolves through the filesystem as it does for the tray", async () => {
    const dir = "/fixture/link/..";
    const file = "local-service-ownership.json";
    const native = external.replace("external", "native");
    const files = new Map([
      [`${dir}/${file}`, external],
      [`/fixture/${file}`, native],
      [`${dir}/.local/state/minsky/${file}`, external],
      [`/fixture/.local/state/minsky/${file}`, native],
    ]);
    for (const selection of [{ HOME: dir }, { MINSKY_STATE_DIR: dir }]) {
      const endpoint = await resolveReviewerEndpoint(
        declared,
        selection,
        async (path) => files.get(path) ?? null
      );
      expect(endpoint.runtime.processHealthUrl).toBe(ready(PROCESS_URL));
      expect(endpoint.runtime.restartCommand).toBeNull();
    }
  });

  test("checks both routes and ignores unrelated metadata and native restarts", async () => {
    const payload = await fetchPayload({
      resolve,
      probe: async (url) => (url === ready(PUBLIC_URL) ? { ok: false, statusCode: 502 } : UP),
      getRestartData: async () => ({ restartCount24h: 5, restartCount1h: 5, crashCount1h: 5 }),
    });
    expect(payload.runtime?.reachability).toEqual({
      bridge: true,
      process: { url: ready(PROCESS_URL), ok: true, statusCode: 200 },
      public: { url: ready(PUBLIC_URL), ok: false, statusCode: 502 },
    });
    expect(payload.health).toMatchObject({
      ok: false,
      statusCode: 502,
      inflightCount: null,
      provider: null,
    });
    expect(payload.runtime?.runningCommit).toBeNull();
    expect(payload.runtime?.startedAt).toBeNull();
    expect(payload.runtime?.anomalies.publicUnreachable).toBe(true);
    expect(payload.restarts).toBeNull();
    expect(payload.remedy).toContain("bridge");
    expect(payload.remedy).not.toContain(RESTART);
    expect((await fetchPayload({ resolve })).health.ok).toBe(true);
  });

  test("a private-only bridge needs only the declared loopback route", async () => {
    const urls: string[] = [];
    const payload = await fetchPayload({
      resolve: () =>
        resolveReviewerEndpoint(
          async () => ({ platform: "local", healthUrl: null, processHealthUrl: PROCESS_URL }),
          { MINSKY_STATE_DIR: "/private/state" },
          async () => external
        ),
      probe: async (url) => {
        urls.push(url);
        return { ok: true, statusCode: 200, body: null };
      },
    });
    expect(urls).toEqual([ready(PROCESS_URL)]);
    expect(payload.health.ok).toBe(true);
    expect(payload.runtime?.reachability.public).toBeNull();
  });

  test("reads the tray path, restores native probes on rollback and respects overrides", async () => {
    const seen: string[] = [];
    const native = external.replace("external", "native");
    for (const value of [native, null]) {
      const endpoint = await resolveReviewerEndpoint(declared, env, async (path) => {
        seen.push(path);
        return value;
      });
      expect(endpoint).toEqual(ENDPOINT);
    }
    expect(seen).toEqual(
      Array(2).fill("/home/test/.local/state/minsky/local-service-ownership.json")
    );
    const override = "https://example.org/custom";
    const selected = await resolveReviewerEndpoint(
      declared,
      { ...env, MINSKY_REVIEWER_HEALTH_URL: override },
      async () => external
    );
    expect(selected.url).toBe(override);
    expect(selected.runtime.publicHealthUrl).toBeNull();
    expect(
      (
        await resolveReviewerEndpoint(
          async () => ({ platform: "railway", healthUrl: PUBLIC_URL }),
          env,
          async () => external
        )
      ).url
    ).toBe(PUBLIC_URL);
  });

  test("a broken selection or missing external declaration cannot fall back to native or Railway", async () => {
    let calls = 0;
    const broken = [
      "{",
      external.replace("1", "1.0"),
      external.replace("1", "2"),
      external.replace("native", "unknown"),
      external.replace("{", '{"reviewer":"native",'),
      external.replace("{", '{"extra":1,'),
    ];
    const cases = [
      ...broken.map((value) => () => resolveReviewerEndpoint(declared, env, async () => value)),
      () =>
        resolveReviewerEndpoint(declared, env, async () => {
          throw new Error("unreadable");
        }),
      () => resolveReviewerEndpoint(declared, { MINSKY_STATE_DIR: "relative" }, async () => null),
      () =>
        resolveReviewerEndpoint(
          async () => null,
          env,
          async () => external
        ),
    ];
    for (const read of cases) {
      const result = await fetchPayload({
        resolve: read,
        probe: async () => {
          calls++;
          return UP;
        },
      });
      expect(result.health).toMatchObject({ ok: false, statusCode: null, inflightCount: null });
      expect(result.runtime).toBeNull();
      expect(result.remedy).not.toContain(RESTART);
    }
    expect(calls).toBe(0);
  });
});

describe("webhooks arriving (mt#5483)", () => {
  test("a review recorded within the in-flight TTL of the last webhook was started by it", () => {
    expect(reviewStartedWithoutWebhook(isoAgo(1), isoAgo(4))).toBe(false);
    expect(reviewStartedWithoutWebhook(isoAgo(20), isoAgo(1))).toBe(false);
  });

  test("a review recorded more than the in-flight TTL after the last webhook was not", () => {
    expect(reviewStartedWithoutWebhook(isoAgo(1), isoAgo(12))).toBe(true);
    expect(reviewStartedWithoutWebhook(isoAgo(1), null)).toBe(true);
  });

  test("no review on record, or an unreadable timestamp, is not a finding", () => {
    expect(reviewStartedWithoutWebhook(null, isoAgo(600))).toBe(false);
    expect(reviewStartedWithoutWebhook("not a date", isoAgo(600))).toBe(false);
    expect(reviewStartedWithoutWebhook(isoAgo(1), "not a date")).toBe(false);
  });

  test("A9 fires when the public URL answers and reviews outrun the last webhook", async () => {
    const payload = await fetchPayload({
      rows: queryRows({ lastReviewAt: isoAgo(2), lastWebhookAt: isoAgo(90) }),
    });
    expect(payload.health.ok).toBe(true);
    expect(payload.db?.lastReviewStartedAt).toBe(isoAgo(2));
    expect(payload.anomalies.a9WebhooksNotArriving).toBe(true);
  });

  test("a long review is timed from its start, so it is not counted against the webhook that started it", async () => {
    // Delivery 12 minutes ago, review started with it and wrote its timing row
    // 11 minutes later: the row is newer than the TTL allows, the start is not.
    const reviewStartedAt = isoAgo(12);
    const sqlSeen: string[] = [];
    const rows = queryRows({ lastReviewAt: reviewStartedAt, lastWebhookAt: isoAgo(12) });
    const payload = await fetchPayload({
      rows: async (sql: string) => {
        sqlSeen.push(sql);
        return rows(sql);
      },
    });
    expect(payload.anomalies.a9WebhooksNotArriving).toBe(false);
    // The start is derived in SQL from the row's write time and its duration.
    const startQuery = sqlSeen.find((sql) => sql.includes("last_review_started_at")) ?? "";
    expect(startQuery).toContain("created_at - total_wall_clock_ms * INTERVAL '1 millisecond'");
  });

  test("A9 stays quiet while webhooks keep pace, and on a quiet day with no reviews", async () => {
    const keepingPace = await fetchPayload({
      rows: queryRows({ lastReviewAt: isoAgo(2), lastWebhookAt: isoAgo(5) }),
    });
    expect(keepingPace.anomalies.a9WebhooksNotArriving).toBe(false);

    const quiet = await fetchPayload({ rows: queryRows({ lastWebhookAt: isoAgo(600) }) });
    expect(quiet.anomalies.a9WebhooksNotArriving).toBe(false);
  });

  test("A9 does not fire while the reviewer is unreachable: that is A1's finding", async () => {
    const payload = await fetchPayload({
      probe: async (url) => (url === PUBLIC_URL ? { ok: false, statusCode: null } : UP),
      rows: queryRows({ lastReviewAt: isoAgo(2), lastWebhookAt: isoAgo(90) }),
    });
    expect(payload.anomalies.a1ServiceUnreachable).toBe(true);
    expect(payload.anomalies.a9WebhooksNotArriving).toBe(false);
  });

  test("A9 does not fire on a failed stats query, which reads as no webhook on record", async () => {
    const rows = queryRows({ lastReviewAt: isoAgo(2) });
    const payload = await fetchPayload({
      rows: async (sql: string) => {
        if (sql.includes("ORDER BY received_at DESC LIMIT 1") && !sql.includes("failed_at_%")) {
          throw new Error("connection ended");
        }
        return rows(sql);
      },
    });
    expect(payload.db?.queryFailureCount).toBeGreaterThan(0);
    expect(payload.anomalies.a9WebhooksNotArriving).toBe(false);
  });
});

describe("reviewer restart history", () => {
  const CRASH_AT = "2026-12-19T23:40:00.000Z";

  test("four crashes in the hour raise A10 and the payload carries the row", async () => {
    const payload = await fetchPayload({
      getRestartData: async () => ({
        restartCount24h: 5,
        restartCount1h: 4,
        crashCount1h: 4,
        lastExit: { exitClass: "crash", cause: "unprompted", operator: false, at: CRASH_AT },
      }),
    });

    expect(payload.anomalies.a10RestartLoop).toBe(true);
    expect(payload.restarts).toEqual({
      count24h: 5,
      unknownReason: null,
      loopBasis: "crashes",
      lastCrash: { exitClass: "crash", cause: "unprompted", at: CRASH_AT },
    });
  });

  test("restarts an operator asked for do not raise A10", async () => {
    const payload = await fetchPayload({
      getRestartData: async () => ({ restartCount24h: 4, restartCount1h: 4, crashCount1h: 0 }),
    });

    expect(payload.anomalies.a10RestartLoop).toBe(false);
    expect(payload.restarts?.count24h).toBe(4);
  });

  test("an unknown count is carried with its reason and raises nothing", async () => {
    const payload = await fetchPayload({
      getRestartData: async () => ({
        restartCount24h: null,
        restartCount1h: null,
        crashCount1h: null,
        unknownReason: "the tray app has written no log on this machine",
      }),
    });

    expect(payload.anomalies.a10RestartLoop).toBe(false);
    expect(payload.restarts?.count24h).toBeNull();
    expect(payload.restarts?.unknownReason).toContain("no log");
  });

  test("a restart source that fails blanks its own row and nothing else", async () => {
    const payload = await fetchPayload({
      getRestartData: async () => {
        throw new Error("deploy config unreadable");
      },
    });

    expect(payload.restarts).toBeNull();
    expect(payload.anomalies.a10RestartLoop).toBe(false);
    expect(payload.health.ok).toBe(true);
    expect(payload.runtime?.runningCommit).toBe(RUNNING);
  });

  test("a widget built without the seam carries no restart block", async () => {
    const payload = await fetchPayload({});

    expect(payload.restarts).toBeNull();
    expect(payload.anomalies.a10RestartLoop).toBe(false);
  });
});
