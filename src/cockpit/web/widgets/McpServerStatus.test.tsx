/**
 * McpServerStatus card (mt#5480): the anomaly remedy follows the declared
 * platform, CPU/memory rows are gone, and the Restarts row appears only when
 * the adapter reported a count.
 *
 * Run via: bun run test:components
 */
import { describe, test, expect, afterEach } from "bun:test";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { McpServerStatus } from "./McpServerStatus";

const originalFetch = globalThis.fetch;

function payload(over: Record<string, unknown> = {}) {
  return {
    health: {
      ok: true,
      statusCode: 200,
      lastProbeAt: "2026-12-19T22:00:00Z",
      consecutiveFailureMs: 0,
    },
    lastDowntimeAt: null,
    uptime24hPct: 100,
    deploy: null,
    recentErrors: [],
    metrics: null,
    target: {
      platform: "local",
      healthUrl: "http://127.0.0.1:48765/health",
      remedy: "Restart the local daemon: minsky mcp restart --execute.",
    },
    anomalies: { m1HealthFailing: false, m2DeployFailed: false, m3RestartLoop: false },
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
        <McpServerStatus />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("McpServerStatus", () => {
  test("M1 on a local target names the start command and never mentions Railway", async () => {
    const { container } = renderCard(
      payload({
        health: {
          ok: false,
          statusCode: 503,
          lastProbeAt: "2026-12-19T22:00:00Z",
          consecutiveFailureMs: 120_000,
        },
        anomalies: { m1HealthFailing: true, m2DeployFailed: false, m3RestartLoop: false },
      })
    );
    await waitFor(() => expect(container.textContent).toContain("M1"));
    expect(container.textContent).toContain("minsky mcp restart --execute");
    expect(container.textContent).not.toContain("Railway");
    expect(container.textContent).not.toContain("Hosted");
  });

  test("M1 on a railway target shows the Railway remedy", async () => {
    const { container } = renderCard(
      payload({
        target: {
          platform: "railway",
          healthUrl: "https://x/health",
          remedy: "Check Railway logs.",
        },
        anomalies: { m1HealthFailing: true, m2DeployFailed: false, m3RestartLoop: false },
      })
    );
    await waitFor(() => expect(container.textContent).toContain("Check Railway logs."));
  });

  test("renders no CPU or Memory rows, and no dash-only Restarts row when metrics are absent", async () => {
    const { container } = renderCard(payload());
    await waitFor(() => expect(screen.getByText("Health check")).toBeTruthy());
    expect(container.textContent).not.toContain("CPU");
    expect(container.textContent).not.toContain("Memory");
    expect(container.textContent).not.toContain("Restarts");
  });

  test("renders the Restarts row when the adapter reported a count", async () => {
    const { container } = renderCard(payload({ metrics: { restartCount24h: 2 } }));
    await waitFor(() => expect(container.textContent).toContain("Restarts (24h)"));
  });
});
