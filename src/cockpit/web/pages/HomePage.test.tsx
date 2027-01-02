/**
 * Tests for the triage-radiator home page (mt#2881).
 *
 * Pure coverage: fleet counting, per-subsystem anomaly predicates. Component
 * coverage: all-healthy renders the single calm substrate line and zero
 * status cards; a degraded subsystem expands to its full card while the rest
 * stay on the calm line; receipts (uptime/version/credentials) never render
 * on home.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { render, screen, cleanup, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { HomePage, countFleet, isSubsystemAnomalous } from "./HomePage";
import type { WidgetData } from "../lib/widget-client";
import { ProjectProvider } from "../lib/project-context";
import { PEEZOMBIE_PROJECT, stubProjectsRoute } from "../lib/test-support/projects";

// ---------------------------------------------------------------------------
// Pure predicates
// ---------------------------------------------------------------------------

const ok = (payload: unknown): WidgetData => ({ state: "ok", payload });

describe("countFleet", () => {
  test("counts attention-relevant liveness only — exited/orphaned/null are not alarms", () => {
    const now = new Date("2026-07-17T12:00:00Z").getTime();
    const counts = countFleet(
      ok({
        agents: [
          { liveness: "healthy" },
          { liveness: "healthy" },
          { liveness: "idle" },
          // Recently-stale: inside the 24h window — counts.
          { liveness: "stale", lastActivityAt: "2026-07-17T02:00:00Z" },
          // Long-dead stale husk: outside the window — ignored.
          { liveness: "stale", lastActivityAt: "2026-04-21T08:02:47Z" },
          { liveness: "exited" },
          { liveness: "orphaned" },
          { liveness: null },
        ],
      }),
      now
    );
    expect(counts).toEqual({ working: 2, idle: 1, stale: 1, total: 4 });
  });

  test("returns null for degraded/missing data", () => {
    expect(countFleet(undefined)).toBeNull();
    expect(countFleet({ state: "degraded", reason: "x" })).toBeNull();
  });
});

describe("isSubsystemAnomalous", () => {
  test("widget-level degraded state is always anomalous", () => {
    expect(
      isSubsystemAnomalous("embeddings-health", { state: "degraded", reason: "db down" })
    ).toBe(true);
  });

  test("mcp: anomaly flags or failed health probe", () => {
    const healthy = ok({
      anomalies: {
        m1HealthFailing: false,
        m2DeployFailed: false,
        m3RestartLoop: false,
        m5RestartOverdue: false,
        m6SchemaNotCurrent: false,
        m7PublicUnreachable: false,
      },
      health: { ok: true },
    });
    expect(isSubsystemAnomalous("mcp-server-status", healthy)).toBe(false);
    const crashLoop = ok({
      anomalies: {
        m1HealthFailing: false,
        m2DeployFailed: false,
        m3RestartLoop: true,
        m5RestartOverdue: false,
        m6SchemaNotCurrent: false,
        m7PublicUnreachable: false,
      },
      health: { ok: true },
    });
    expect(isSubsystemAnomalous("mcp-server-status", crashLoop)).toBe(true);
  });

  test("reviewer: per-cycle query failures are anomalous (mt#2758 — never healthy zeros)", () => {
    expect(isSubsystemAnomalous("reviewer-bot-status", ok({ db: { queryFailureCount: 0 } }))).toBe(
      false
    );
    expect(isSubsystemAnomalous("reviewer-bot-status", ok({ db: { queryFailureCount: 3 } }))).toBe(
      true
    );
  });

  test("reviewer: unreachable service is anomalous even with zero query failures (mt#5481)", () => {
    expect(
      isSubsystemAnomalous(
        "reviewer-bot-status",
        ok({
          health: { ok: false },
          anomalies: { a1ServiceUnreachable: true },
          db: { queryFailureCount: 0 },
        })
      )
    ).toBe(true);
    // health probe not ok alone (no flags) still counts
    expect(
      isSubsystemAnomalous(
        "reviewer-bot-status",
        ok({ health: { ok: false }, anomalies: {}, db: { queryFailureCount: 0 } })
      )
    ).toBe(true);
  });

  test("reviewer: outage flags (stale in-flight, failure-rate spike) are anomalous", () => {
    for (const flag of ["a2StaleInflight", "a3FailureRateSpike"]) {
      expect(
        isSubsystemAnomalous(
          "reviewer-bot-status",
          ok({
            health: { ok: true },
            anomalies: { a1ServiceUnreachable: false, [flag]: true },
            db: { queryFailureCount: 0 },
          })
        )
      ).toBe(true);
    }
  });

  test("reviewer: trend flags expand the card too, matching the card's banners", () => {
    for (const flag of ["a4LatencyRegression", "a5CostTrend", "a6VerdictDrift"]) {
      expect(
        isSubsystemAnomalous(
          "reviewer-bot-status",
          ok({
            health: { ok: true },
            anomalies: { a1ServiceUnreachable: false, [flag]: true },
            db: { queryFailureCount: 0 },
          })
        )
      ).toBe(true);
    }
  });

  test("reviewer: healthy payload (all flags false) is not anomalous", () => {
    expect(
      isSubsystemAnomalous(
        "reviewer-bot-status",
        ok({
          health: { ok: true },
          anomalies: {
            a1ServiceUnreachable: false,
            a2StaleInflight: false,
            a3FailureRateSpike: false,
            a4LatencyRegression: false,
            a5CostTrend: false,
            a6VerdictDrift: false,
          },
          db: { queryFailureCount: 0 },
        })
      )
    ).toBe(false);
  });

  test("embeddings: any non-healthy provider status", () => {
    expect(isSubsystemAnomalous("embeddings-health", ok({ status: "healthy" }))).toBe(false);
    expect(isSubsystemAnomalous("embeddings-health", ok({ status: "degraded" }))).toBe(true);
    expect(isSubsystemAnomalous("embeddings-health", ok({ status: "exhausted" }))).toBe(true);
  });

  test("ops and cockpit daemons: any anomaly flag, and not a single missed probe", () => {
    const calm = {
      daemonDown: false,
      restartLoop: false,
      restartOverdue: false,
      schemaNotCurrent: false,
      publicUnreachable: false,
      loopErroring: false,
      loopOverdue: false,
    };
    const daemon = (healthOk: boolean, anomalies: Record<string, boolean>) =>
      ok({ health: { ok: healthOk }, anomalies });
    for (const id of ["ops-daemon-status", "cockpit-daemon-status"] as const) {
      expect(isSubsystemAnomalous(id, daemon(true, calm))).toBe(false);
      // The daemon restarting itself onto new code: unanswered, not yet "down".
      expect(isSubsystemAnomalous(id, daemon(false, calm))).toBe(false);
      expect(isSubsystemAnomalous(id, daemon(false, { ...calm, daemonDown: true }))).toBe(true);
      expect(isSubsystemAnomalous(id, daemon(true, { ...calm, restartLoop: true }))).toBe(true);
    }
    const ops = "ops-daemon-status";
    expect(isSubsystemAnomalous(ops, daemon(true, { ...calm, loopErroring: true }))).toBe(true);
    expect(isSubsystemAnomalous(ops, daemon(true, { ...calm, loopOverdue: true }))).toBe(true);
  });

  test("loading (no data yet) is not an anomaly", () => {
    expect(isSubsystemAnomalous("mcp-server-status", undefined)).toBe(false);
  });

  test("malformed ok-payload is treated like loading, not an alarm (PR #2021 R1)", () => {
    expect(isSubsystemAnomalous("mcp-server-status", ok(null))).toBe(false);
    expect(isSubsystemAnomalous("embeddings-health", ok("garbage"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

const originalFetch = globalThis.fetch;

const CALM_DAEMON_ANOMALIES = {
  daemonDown: false,
  restartLoop: false,
  restartOverdue: false,
  schemaNotCurrent: false,
  publicUnreachable: false,
};

/** A calm daemon card payload; `anomalies` overrides individual flags. */
function daemonPayload(anomalies: Record<string, boolean> = {}) {
  return {
    health: { ok: true, statusCode: 200, lastProbeAt: "2026-07-17T00:00:00Z", downForMs: 0 },
    restarts: null,
    anomalies: { ...CALM_DAEMON_ANOMALIES, ...anomalies },
  };
}

const ERRORING_LOOP = {
  name: "package-lifecycle",
  enabled: true,
  mode: "dry-run",
  isRunning: false,
  intervalMs: 900_000,
  lastStartedAt: "2026-07-17T00:00:00Z",
  lastRunAt: null,
  lastErrorAt: "2026-07-17T00:00:00Z",
  errorCount: 2,
  erroring: true,
  overdue: false,
  overdueByMs: null,
};

const healthyMcp = {
  state: "ok",
  payload: {
    health: { ok: true },
    anomalies: {
      m1HealthFailing: false,
      m2DeployFailed: false,
      m3RestartLoop: false,
      m5RestartOverdue: false,
      m6SchemaNotCurrent: false,
      m7PublicUnreachable: false,
    },
  },
};

const healthyReviewerFlags = {
  a1ServiceUnreachable: false,
  a2StaleInflight: false,
  a3FailureRateSpike: false,
  a4LatencyRegression: false,
  a5CostTrend: false,
  a6VerdictDrift: false,
  a7RestartOverdue: false,
  a8SchemaNotCurrent: false,
  a9WebhooksNotArriving: false,
  a10RestartLoop: false,
};

const completeServiceSamples = [
  ["mcp-server-status", "MCP", healthyMcp.payload],
  [
    "reviewer-bot-status",
    "reviewer",
    { health: { ok: true }, anomalies: healthyReviewerFlags, db: { queryFailureCount: 0 } },
  ],
  [
    "ops-daemon-status",
    "ops",
    { ...daemonPayload({ loopErroring: false, loopOverdue: false }), loops: [] },
  ],
  ["cockpit-daemon-status", "cockpit", daemonPayload()],
] as const;

interface StubOptions {
  override?: { id: string; payload: unknown };
  incomplete?: "reviewer" | "ops";
  mcpRead?: () => Response | Promise<Response>;
  /** Makes the ops daemon report a loop whose last run failed. */
  opsLoopErroring?: boolean;
  embeddingsStatus?: "healthy" | "degraded";
  /** Scoped attention-widget totalPending — read whenever a `project=` param is present. */
  scopedPending?: number;
  /** Unscoped attention-widget totalPending — read for the deliberately-global fetch. */
  unscopedPending?: number;
  /** The lines of the list of main goals. Made up. */
  goalLines?: unknown[];
}

function stubHome({
  incomplete,
  override,
  mcpRead,
  embeddingsStatus = "healthy",
  scopedPending = 0,
  unscopedPending = 0,
  opsLoopErroring = false,
  goalLines = [],
}: StubOptions = {}) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    if (url.includes("/api/widget/attention/data")) {
      const totalPending = url.includes("project=") ? scopedPending : unscopedPending;
      return json({ state: "ok", payload: { totalPending } });
    }
    if (url.includes("/api/asks")) return json({ asks: [] });
    if (url.includes("/api/standing-goals"))
      return json({
        list: {
          lookedAtMs: 1,
          state: "looked",
          goals: goalLines.length,
          toldWaiting: 0,
          messages: "on",
          lines: goalLines,
          notes: [],
        },
        now: 2,
        staleAfterMs: 5_400_000,
      });
    if (url.includes("/api/widget/agents/data"))
      return json(ok({ agents: [{ liveness: "healthy" }, { liveness: "idle" }] }));
    if (override && url.includes(`/api/widget/${override.id}/data`))
      return json(ok(override.payload));
    if (mcpRead && url.includes("/api/widget/mcp-server-status/data")) return mcpRead();
    if (url.includes("/api/widget/mcp-server-status/data"))
      return json(
        ok({
          anomalies: {
            m1HealthFailing: false,
            m2DeployFailed: false,
            m3RestartLoop: false,
            m5RestartOverdue: false,
            m6SchemaNotCurrent: false,
            m7PublicUnreachable: false,
          },
          health: { ok: true, latencyMs: 12, checkedAt: "2026-07-17T00:00:00Z" },
          deploy: null,
          recentErrors: [],
          metrics: null,
        })
      );
    if (url.includes("/api/widget/reviewer-bot-status/data"))
      // A successful DB read alone cannot establish that the Reviewer service answered.
      return json(
        ok({
          health: { ok: true },
          anomalies: healthyReviewerFlags,
          db: incomplete === "reviewer" ? null : { queryFailureCount: 0, queryTotalCount: 6 },
        })
      );
    if (url.includes("/api/widget/ops-daemon-status/data"))
      return json(
        ok({
          ...daemonPayload({ loopErroring: opsLoopErroring, loopOverdue: false }),
          loops: incomplete === "ops" ? null : opsLoopErroring ? [ERRORING_LOOP] : [],
        })
      );
    if (url.includes("/api/widget/cockpit-daemon-status/data")) return json(ok(daemonPayload()));
    if (url.includes("/api/widget/embeddings-health/data"))
      return json(
        ok({
          status: embeddingsStatus,
          provider: "openai",
          errorCount24h: embeddingsStatus === "healthy" ? 0 : 4,
          degradedReason: embeddingsStatus === "healthy" ? null : "circuit_breaker_open",
          lastErrorAt: null,
        })
      );
    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as unknown as typeof fetch;
  stubProjectsRoute();
}

function renderHome(
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ProjectProvider>
          <HomePage />
        </ProjectProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const PROJECT_STORAGE_KEY = "cockpit.project.v1";

/**
 * The slug these fixtures select must be one `stubProjectsRoute()`'s payload
 * actually knows (mt#4842). `ProjectProvider` falls back to "All projects"
 * when the persisted slug names no known project — a guard that was dead for
 * as long as `/api/projects` went unstubbed and `projectList` was always
 * empty, which is how an arbitrary slug used to keep the filter active here.
 */
const PEEZOMBIE_SLUG = PEEZOMBIE_PROJECT.slug;

// No pending Asks describes this one queue. It does not dismiss an unrelated alarm.
describe("HomePage (triage radiator)", () => {
  beforeEach(() => {
    try {
      localStorage.clear();
    } catch {
      /* jsdom/happy-dom always provides localStorage; ignore if not */
    }
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    cleanup();
  });

  test.each([
    ["reviewer-bot-status", "reviewer", { db: { queryFailureCount: 0 } }, "/reviewer"],
    [
      "ops-daemon-status",
      "ops",
      { health: { ok: false }, anomalies: CALM_DAEMON_ANOMALIES },
      "/services#ops-daemon-status",
    ],
    [
      "cockpit-daemon-status",
      "cockpit",
      { health: { ok: true }, anomalies: null },
      "/services#cockpit-daemon-status",
    ],
    ["embeddings-health", "embeddings", { status: "unknown" }, "/services#embeddings-health"],
    [
      "mcp-server-status",
      "MCP",
      { health: { ok: true }, anomalies: {} },
      "/services#mcp-server-status",
    ],
  ] as const)(
    "%s needs its own reading before claiming health",
    async (id, label, payload, href) => {
      stubHome({ override: { id, payload } });
      renderHome();
      const link = await screen.findByRole("link", { name: `${label} · Unavailable` });
      expect(link.getAttribute("href")).toBe(href);
      expect(screen.queryByTestId(`calm-link-${id}`)).toBeNull();
      expect(screen.queryByText(/Substrate healthy/)).toBeNull();
    }
  );

  test.each(["reviewer", "ops"] as const)(
    "a successful %s probe with missing stats is incomplete",
    async (incomplete) => {
      stubHome({ incomplete });
      renderHome();
      await screen.findByRole("link", { name: `${incomplete} · Unavailable` });
      expect(screen.queryByText(/Substrate healthy/)).toBeNull();
      expect(screen.getByTestId("substrate-calm-line").textContent).not.toContain(incomplete);
    }
  );

  for (const [id, label, payload] of completeServiceSamples) {
    for (const missing of Object.keys(payload.anomalies)) {
      test(`${label} with no ${missing} cannot certify health`, async () => {
        const anomalies = Object.fromEntries(
          Object.entries(payload.anomalies).filter(([key]) => key !== missing)
        );
        stubHome({ override: { id, payload: { ...payload, anomalies } } });
        renderHome();
        await screen.findByTestId("calm-link-embeddings-health");
        expect(screen.queryByTestId(`calm-link-${id}`)).toBeNull();
        expect(screen.getByRole("link", { name: `${label} · Unavailable` })).toBeDefined();
        expect(screen.queryByText(/Substrate healthy/)).toBeNull();
      });
    }
  }

  test("an explicit Reviewer alarm survives a missing flag and unavailable database stats", async () => {
    stubHome({
      override: {
        id: "reviewer-bot-status",
        payload: {
          health: { ok: false, statusCode: 503 },
          anomalies: { a1ServiceUnreachable: true },
          db: null,
        },
      },
    });
    renderHome();
    await screen.findByTestId("calm-link-embeddings-health");
    expect(screen.getByText(/A1 — Service unreachable/)).toBeDefined();
    expect(screen.getByRole("link", { name: "Open Reviewer" }).getAttribute("href")).toBe(
      "/reviewer"
    );
    expect(screen.queryByTestId("calm-link-reviewer-bot-status")).toBeNull();
  });

  const goodLoop = {
    ...ERRORING_LOOP,
    mode: null,
    lastErrorAt: null,
    errorCount: 0,
    erroring: false,
  };
  const opsSample = (loops: unknown, loopErroring = false) => ({
    id: "ops-daemon-status",
    payload: { ...daemonPayload({ loopErroring, loopOverdue: false }), loops },
  });

  test("a complete Ops loop is a valid reading even before the first run", async () => {
    stubHome({ override: opsSample([goodLoop]) });
    renderHome();
    await screen.findByText(/Substrate healthy/);
    expect(screen.getByTestId("calm-link-ops-daemon-status")).toBeDefined();
  });

  for (const [problem, row] of [
    ["null entry", null],
    ["missing fields", {}],
    ["non-boolean state", { ...goodLoop, overdue: "false" }],
    ["invalid interval", { ...goodLoop, intervalMs: 0 }],
    ["unusable time", { ...goodLoop, lastRunAt: "not a date" }],
    ["invalid name", { ...goodLoop, name: {} }],
    ["loop contradicts calm flags", ERRORING_LOOP],
  ] as const) {
    test(`an Ops loop with ${problem} cannot verify health`, async () => {
      stubHome({ override: opsSample([row]) });
      renderHome();
      await screen.findByTestId("calm-link-embeddings-health");
      expect(screen.queryByText(/Substrate healthy/)).toBeNull();
      expect(screen.queryByTestId("calm-link-ops-daemon-status")).toBeNull();
      expect(screen.getByRole("link", { name: "ops · Unavailable" }).getAttribute("href")).toBe(
        "/services#ops-daemon-status"
      );
    });
  }

  test("an Ops alarm with a malformed loop still links to the service", async () => {
    stubHome({ override: opsSample([goodLoop, null], true) });
    renderHome();
    await screen.findByTestId("calm-link-embeddings-health");
    expect(screen.getByRole("link", { name: "ops · Alarm" }).getAttribute("href")).toBe(
      "/services#ops-daemon-status"
    );
    expect(screen.queryByTestId("calm-link-ops-daemon-status")).toBeNull();
  });

  for (const [id, name, href, payload] of [
    [
      "mcp-server-status",
      "MCP",
      "/services#mcp-server-status",
      {
        health: { ok: true },
        anomalies: { m7PublicUnreachable: true },
      },
    ],
    [
      "reviewer-bot-status",
      "reviewer",
      "/reviewer",
      {
        health: { ok: true },
        anomalies: { a1ServiceUnreachable: true },
        db: { queryFailureCount: 1 },
      },
    ],
  ] as const) {
    test(`${name} keeps its alarm and destination when card data is partial`, async () => {
      stubHome({ override: { id, payload } });
      renderHome();
      await screen.findByTestId("calm-link-embeddings-health");
      expect(screen.getByRole("link", { name: `${name} · Alarm` }).getAttribute("href")).toBe(href);
      expect(screen.queryByText(/Substrate healthy|crashed/)).toBeNull();
      expect(screen.queryByTestId(`calm-link-${id}`)).toBeNull();
    });
  }

  test("a failed alarm card recovers on a new reading even while still in alarm", async () => {
    const partial = {
      health: { ok: false },
      anomalies: { a1ServiceUnreachable: true },
      db: { queryFailureCount: 1 },
    };
    stubHome({ override: { id: "reviewer-bot-status", payload: partial } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderHome(client);
    await screen.findByTestId("calm-link-embeddings-health");
    expect(screen.getByRole("link", { name: "reviewer · Alarm" }).getAttribute("href")).toBe(
      "/reviewer"
    );
    stubHome({ override: { id: "reviewer-bot-status", payload: { ...partial, db: null } } });
    await client.invalidateQueries({ queryKey: ["widget", "reviewer-bot-status"] });
    await screen.findByText(/A1 — Service unreachable/);
    expect(screen.getByRole("link", { name: "Open Reviewer" }).getAttribute("href")).toBe(
      "/reviewer"
    );
    expect(screen.queryByText(/Substrate healthy|crashed/)).toBeNull();
  });

  test("an alarm with missing card data still leads to its service", async () => {
    stubHome({
      override: { id: "mcp-server-status", payload: { anomalies: { m7PublicUnreachable: true } } },
    });
    renderHome();
    await screen.findByTestId("calm-link-embeddings-health");
    expect(screen.getByRole("link", { name: "MCP · Alarm" }).getAttribute("href")).toBe(
      "/services#mcp-server-status"
    );
    expect(screen.queryByTestId("calm-link-mcp-server-status")).toBeNull();
  });

  test("malformed values alone do not establish an alarm", () => {
    expect(
      isSubsystemAnomalous("ops-daemon-status", ok({ anomalies: { daemonDown: "false" } }))
    ).toBe(false);
    expect(
      isSubsystemAnomalous("reviewer-bot-status", ok({ db: { queryFailureCount: "2" } }))
    ).toBe(false);
    expect(isSubsystemAnomalous("embeddings-health", ok({ status: "unknown" }))).toBe(false);
  });

  test("a pending reading is neither a failure nor an all-clear", async () => {
    const gate = Promise.withResolvers<Response>();
    stubHome({ mcpRead: () => gate.promise });
    renderHome();
    await screen.findByTestId("calm-link-embeddings-health");
    expect(screen.queryByText(/Substrate healthy/)).toBeNull();
    expect(screen.queryByTestId("calm-link-mcp-server-status")).toBeNull();
    expect(screen.getByRole("link", { name: "MCP · Checking" }).getAttribute("href")).toBe(
      "/services#mcp-server-status"
    );
    gate.resolve(Response.json(healthyMcp));
    await screen.findByText(/Substrate healthy/);
    expect(screen.getByTestId("calm-link-mcp-server-status")).toBeDefined();
  });

  // mt#6808: both a parseable HTTP error and a failed read used to count as healthy.
  test.each([
    ["JSON error", () => Response.json({ error: "unavailable" }, { status: 503 })],
    ["healthy-looking 503", () => Response.json(healthyMcp, { status: 503 })],
    ["text error", () => new Response("unreadable", { status: 503 })],
    ["empty reading", () => Response.json(ok({}))],
    ["invalid envelope", () => Response.json({ payload: healthyMcp.payload })],
    ["transport failure", () => Promise.reject(new Error("Disconnected"))],
  ] as const)("withholds health on %s without diagnosing an outage", async (_, mcpRead) => {
    stubHome({ mcpRead });
    renderHome();
    await screen.findByTestId("calm-link-embeddings-health");
    const link = await screen.findByRole("link", { name: "MCP · Unavailable" });
    expect(link.getAttribute("href")).toBe("/services#mcp-server-status");
    expect(screen.queryByText(/Substrate healthy|MCP down/)).toBeNull();
    const line = screen.getByTestId("substrate-calm-line");
    expect(line.textContent).not.toContain("MCP");
    expect(line.querySelectorAll("[data-testid^=calm-link-]").length).toBe(4);
  });

  test("a failed refresh takes precedence over cached success until recovery", async () => {
    let failed = false;
    stubHome({
      mcpRead: () =>
        failed ? new Response("unavailable", { status: 503 }) : Response.json(healthyMcp),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderHome(client);
    await screen.findByText(/Substrate healthy/);
    const key = ["widget", "mcp-server-status"];
    failed = true;
    await client.invalidateQueries({ queryKey: key });
    await screen.findByRole("link", { name: "MCP · Unavailable" });
    expect(client.getQueryData<typeof healthyMcp>(key)).toEqual(healthyMcp);
    expect(screen.queryByText(/Substrate healthy/)).toBeNull();
    failed = false;
    await client.invalidateQueries({ queryKey: key });
    await screen.findByText(/Substrate healthy/);
    expect(screen.queryByText(/Unavailable/)).toBeNull();
  });

  test("an unreadable service does not hide an independent alarm", async () => {
    stubHome({ embeddingsStatus: "degraded", mcpRead: () => Response.json(ok(null)) });
    renderHome();
    await screen.findByText("circuit_breaker_open");
    await screen.findByRole("link", { name: "MCP · Unavailable" });
    const line = screen.getByTestId("substrate-calm-line");
    expect(line.querySelectorAll("[data-testid^=calm-link-]").length).toBe(3);
    expect(line.textContent).not.toMatch(/MCP|embeddings/);
  });

  test("all healthy: one calm substrate line, zero status cards, honest empty triage", async () => {
    stubHome();
    renderHome();
    await waitFor(() => {
      const line = screen.getByTestId("substrate-calm-line");
      expect(line.textContent).toContain("Substrate healthy");
      expect(line.textContent).toContain("MCP");
      expect(line.textContent).toContain("reviewer");
      expect(line.textContent).toContain("ops");
      expect(line.textContent).toContain("cockpit");
      expect(line.textContent).toContain("embeddings");
    });
    await waitFor(() => expect(screen.getByText("No pending Asks")).toBeDefined());
    // Receipts stay off the radiator (they live on /settings now).
    expect(screen.queryByText(/Uptime/i)).toBeNull();
    expect(screen.queryByText(/Credentials/)).toBeNull();
    expect(screen.queryByText(/Widgets loaded/i)).toBeNull();
  });

  test("the card of main goals is on the page, under its own heading (mt#6195)", async () => {
    stubHome();
    renderHome();
    const band = await screen.findByRole("region", { name: "Main goals" });
    await waitFor(() => expect(within(band).getByTestId("standing-goals")).toBeDefined());
    expect(within(band).getByText("Nothing stands still")).toBeDefined();
  });

  test("a goal that stands still is shown on the page, linked to its task (mt#6195)", async () => {
    stubHome({
      goalLines: [
        {
          kind: "stands-still",
          goalId: "mt#10",
          title: "Move the services",
          chat: "Area supervisor",
          sinceMs: 1,
          toldMs: 1,
          text: "Stands still since 11:00 (5 h). Its chat was told at 14:00, and nothing followed.",
          steps: [],
          askIds: [],
        },
      ],
    });
    renderHome();
    const band = await screen.findByRole("region", { name: "Main goals" });
    const line = await within(band).findByTestId("standing-goal-mt#10");
    expect(line.textContent).toContain("nothing followed");
    expect(line.querySelector('a[href="/tasks/mt%2310"]')).not.toBeNull();
    expect(within(band).queryByText("Nothing stands still")).toBeNull();
  });

  test("calm line links to Reviewer and the other service cards", async () => {
    stubHome();
    renderHome();
    await waitFor(() => expect(screen.getByTestId("substrate-calm-line")).toBeDefined());
    const href = (id: string) => screen.getByTestId(`calm-link-${id}`).getAttribute("href");
    expect(href("mcp-server-status")).toBe("/services#mcp-server-status");
    // Reviewer now has a dedicated destination even when healthy.
    expect(href("reviewer-bot-status")).toBe("/reviewer");
    expect(href("embeddings-health")).toBe("/services#embeddings-health");
    expect(href("ops-daemon-status")).toBe("/services#ops-daemon-status");
    expect(href("cockpit-daemon-status")).toBe("/services#cockpit-daemon-status");
    const details = screen.getByText("details →");
    expect(details.getAttribute("href")).toBe("/services");
  });

  test("an ops loop whose last run failed expands the ops card and leaves the calm line", async () => {
    stubHome({ opsLoopErroring: true });
    renderHome();
    await waitFor(() =>
      expect(screen.getByText(/Last run failed: package-lifecycle/)).toBeDefined()
    );
    const line = screen.getByTestId("substrate-calm-line");
    expect(line.textContent).toContain("Otherwise healthy");
    expect(line.textContent).toContain("cockpit");
    expect(screen.queryByTestId("calm-link-ops-daemon-status")).toBeNull();
  });

  test("a degraded subsystem expands to its full card; the rest stay calm", async () => {
    stubHome({ embeddingsStatus: "degraded" });
    renderHome();
    // The embeddings card renders its degraded detail...
    await waitFor(() => expect(screen.getByText("circuit_breaker_open")).toBeDefined());
    // ...while the calm line covers the remaining healthy subsystems only.
    const line = screen.getByTestId("substrate-calm-line");
    expect(line.textContent).toContain("Otherwise healthy");
    expect(line.textContent).toContain("MCP");
    expect(line.textContent).not.toContain("embeddings");
  });

  test("fleet strip renders liveness counts linking to /agents", async () => {
    stubHome();
    renderHome();
    // FleetGauge (mt#2917) renders the digit and unit label as separate
    // styled spans (instrument-row treatment), so match on the gauge's
    // combined textContent rather than a single text node.
    await waitFor(() =>
      expect(screen.getByText((_, el) => el?.textContent === "1 working")).toBeDefined()
    );
    expect(screen.getByText((_, el) => el?.textContent === "1 idle")).toBeDefined();
    const strip = screen.getByLabelText("Fleet status — open agents");
    expect(strip.getAttribute("href")).toBe("/agents");
  });

  // -------------------------------------------------------------------------
  // Cross-project needs-you leak (mt#4794) — same three fixture states as
  // Rail.attention-elsewhere.test.tsx, on the home "Needs you" region.
  // -------------------------------------------------------------------------

  test("project filter active, scoped=0/unscoped=40: 'No pending Asks' plus a muted elsewhere line", async () => {
    localStorage.setItem(PROJECT_STORAGE_KEY, PEEZOMBIE_SLUG);
    stubHome({ scopedPending: 0, unscopedPending: 40 });
    renderHome();

    await waitFor(() => expect(screen.getByText("No pending Asks")).toBeDefined());
    const elsewhere = await screen.findByTestId("needs-you-elsewhere");
    expect(elsewhere.textContent).toBe("clear here — 40 pending in other projects →");
    expect(elsewhere.getAttribute("href")).toBe("/asks");
  });

  test("project filter active, scoped=N/unscoped=N (equal): no elsewhere line", async () => {
    localStorage.setItem(PROJECT_STORAGE_KEY, PEEZOMBIE_SLUG);
    stubHome({ scopedPending: 40, unscopedPending: 40 });
    renderHome();

    // Wait for the page's fetches to settle (the substrate calm line is the
    // slowest of the bunch) before asserting absence — otherwise a false
    // negative could just mean the queries haven't resolved yet. TriageBand's
    // own "No pending Asks" is unaffected either way here: this stub's
    // `/api/asks` route always returns an empty list, independent of the
    // attention-widget `scopedPending`/`unscopedPending` fixture values.
    await waitFor(() => expect(screen.getByTestId("substrate-calm-line")).toBeDefined());
    expect(screen.queryByTestId("needs-you-elsewhere")).toBeNull();
  });

  test("All-projects selected, pending=40: never renders an elsewhere line", async () => {
    // No persisted slug => All projects.
    stubHome({ scopedPending: 40, unscopedPending: 40 });
    renderHome();

    await waitFor(() => expect(screen.getByTestId("substrate-calm-line")).toBeDefined());
    expect(screen.queryByTestId("needs-you-elsewhere")).toBeNull();
  });
});
