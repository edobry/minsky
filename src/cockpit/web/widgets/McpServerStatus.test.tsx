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

  test("without the tray log the Restarts row reads unknown, never 0, with the reason", async () => {
    const reason = "the tray app has written no log on this machine";
    const { container } = renderCard(
      payload({
        metrics: { restartCount24h: null },
        restarts: { count24h: null, unknownReason: reason, loopBasis: "crashes", lastCrash: null },
      })
    );
    await waitFor(() => expect(screen.getByText("Restarts (24h)")).toBeTruthy());

    expect(screen.getByText("unknown").getAttribute("title")).toBe(reason);
    expect(container.textContent).not.toContain("M3");
  });

  test("with the log the card shows the count, the last crash and the M3 banner naming crashes", async () => {
    const at = new Date(Date.now() - 2 * 60_000).toISOString();
    const { container } = renderCard(
      payload({
        metrics: { restartCount24h: 5 },
        restarts: {
          count24h: 5,
          unknownReason: null,
          loopBasis: "crashes",
          lastCrash: { exitClass: "crash", cause: "unprompted", at },
        },
        anomalies: { m1HealthFailing: false, m2DeployFailed: false, m3RestartLoop: true },
      })
    );
    await waitFor(() => expect(screen.getByText("Restarts (24h)")).toBeTruthy());

    expect(container.textContent).toContain("Restarts (24h)5");
    expect(screen.getByText("Last exit")).toBeTruthy();
    expect(container.textContent).toContain("M3 — Restart loop: more than 3 crashes");
    expect(container.textContent).not.toContain("CPU");
    expect(container.textContent).not.toContain("Memory");
  });
});

describe("McpServerStatus runtime rows (mt#5483)", () => {
  const STARTED = "2026-12-19T22:55:47.398Z";
  const RUNNING = "c4773be4f98c00b5f1ec72522b0fa3254f2abdde";
  const runtime = {
    reachability: {
      process: { url: "http://127.0.0.1:48765/health", ok: true, statusCode: 200 },
      public: null,
    },
    runningCommit: RUNNING,
    startedAt: STARTED,
    checkout: {
      state: "current",
      head: RUNNING,
      behindForMs: null,
      waiting: null,
      restartExpectedWithinSeconds: 120,
      restartCommand: "minsky mcp restart --execute",
    },
    schema: { state: "current" },
    anomalies: { publicUnreachable: false, restartOverdue: false, schemaNotCurrent: false },
  };

  test("shows the running commit, start, checkout and schema, and drops the rows that would repeat them", async () => {
    renderCard(
      payload({
        runtime,
        deploy: {
          commitHash: RUNNING,
          commitMessage: null,
          lastDeployAt: STARTED,
          status: "SUCCESS",
        },
      })
    );
    await waitFor(() => expect(screen.getByText("Running commit")).toBeTruthy());
    expect(screen.getByText(RUNNING.slice(0, 7))).toBeTruthy();
    expect(screen.getByText("Started")).toBeTruthy();
    expect(screen.getByText("Checkout")).toBeTruthy();
    expect(screen.getByText("Schema")).toBeTruthy();
    expect(screen.queryByText("Public URL")).toBeNull();
    expect(screen.queryByText("Version")).toBeNull();
    expect(screen.queryByText("Last deploy")).toBeNull();
    expect(screen.queryByText(/CPU|Memory/)).toBeNull();
  });

  test("a deploy record that says something else keeps its rows", async () => {
    renderCard(
      payload({
        runtime: { ...runtime, runningCommit: null },
        deploy: {
          commitHash: "abcdef1234567890",
          commitMessage: "ship it",
          lastDeployAt: "2026-12-19T20:00:00.000Z",
          status: "SUCCESS",
        },
      })
    );
    await waitFor(() => expect(screen.getByText("Last deploy")).toBeTruthy());
    expect(screen.getByText("Version")).toBeTruthy();
    expect(screen.getByText("abcdef1")).toBeTruthy();
  });

  test("a deploy of a different commit from the running one keeps its Version row", async () => {
    renderCard(
      payload({
        runtime,
        deploy: {
          commitHash: "abcdef1234567890",
          commitMessage: "next build",
          lastDeployAt: "2026-12-19T23:40:00.000Z",
          status: "FAILED",
        },
      })
    );
    await waitFor(() => expect(screen.getByText("Running commit")).toBeTruthy());
    expect(screen.getByText(RUNNING.slice(0, 7))).toBeTruthy();
    expect(screen.getByText("Version")).toBeTruthy();
    expect(screen.getByText("abcdef1")).toBeTruthy();
  });

  test("an overdue restart shows the M5 banner with the start command", async () => {
    renderCard(
      payload({
        runtime: {
          ...runtime,
          checkout: {
            ...runtime.checkout,
            state: "behind",
            head: "177d43b12d0b",
            behindForMs: 200_000,
          },
          anomalies: { ...runtime.anomalies, restartOverdue: true },
        },
        anomalies: {
          m1HealthFailing: false,
          m2DeployFailed: false,
          m3RestartLoop: false,
          m5RestartOverdue: true,
        },
      })
    );
    await waitFor(() => expect(screen.getByText(/M5/)).toBeTruthy());
    expect(screen.getByText(/M5/).textContent).toContain("minsky mcp restart --execute");
    expect(screen.getByText("behind for 3m")).toBeTruthy();
    expect(screen.getByText("Out of date")).toBeTruthy();
    expect(screen.queryByText("Healthy")).toBeNull();
  });
});
