/**
 * fetchSystemHealth — reviewer-bot source (mt#5481). A reviewer widget payload
 * with health.ok false must surface as "unhealthy" and turn the header
 * "degraded"; an unreadable widget stays "unknown".
 */
import { describe, test, expect, afterEach } from "bun:test";
import { fetchSystemHealth } from "./useSystemHealth";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubFetch(reviewer: unknown | "fail", ops?: unknown) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.includes("/api/widget/basic-health/")) return json({ state: "ok", payload: {} });
    if (url.includes("/api/widget/mcp-server-status/"))
      return json({ state: "ok", payload: { health: { ok: true }, deploy: null } });
    if (url.includes("/api/widget/embeddings-health/"))
      return json({ state: "ok", payload: { status: "healthy" } });
    if (url.includes("/api/widget/reviewer-bot-status/")) {
      if (reviewer === "fail") return new Response("boom", { status: 500 });
      return json(reviewer);
    }
    if (url.includes("/api/widget/ops-daemon-status/") && ops !== undefined) return json(ops);
    if (url.includes("/api/health")) return json({ db: "ok" });
    if (url.includes("/api/credentials"))
      return json({ credentials: [{ provider: "x", configured: true }] });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

describe("fetchSystemHealth reviewer source", () => {
  test("health.ok false maps to unhealthy and header degraded", async () => {
    stubFetch({ state: "ok", payload: { health: { ok: false } } });
    const snap = await fetchSystemHealth();
    expect(snap.infra.reviewerBot).toBe("unhealthy");
    expect(snap.header).toBe("degraded");
  });

  test("health.ok true maps to healthy and header nominal", async () => {
    stubFetch({ state: "ok", payload: { health: { ok: true } } });
    const snap = await fetchSystemHealth();
    expect(snap.infra.reviewerBot).toBe("healthy");
    expect(snap.header).toBe("nominal");
  });

  test("unreadable widget stays unknown and does not degrade the header", async () => {
    stubFetch("fail");
    const snap = await fetchSystemHealth();
    expect(snap.infra.reviewerBot).toBe("unknown");
    expect(snap.header).toBe("nominal");
  });

  test("JSON null body stays unknown without rejecting the snapshot", async () => {
    stubFetch(null);
    const snap = await fetchSystemHealth();
    expect(snap.infra.reviewerBot).toBe("unknown");
    expect(snap.infra.mcpServer).toBe("healthy");
    expect(snap.header).toBe("nominal");
  });

  test("degraded widget state stays unknown", async () => {
    stubFetch({ state: "degraded", reason: "x" });
    const snap = await fetchSystemHealth();
    expect(snap.infra.reviewerBot).toBe("unknown");
  });
});

describe("fetchSystemHealth ops daemon source (mt#5823)", () => {
  const healthyReviewer = { state: "ok", payload: { health: { ok: true } } };
  const ops = (ok: boolean, anomalies: Record<string, boolean> = {}) => ({
    state: "ok",
    payload: { health: { ok }, anomalies },
  });

  // Each row is one status the Services page's Ops card can show.
  test.each([
    [ops(true), "healthy", "healthy", "nominal"],
    [ops(true, { loopErroring: true }), "attention", "unhealthy", "degraded"],
    [ops(true, { restartOverdue: true }), "stale", "unhealthy", "degraded"],
    [ops(false), "unreachable", "unhealthy", "degraded"],
    [ops(false, { daemonDown: true }), "down", "unhealthy", "degraded"],
  ] as const)("%o carries the card's status %s", async (body, status, health, header) => {
    stubFetch(healthyReviewer, body);
    const snap = await fetchSystemHealth();
    expect(snap.opsDaemonStatus).toBe(status);
    expect(snap.infra.opsDaemon).toBe(health);
    expect(snap.header).toBe(header);
  });

  test.each([
    ["an unreadable widget", undefined],
    ["a degraded widget", { state: "degraded", reason: "x" }],
    ["a payload without health", { state: "ok", payload: {} }],
    ["a JSON null body", null],
  ] as const)("%s stays unknown", async (_name, body) => {
    stubFetch(healthyReviewer, body);
    const snap = await fetchSystemHealth();
    expect(snap.infra.opsDaemon).toBe("unknown");
    expect(snap.opsDaemonStatus).toBeNull();
    expect(snap.header).toBe("nominal");
  });
});
