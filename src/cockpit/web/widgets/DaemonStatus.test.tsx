/**
 * The ops-daemon and cockpit-daemon status cards (mt#5516): the shared runtime
 * and restart rows, one row per ops loop with its mode, and a banner for each
 * loop anomaly that names the loops it is about.
 *
 * Run via: bun run test:components
 */
import { describe, test, expect, afterEach } from "bun:test";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CockpitDaemonStatus, OpsDaemonStatus, formatInterval } from "./DaemonStatus";

const originalFetch = globalThis.fetch;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const COMMIT = "47c5bd158b7f5d3150a082aa4aebbe5b1511a904";
const OPS_URL = "http://127.0.0.1:48767/health";
const REMEDY = "Restart the local daemon: the tray menu's Ops daemon → Restart.";
const LIFECYCLE = "package-lifecycle";
const ADOPTION = "adoption-sweeper";

function isoAgo(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

const NO_ANOMALY = {
  daemonDown: false,
  restartLoop: false,
  restartOverdue: false,
  schemaNotCurrent: false,
  publicUnreachable: false,
  loopErroring: false,
  loopOverdue: false,
};

function loop(over: Record<string, unknown> = {}) {
  return {
    name: LIFECYCLE,
    enabled: true,
    mode: "dry-run",
    isRunning: false,
    intervalMs: 15 * MINUTE,
    lastStartedAt: isoAgo(5 * MINUTE),
    lastRunAt: isoAgo(5 * MINUTE),
    lastErrorAt: null,
    errorCount: 0,
    erroring: false,
    overdue: false,
    overdueByMs: null,
    ...over,
  };
}

function payload(over: Record<string, unknown> = {}) {
  return {
    health: { ok: true, statusCode: 200, lastProbeAt: isoAgo(0), downForMs: 0 },
    target: { platform: "local", healthUrl: OPS_URL, remedy: REMEDY },
    runtime: {
      reachability: { process: { url: OPS_URL, ok: true, statusCode: 200 }, public: null },
      runningCommit: COMMIT,
      startedAt: isoAgo(2 * HOUR),
      checkout: {
        state: "current",
        head: COMMIT,
        behindForMs: null,
        waiting: null,
        restartExpectedWithinSeconds: 120,
        restartCommand: "the tray menu's Ops daemon → Restart",
      },
      schema: null,
      anomalies: { publicUnreachable: false, restartOverdue: false, schemaNotCurrent: false },
    },
    restarts: { count24h: 7, unknownReason: null, loopBasis: "crashes", lastCrash: null },
    loops: [
      loop(),
      loop({ name: ADOPTION, enabled: false, intervalMs: 24 * HOUR, lastStartedAt: null }),
    ],
    anomalies: NO_ANOMALY,
    ...over,
  };
}

function renderCard(Card: React.ComponentType, body: unknown) {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Card />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const ok = (p: unknown) => ({ state: "ok", payload: p });

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("formatInterval", () => {
  test("uses the largest whole unit", () => {
    expect(formatInterval(15 * MINUTE)).toBe("15m");
    expect(formatInterval(90 * MINUTE)).toBe("90m");
    expect(formatInterval(HOUR)).toBe("1h");
    expect(formatInterval(24 * HOUR)).toBe("24h");
    expect(formatInterval(36 * HOUR)).toBe("36h");
    expect(formatInterval(5 * 24 * HOUR)).toBe("5d");
  });
});

describe("OpsDaemonStatus", () => {
  test("a healthy daemon shows the shared rows and each loop's mode, interval and last run", async () => {
    const { container } = renderCard(OpsDaemonStatus, ok(payload()));
    await waitFor(() => expect(screen.getByTestId("ops-loops")).toBeDefined());

    expect(container.textContent).toContain("Healthy");
    expect(container.textContent).toContain("200 OK");
    expect(container.textContent).toContain(COMMIT.slice(0, 7));
    expect(container.textContent).toContain("Restarts (24h)");
    expect(container.textContent).toContain("7");
    expect(container.textContent).toContain("current");

    const lifecycle = screen.getByTestId(`ops-loop-${LIFECYCLE}`).textContent ?? "";
    expect(lifecycle).toContain("dry-run");
    expect(lifecycle).toContain("enabled");
    expect(lifecycle).toContain("every 15m");
    expect(lifecycle).toContain("ran 5m ago");
    expect(lifecycle).toContain("0 errors");

    // A disabled loop carries the same details: what it would do if it were
    // enabled, its interval, and what it last did.
    const adoption = screen.getByTestId(`ops-loop-${ADOPTION}`).textContent ?? "";
    expect(adoption).toContain("disabled");
    expect(adoption).toContain("dry-run");
    expect(adoption).toContain("every 24h");
    expect(adoption).toContain("ran 5m ago");
    expect(adoption).toContain("0 errors");
  });

  test("a disabled loop keeps its mode, last run and failures, and is left out of the banner", async () => {
    const disabled = loop({
      name: ADOPTION,
      enabled: false,
      mode: "execute",
      intervalMs: 24 * HOUR,
      lastRunAt: isoAgo(3 * HOUR),
      lastErrorAt: isoAgo(2 * HOUR),
      errorCount: 2,
      erroring: true,
    });
    const { container } = renderCard(OpsDaemonStatus, ok(payload({ loops: [disabled] })));
    await waitFor(() => expect(screen.getByTestId(`ops-loop-${ADOPTION}`)).toBeDefined());
    const row = screen.getByTestId(`ops-loop-${ADOPTION}`).textContent ?? "";
    expect(row).toContain("disabled");
    expect(row).toContain("live");
    expect(row).toContain("ran 3h ago");
    expect(row).toContain("failed 2h ago");
    expect(row).toContain("2 errors");
    expect(container.textContent).not.toContain("Last run failed");
  });

  test("a disabled loop that has never run says so", async () => {
    const never = loop({ name: ADOPTION, enabled: false, lastStartedAt: null, lastRunAt: null });
    renderCard(OpsDaemonStatus, ok(payload({ loops: [never] })));
    await waitFor(() => expect(screen.getByTestId(`ops-loop-${ADOPTION}`)).toBeDefined());
    expect(screen.getByTestId(`ops-loop-${ADOPTION}`).textContent).toContain("not run yet");
  });

  // "execute" is what a cockpit server from before the rename still sends.
  for (const mode of ["live", "execute"]) {
    test(`a loop whose mode is ${mode} is labelled live and stands out`, async () => {
      renderCard(OpsDaemonStatus, ok(payload({ loops: [loop({ mode })] })));
      await waitFor(() => expect(screen.getByTestId(`ops-loop-${LIFECYCLE}`)).toBeDefined());
      const badge = screen.getByTestId(`ops-loop-mode-${LIFECYCLE}`);
      expect(badge.textContent).toBe("live");
      expect(badge.className).toContain("text-amber-500");
    });
  }

  test("a dry-run loop's badge does not stand out, and an off loop has none", async () => {
    const off = loop({ name: ADOPTION, enabled: false, mode: "off" });
    renderCard(OpsDaemonStatus, ok(payload({ loops: [loop(), off] })));
    await waitFor(() => expect(screen.getByTestId(`ops-loop-${ADOPTION}`)).toBeDefined());
    expect(screen.getByTestId(`ops-loop-mode-${LIFECYCLE}`).className).not.toContain("amber");
    expect(screen.queryByTestId(`ops-loop-mode-${ADOPTION}`)).toBeNull();
    expect(screen.getByTestId(`ops-loop-${ADOPTION}`).textContent).toContain("disabled");
  });

  test("an erroring loop raises a banner naming it, and the card is not Healthy", async () => {
    const { container } = renderCard(
      OpsDaemonStatus,
      ok(
        payload({
          loops: [loop({ erroring: true, lastErrorAt: isoAgo(2 * MINUTE), errorCount: 3 })],
          anomalies: { ...NO_ANOMALY, loopErroring: true },
        })
      )
    );
    await waitFor(() => expect(container.textContent).toContain("O5"));
    expect(container.textContent).toContain(`Last run failed: ${LIFECYCLE}`);
    expect(container.textContent).toContain("Loop needs attention");
    expect(container.textContent).not.toContain("Healthy");
    const row = screen.getByTestId(`ops-loop-${LIFECYCLE}`).textContent ?? "";
    expect(row).toContain("failed 2m ago");
    expect(row).toContain("3 errors");
  });

  test("an overdue loop raises a banner naming it and says by how much", async () => {
    const { container } = renderCard(
      OpsDaemonStatus,
      ok(
        payload({
          loops: [loop({ overdue: true, overdueByMs: 25 * MINUTE, lastRunAt: isoAgo(HOUR) })],
          anomalies: { ...NO_ANOMALY, loopOverdue: true },
        })
      )
    );
    await waitFor(() => expect(container.textContent).toContain("O6"));
    expect(container.textContent).toContain(`Past its own interval without starting: ${LIFECYCLE}`);
    expect(screen.getByTestId(`ops-loop-${LIFECYCLE}`).textContent).toContain("overdue by 25m");
  });

  test("a daemon that has stayed down shows the remedy and unknown loops", async () => {
    const { container } = renderCard(
      OpsDaemonStatus,
      ok(
        payload({
          health: { ok: false, statusCode: null, lastProbeAt: isoAgo(0), downForMs: 3 * MINUTE },
          loops: null,
          anomalies: { ...NO_ANOMALY, daemonDown: true },
        })
      )
    );
    await waitFor(() => expect(container.textContent).toContain("O1"));
    expect(container.textContent).toContain("Ops daemon not answering for 3m");
    expect(container.textContent).toContain(REMEDY);
    expect(container.textContent).toContain("Down");
    expect(container.textContent).toContain("no response");
    expect(container.textContent).toContain("Unknown while the daemon is not answering");
  });

  test("one missed probe is Unreachable without a banner", async () => {
    const { container } = renderCard(
      OpsDaemonStatus,
      ok(
        payload({
          health: { ok: false, statusCode: null, lastProbeAt: isoAgo(0), downForMs: 0 },
          loops: null,
        })
      )
    );
    await waitFor(() => expect(container.textContent).toContain("Unreachable"));
    expect(container.textContent).not.toContain("O1");
  });

  test("a degraded widget shows its reason", async () => {
    const { container } = renderCard(OpsDaemonStatus, {
      state: "degraded",
      reason: "ops daemon status unavailable",
    });
    await waitFor(() => expect(container.textContent).toContain("ops daemon status unavailable"));
  });
});

describe("CockpitDaemonStatus", () => {
  test("shows the shared rows and no loops section", async () => {
    const { loops: _loops, ...withoutLoops } = payload();
    const { container } = renderCard(CockpitDaemonStatus, ok(withoutLoops));
    await waitFor(() => expect(container.textContent).toContain("Running commit"));
    expect(container.textContent).toContain("Healthy");
    expect(container.textContent).toContain("Started");
    expect(container.textContent).toContain("Restarts (24h)");
    expect(container.textContent).not.toContain("Loops");
    expect(screen.queryByTestId("ops-loops")).toBeNull();
  });

  test("a daemon behind its checkout past the bound is Out of date under its own code", async () => {
    const base = payload();
    const { loops: _loops, ...withoutLoops } = base;
    const { container } = renderCard(
      CockpitDaemonStatus,
      ok({
        ...withoutLoops,
        runtime: {
          ...base.runtime,
          checkout: { ...base.runtime.checkout, state: "behind", behindForMs: 10 * MINUTE },
          anomalies: { ...base.runtime.anomalies, restartOverdue: true },
        },
        anomalies: { ...NO_ANOMALY, restartOverdue: true },
      })
    );
    await waitFor(() => expect(container.textContent).toContain("C3"));
    expect(container.textContent).toContain("Out of date");
  });
});
