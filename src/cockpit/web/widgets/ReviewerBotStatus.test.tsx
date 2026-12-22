/**
 * ReviewerBotStatus card (mt#5483): the unreachable banner tells "process
 * down" from "process up, public URL unreachable", the Health check row shows
 * the process probe, and the webhook row marks deliveries that stopped.
 *
 * Run via: bun run test:components
 */
import { describe, test, expect, afterEach } from "bun:test";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReviewerBotStatus } from "./ReviewerBotStatus";

const PROCESS_URL = "http://127.0.0.1:3000/health";
const PUBLIC_URL = "https://linkslate.example.ts.net/health";
const REMEDY = "Restart the local daemon: the tray menu's Reviewer daemon → Restart.";

const QUIET_ANOMALIES = {
  a1ServiceUnreachable: false,
  a2StaleInflight: false,
  a3FailureRateSpike: false,
  a4LatencyRegression: false,
  a5CostTrend: false,
  a6VerdictDrift: false,
  a7RestartOverdue: false,
  a8SchemaNotCurrent: false,
  a9WebhooksNotArriving: false,
};

function runtime(processOk: boolean, publicOk: boolean) {
  return {
    reachability: {
      process: { url: PROCESS_URL, ok: processOk, statusCode: processOk ? 200 : null },
      public: { url: PUBLIC_URL, ok: publicOk, statusCode: publicOk ? 200 : null },
    },
    runningCommit: processOk ? "177d43b12d0b51c8ac811671b53d8f0e854cba4e" : null,
    startedAt: processOk ? "2026-12-19T23:26:03.419Z" : null,
    checkout: null,
    schema: null,
    anomalies: {
      publicUnreachable: processOk && !publicOk,
      restartOverdue: false,
      schemaNotCurrent: false,
    },
  };
}

function payload(over: Record<string, unknown> = {}) {
  return {
    remedy: null,
    health: {
      ok: true,
      statusCode: 200,
      lastProbeAt: new Date().toISOString(),
      inflightCount: 0,
      provider: "openai",
      model: "gpt-5",
      tier2Enabled: true,
    },
    db: null,
    runtime: runtime(true, true),
    anomalies: QUIET_ANOMALIES,
    ...over,
  };
}

/** Renders the card over a query cache already holding `p`, so no request is made. */
function renderCard(p: unknown) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["widget", "reviewer-bot-status"], { state: "ok", payload: p });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ReviewerBotStatus />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
});

/** DB stats with nothing notable except the two timestamps A9 compares. */
function dbStats(over: Record<string, unknown> = {}) {
  const noVerdicts = { approve: 0, requestChanges: 0, comment: 0 };
  return {
    reviewCount24h: 3,
    failureCount24h: 0,
    lastError: null,
    recentTaskIds: [],
    avgLatencyMs: null,
    p95LatencyMs: null,
    staleInflightCount: 0,
    rateLimitHitCount24h: 0,
    lastWebhookReceivedAt: null,
    lastReviewStartedAt: null,
    medianTokens24h: null,
    medianTokens7d: null,
    medianCostUsd24h: null,
    medianCostUsd7d: null,
    cacheHitRatio24h: null,
    verdictCounts24h: noVerdicts,
    verdictCounts7d: noVerdicts,
    queryFailureCount: 0,
    queryTotalCount: 15,
    ...over,
  };
}

test("an unready bridge shows route guidance without claiming the process stopped", async () => {
  const route = runtime(false, false);
  const remedy = "Check the Reviewer bridge and its selected pod.";
  renderCard(
    payload({
      runtime: {
        ...route,
        reachability: {
          ...route.reachability,
          bridge: true,
          process: { url: PROCESS_URL.replace("/health", "/ready"), ok: false, statusCode: 503 },
        },
      },
      health: { ...payload().health, ok: false, statusCode: 503, inflightCount: null },
      anomalies: { ...QUIET_ANOMALIES, a1ServiceUnreachable: true },
      remedy,
    })
  );
  const banner = (await screen.findByText(/A1 /)).textContent;
  expect(banner).toContain("Bridge route unavailable");
  expect(banner).toContain(remedy);
  expect(screen.getByLabelText("Status: Unreachable")).toBeTruthy();
  expect(screen.getByText("Bridge readiness")).toBeTruthy();
  expect(screen.queryByText(/Process down|Restart the local daemon/)).toBeNull();
});

test.each(["local", "public"])(
  "explains a wrong 200 response from the %s bridge route",
  async (side) => {
    const localOk = side === "public";
    const route = runtime(localOk, false);
    renderCard(
      payload({
        runtime: {
          ...route,
          reachability: {
            bridge: true,
            process: {
              url: PROCESS_URL.replace("/health", "/ready"),
              ok: localOk,
              statusCode: 200,
            },
            public: {
              url: PUBLIC_URL.replace("/health", "/ready"),
              ok: false,
              statusCode: localOk ? 200 : 503,
            },
          },
        },
        health: { ...payload().health, ok: false, statusCode: 200, inflightCount: null },
        anomalies: { ...QUIET_ANOMALIES, a1ServiceUnreachable: true },
      })
    );
    const banner = (await screen.findByText(/A1 /)).textContent;
    expect(banner).toContain("200 with an unexpected readiness response");
    expect(banner).toContain(localOk ? "tunnel" : "listener");
    expect(screen.getByText("200 with an unexpected readiness response")).toBeTruthy();
  }
);

describe("ReviewerBotStatus webhooks (mt#5483)", () => {
  const A9 = { ...QUIET_ANOMALIES, a9WebhooksNotArriving: true };

  test("A9 with a webhook on record: the row and the banner both say when it last arrived", async () => {
    renderCard(
      payload({
        db: dbStats({
          lastWebhookReceivedAt: new Date(Date.now() - 90 * 60_000).toISOString(),
          lastReviewStartedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
        }),
        anomalies: A9,
      })
    );
    await waitFor(() => expect(screen.getByText(/A9/)).toBeTruthy());
    const banner = screen.getByText(/A9/).textContent ?? "";
    expect(banner).toContain("may not be arriving");
    expect(banner).toContain("the last webhook arrived");
    expect(banner).toContain("recent deliveries");
    expect(screen.getByText(/· possibly not arriving/)).toBeTruthy();
  });

  test("A9 with no webhook ever recorded: the row warns instead of showing a dash", async () => {
    renderCard(
      payload({
        db: dbStats({ lastReviewStartedAt: new Date(Date.now() - 2 * 60_000).toISOString() }),
        anomalies: A9,
      })
    );
    await waitFor(() => expect(screen.getByText(/A9/)).toBeTruthy());
    const banner = screen.getByText(/A9/).textContent ?? "";
    expect(banner).toContain("no webhook is on record");
    expect(banner).not.toContain("the last webhook arrived");
    expect(screen.getByText("none on record · possibly not arriving")).toBeTruthy();
  });
});

describe("ReviewerBotStatus reachability (mt#5483)", () => {
  test("healthy: two reachability rows, the running commit and start time, no banner", async () => {
    renderCard(payload());
    await waitFor(() => expect(screen.getByText("Public URL")).toBeTruthy());
    expect(screen.getByText("Health check")).toBeTruthy();
    expect(screen.getAllByText("200 OK").length).toBe(2);
    expect(screen.getByText("Running commit")).toBeTruthy();
    expect(screen.getByText("177d43b")).toBeTruthy();
    expect(screen.getByText("Started")).toBeTruthy();
    expect(screen.queryByText(/A1/)).toBeNull();
  });

  test("process up, public URL down: the banner says so and does not tell the operator to restart", async () => {
    renderCard(
      payload({
        remedy: REMEDY,
        health: { ...payload().health, ok: false, statusCode: null },
        runtime: runtime(true, false),
        anomalies: { ...QUIET_ANOMALIES, a1ServiceUnreachable: true },
      })
    );
    await waitFor(() => expect(screen.getByText(/A1/)).toBeTruthy());
    const banner = screen.getByText(/A1/).textContent ?? "";
    expect(banner).toContain("Process up, public URL unreachable");
    expect(banner).toContain(PUBLIC_URL);
    expect(banner).not.toContain(REMEDY);
    // The process row stays green; the public row carries the failure.
    expect(screen.getAllByText("200 OK").length).toBe(1);
    expect(screen.getByText("no response")).toBeTruthy();
  });

  test("process down: the banner says so and names the declared remedy", async () => {
    renderCard(
      payload({
        remedy: REMEDY,
        health: { ...payload().health, ok: false, statusCode: null },
        runtime: runtime(false, false),
        anomalies: { ...QUIET_ANOMALIES, a1ServiceUnreachable: true },
      })
    );
    await waitFor(() => expect(screen.getByText(/A1/)).toBeTruthy());
    const banner = screen.getByText(/A1/).textContent ?? "";
    expect(banner).toContain("Process down");
    expect(banner).toContain(REMEDY);
    expect(banner).not.toContain("Process up");
  });

  test("a payload with no runtime block (an older server) keeps the single-probe wording", async () => {
    renderCard(
      payload({
        remedy: REMEDY,
        runtime: undefined,
        health: { ...payload().health, ok: false, statusCode: 502 },
        anomalies: { ...QUIET_ANOMALIES, a1ServiceUnreachable: true },
      })
    );
    await waitFor(() => expect(screen.getByText(/A1/)).toBeTruthy());
    expect(screen.getByText(/A1/).textContent).toContain("Service unreachable (status: 502)");
    expect(screen.queryByText("Public URL")).toBeNull();
  });
});

describe("ReviewerBotStatus restart rows", () => {
  const NO_LOG = "the tray app has written no log on this machine";

  test("without the tray log the row reads unknown, with the reason, and the card stays healthy", async () => {
    const { container } = renderCard(
      payload({
        restarts: { count24h: null, unknownReason: NO_LOG, loopBasis: "crashes", lastCrash: null },
      })
    );
    await waitFor(() => expect(screen.getByText("Restarts (24h)")).toBeTruthy());

    expect(screen.getByText("unknown").getAttribute("title")).toBe(NO_LOG);
    expect(screen.getByText("Healthy")).toBeTruthy();
    expect(container.textContent).not.toContain("A10");
  });

  test("with the log the row shows the count and the last crash", async () => {
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    const { container } = renderCard(
      payload({
        restarts: {
          count24h: 2,
          unknownReason: null,
          loopBasis: "crashes",
          lastCrash: { exitClass: "crash", cause: "unprompted", at },
        },
      })
    );
    await waitFor(() => expect(screen.getByText("Restarts (24h)")).toBeTruthy());

    expect(container.textContent).toContain("Restarts (24h)2");
    expect(screen.getByText("Last exit")).toBeTruthy();
    expect(screen.getByText(/^crash · /)).toBeTruthy();
  });

  test("a restart loop shows the A10 banner and the card is not Healthy", async () => {
    renderCard(
      payload({
        restarts: { count24h: 5, unknownReason: null, loopBasis: "crashes", lastCrash: null },
        anomalies: { ...QUIET_ANOMALIES, a10RestartLoop: true },
      })
    );
    await waitFor(() => expect(screen.getByText(/A10/)).toBeTruthy());

    expect(screen.getByText(/A10/).textContent).toContain("more than 3 crashes in the last hour");
    expect(screen.getByText("Restart loop")).toBeTruthy();
    expect(screen.queryByText("Healthy")).toBeNull();
  });

  test("a payload with no restart block (an older server) renders no restart row", async () => {
    const { container } = renderCard(payload());
    await waitFor(() => expect(screen.getByText("Health check")).toBeTruthy());

    expect(container.textContent).not.toContain("Restarts");
  });
});
