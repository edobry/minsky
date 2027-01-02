/**
 * ServicesPage (mt#5482): every service card renders from healthy payloads —
 * the page exists because the home page shows none of them while healthy.
 */
import { describe, test, expect, afterEach, beforeEach } from "bun:test";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ServicesPage, SERVICES } from "./ServicesPage";
import { ProjectProvider } from "../lib/project-context";
import { stubProjectsRoute } from "../lib/test-support/projects";

const originalFetch = globalThis.fetch;

const NOW = "2026-07-17T00:00:00Z";

const MCP_PAYLOAD = {
  health: { ok: true, statusCode: 200, lastProbeAt: NOW, consecutiveFailureMs: 0 },
  lastDowntimeAt: null,
  uptime24hPct: 99.9,
  deploy: {
    commitHash: "abcdef1234567",
    commitMessage: "feat: x",
    lastDeployAt: NOW,
    status: "SUCCESS",
  },
  recentErrors: [],
  metrics: { restartCount24h: 0 },
  anomalies: { m1HealthFailing: false, m2DeployFailed: false, m3RestartLoop: false },
};

const REVIEWER_PAYLOAD = {
  health: {
    ok: true,
    statusCode: 200,
    lastProbeAt: NOW,
    inflightCount: 0,
    provider: "openai",
    model: "gpt-test",
    tier2Enabled: true,
  },
  db: {
    reviewCount24h: 132,
    failureCount24h: 0,
    lastError: null,
    recentTaskIds: [],
    avgLatencyMs: 57_000,
    p95LatencyMs: 90_000,
    staleInflightCount: 0,
    rateLimitHitCount24h: 0,
    lastWebhookReceivedAt: NOW,
    medianTokens24h: 1000,
    medianTokens7d: 1000,
    medianCostUsd24h: null,
    medianCostUsd7d: null,
    cacheHitRatio24h: 0.5,
    verdictCounts24h: { approve: 1, requestChanges: 1, comment: 0 },
    verdictCounts7d: { approve: 1, requestChanges: 1, comment: 0 },
    queryFailureCount: 0,
    queryTotalCount: 6,
  },
  anomalies: {
    a1ServiceUnreachable: false,
    a2StaleInflight: false,
    a3FailureRateSpike: false,
    a4LatencyRegression: false,
    a5CostTrend: false,
    a6VerdictDrift: false,
  },
};

const EMBEDDINGS_PAYLOAD = {
  status: "healthy",
  provider: "openai",
  errorCount24h: 0,
  degradedReason: null,
  lastErrorAt: null,
  coverage: {
    tasks: { indexed: 10, total: 10 },
    memories: { indexed: 4, total: 5 },
  },
};

const DAEMON_COMMIT = "47c5bd158b7f5d3150a082aa4aebbe5b1511a904";

/** The shape both daemon cards read; the ops one adds `loops`. */
const DAEMON_PAYLOAD = {
  health: { ok: true, statusCode: 200, lastProbeAt: NOW, downForMs: 0 },
  target: { platform: "local", healthUrl: "http://127.0.0.1:1/health", remedy: "Restart it." },
  runtime: {
    reachability: {
      process: { url: "http://127.0.0.1:1/health", ok: true, statusCode: 200 },
      public: null,
    },
    runningCommit: DAEMON_COMMIT,
    startedAt: NOW,
    checkout: null,
    schema: null,
    anomalies: { publicUnreachable: false, restartOverdue: false, schemaNotCurrent: false },
  },
  restarts: { count24h: 2, unknownReason: null, loopBasis: "crashes", lastCrash: null },
  anomalies: {
    daemonDown: false,
    restartLoop: false,
    restartOverdue: false,
    schemaNotCurrent: false,
    publicUnreachable: false,
  },
};

const OPS_PAYLOAD = {
  ...DAEMON_PAYLOAD,
  loops: [
    {
      name: "package-lifecycle",
      enabled: true,
      mode: "dry-run",
      isRunning: false,
      intervalMs: 900_000,
      lastStartedAt: NOW,
      lastRunAt: NOW,
      lastErrorAt: null,
      errorCount: 0,
      erroring: false,
      overdue: false,
      overdueByMs: null,
    },
  ],
  anomalies: { ...DAEMON_PAYLOAD.anomalies, loopErroring: false, loopOverdue: false },
};

function stubHealthy(hostSleep: unknown = { state: "none" }) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/host-sleep") {
      return hostSleep instanceof Response ? hostSleep : Response.json(hostSleep);
    }
    const json = (payload: unknown) =>
      new Response(JSON.stringify({ state: "ok", payload }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    if (url.includes("/api/widget/mcp-server-status/data")) return json(MCP_PAYLOAD);
    if (url.includes("/api/widget/reviewer-bot-status/data")) return json(REVIEWER_PAYLOAD);
    if (url.includes("/api/widget/embeddings-health/data")) return json(EMBEDDINGS_PAYLOAD);
    if (url.includes("/api/widget/ops-daemon-status/data")) return json(OPS_PAYLOAD);
    if (url.includes("/api/widget/cockpit-daemon-status/data")) return json(DAEMON_PAYLOAD);
    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as unknown as typeof fetch;
  stubProjectsRoute();
}

function renderServices(path = "/services") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <ProjectProvider>
          <ServicesPage />
        </ProjectProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  cleanup();
});

const UNAVAILABLE = "Host sleep data unavailable.";

describe("ServicesPage", () => {
  test("links directly to Reviewer", () => {
    stubHealthy();
    renderServices();
    expect(screen.getByRole("link", { name: "Open Reviewer" }).getAttribute("href")).toBe(
      "/reviewer"
    );
  });

  test("shows the local date, time and length of a host sleep", async () => {
    const sleptAtMs = Date.parse(NOW);
    stubHealthy({ state: "recorded", sleptAtMs, wokeAtMs: sleptAtMs + 180_000 });
    renderServices();
    const line = await screen.findByText(/Mac last slept/);
    expect(line.textContent).toContain(
      new Date(sleptAtMs).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
    );
    expect(line.textContent).toContain("for 3m");
    expect(line.textContent).toContain("macOS kernel");
  });

  test("reports a successful empty sample", async () => {
    stubHealthy();
    renderServices();
    expect(await screen.findByText("No Mac sleep recorded since boot.")).toBeDefined();
  });

  test("an incomplete interval is unavailable", async () => {
    stubHealthy({ state: "recorded", sleptAtMs: Date.parse(NOW) });
    renderServices();
    expect(await screen.findByText(UNAVAILABLE)).toBeDefined();
  });

  test("a failed sleep request does not hide service health", async () => {
    stubHealthy(new Response(null, { status: 503 }));
    renderServices();
    expect(await screen.findByText(UNAVAILABLE)).toBeDefined();
    expect(await screen.findByText(/package-lifecycle/)).toBeDefined();
  });

  test("every card settles to healthy content, none crashed", async () => {
    stubHealthy();
    const { container } = renderServices();
    expect(screen.getByRole("heading", { name: "Services" })).toBeDefined();
    expect(SERVICES.map((s) => s.id)).toEqual([
      "mcp-server-status",
      "reviewer-bot-status",
      "ops-daemon-status",
      "cockpit-daemon-status",
      "embeddings-health",
    ]);
    const section = (id: string) => container.querySelector(`#${id}`) as HTMLElement;

    // MCP: its own uptime figure, which only renders from a settled payload.
    await waitFor(() => expect(section("mcp-server-status").textContent).toContain("99.9%"));
    expect(section("mcp-server-status").textContent).toContain("Healthy");
    // Reviewer: provider, model and the 24h review count from the db block.
    await waitFor(() => expect(section("reviewer-bot-status").textContent).toContain("gpt-test"));
    expect(section("reviewer-bot-status").textContent).toContain("Healthy");
    expect(section("reviewer-bot-status").textContent).toContain("132");
    // Ops daemon: a loop row, which only renders from a settled payload.
    await waitFor(() =>
      expect(section("ops-daemon-status").textContent).toContain("package-lifecycle")
    );
    expect(section("ops-daemon-status").textContent).toContain("Healthy");
    expect(section("ops-daemon-status").textContent).toContain("dry-run");
    // Cockpit daemon: the commit it runs, and no loops of its own.
    await waitFor(() =>
      expect(section("cockpit-daemon-status").textContent).toContain(DAEMON_COMMIT.slice(0, 7))
    );
    expect(section("cockpit-daemon-status").textContent).toContain("Healthy");
    expect(section("cockpit-daemon-status").textContent).not.toContain("Loops");
    // Embeddings: coverage rows.
    await waitFor(() => expect(section("embeddings-health").textContent).toContain("10/10"));
    expect(section("embeddings-health").textContent).toContain("Healthy");

    // No card fell back to its crash boundary.
    expect(container.textContent).not.toContain("crashed");
  });
});

describe("ServicesPage fragment scroll", () => {
  const OriginalResizeObserver = globalThis.ResizeObserver;
  const originalScrollIntoView = Element.prototype.scrollIntoView;
  let resizeCallbacks: Array<(changed: Element) => void> = [];
  let scrolledIds: string[] = [];

  beforeEach(() => {
    resizeCallbacks = [];
    scrolledIds = [];
    globalThis.ResizeObserver = class {
      private observed = new Set<Element>();

      constructor(cb: () => void) {
        resizeCallbacks.push((changed) => {
          if (this.observed.has(changed)) cb();
        });
      }
      observe(element: Element) {
        this.observed.add(element);
      }
      unobserve(element: Element) {
        this.observed.delete(element);
      }
      disconnect() {
        resizeCallbacks = [];
      }
    } as unknown as typeof ResizeObserver;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolledIds.push(this.id);
    };
  });

  afterEach(() => {
    globalThis.ResizeObserver = OriginalResizeObserver;
    Element.prototype.scrollIntoView = originalScrollIntoView;
  });

  test("a wrapped host reading moves the card even when the grid size stays fixed", async () => {
    stubHealthy();
    renderServices("/services#reviewer-bot-status");
    const header = screen.getByRole("banner");
    await waitFor(() => expect(scrolledIds).toEqual(["reviewer-bot-status"]));

    resizeCallbacks.forEach((notify) => notify(header));
    expect(scrolledIds).toEqual(["reviewer-bot-status", "reviewer-bot-status"]);

    window.dispatchEvent(new Event("wheel"));
    resizeCallbacks.forEach((notify) => notify(header));
    expect(scrolledIds.length).toBe(2);
  });

  test("a cold fragment visit re-aligns when the layout grows, until the reader scrolls", async () => {
    stubHealthy();
    const { container } = renderServices("/services#embeddings-health");
    await waitFor(() => expect(scrolledIds).toEqual(["embeddings-health"]));
    const grid = container.querySelector("#embeddings-health")?.parentElement;
    if (!grid) throw new Error("Missing services grid");

    // Cards finish loading and the grid grows: the target is re-aligned.
    resizeCallbacks.forEach((cb) => cb(grid));
    expect(scrolledIds).toEqual(["embeddings-health", "embeddings-health"]);

    // The reader scrolls: later resizes (polling refreshes) must not snap back.
    window.dispatchEvent(new Event("wheel"));
    resizeCallbacks.forEach((cb) => cb(grid));
    expect(scrolledIds.length).toBe(2);
  });
});
