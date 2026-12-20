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

const originalFetch = globalThis.fetch;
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

function renderCard(p: unknown) {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ state: "ok", payload: p }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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
  globalThis.fetch = originalFetch;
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
