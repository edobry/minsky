/**
 * ServicesPage (mt#5482): every service card renders from healthy payloads —
 * the page exists because the home page shows none of them while healthy.
 */
import { describe, test, expect, afterEach } from "bun:test";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ServicesPage, SERVICES } from "./ServicesPage";
import { ProjectProvider } from "../lib/project-context";
import { stubProjectsRoute } from "../lib/test-support/projects";

const originalFetch = globalThis.fetch;

function stubHealthy() {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const json = (payload: unknown) =>
      new Response(JSON.stringify({ state: "ok", payload }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    if (url.includes("/api/widget/mcp-server-status/data"))
      return json({
        anomalies: {
          m1HealthFailing: false,
          m2DeployFailed: false,
          m3RestartLoop: false,
          m4ResourceNearLimit: false,
        },
        health: { ok: true, latencyMs: 12, checkedAt: "2026-07-17T00:00:00Z" },
        deploy: null,
        recentErrors: [],
        metrics: null,
      });
    if (url.includes("/api/widget/reviewer-bot-status/data"))
      return json({ db: { queryFailureCount: 0, queryTotalCount: 6 } });
    if (url.includes("/api/widget/embeddings-health/data"))
      return json({
        status: "healthy",
        provider: "openai",
        errorCount24h: 0,
        degradedReason: null,
        lastErrorAt: null,
      });
    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as unknown as typeof fetch;
  stubProjectsRoute();
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  cleanup();
});

describe("ServicesPage", () => {
  test("renders a section for every service from healthy payloads", async () => {
    stubHealthy();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/services"]}>
          <ProjectProvider>
            <ServicesPage />
          </ProjectProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );
    expect(screen.getByRole("heading", { name: "Services" })).toBeDefined();
    expect(SERVICES.map((s) => s.id)).toEqual([
      "mcp-server-status",
      "reviewer-bot-status",
      "embeddings-health",
    ]);
    for (const { id } of SERVICES) {
      expect(container.querySelector(`#${id}`)).not.toBeNull();
    }
    // Each card settled out of its loading state with its own healthy content.
    await waitFor(() => expect(container.textContent).toContain("openai"));
    await waitFor(() => expect(container.querySelectorAll("section").length).toBe(3));
  });
});
