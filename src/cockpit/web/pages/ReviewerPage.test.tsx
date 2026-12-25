import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ProjectProvider } from "../lib/project-context";
import { stubProjectsRoute } from "../lib/test-support/projects";
import { ReviewerPage } from "./ReviewerPage";

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function showReviewer(db: unknown, changesets: unknown[] | null) {
  const health = {
    ok: false,
    statusCode: 503,
    lastProbeAt: "2026-12-01T00:00:00Z",
    inflightCount: null,
    provider: null,
    model: null,
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/changesets")) {
      return changesets ? Response.json({ changesets }) : new Response(null, { status: 503 });
    }
    if (url === "/api/widget/reviewer-bot-status/data") {
      return Response.json({
        state: "ok",
        payload: { health, db, anomalies: { a1ServiceUnreachable: true } },
      });
    }
    throw new Error(`Unexpected URL ${url}`);
  }) as unknown as typeof fetch;
  stubProjectsRoute();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ProjectProvider>
          <ReviewerPage />
        </ProjectProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

test("retains activity during an outage and distinguishes zero tracked PRs", async () => {
  const started = "2026-11-30T23:58:00Z";
  showReviewer({ lastReviewStartedAt: started }, []);
  await screen.findByText("Unreachable");
  expect(screen.getByTitle(started).textContent).not.toBe("Unknown");
  await screen.findByText("No tracked open or draft pull requests.");
});

test("separates repositories and drafts without attributing generic approvals to the bot", async () => {
  showReviewer(
    null,
    ["open", "draft"].map((state) => ({
      changesetId: `team/${state}#7`,
      pr: { number: 7, state, approved: true, title: `Update ${state}` },
      session: { sessionId: state },
    }))
  );
  await screen.findByText("Activity unavailable");
  for (const state of ["open", "draft"]) {
    const link = await screen.findByRole("link", { name: new RegExp(`Update ${state}`) });
    expect(link.getAttribute("href")).toBe(`/changeset/team%2F${state}%237`);
  }
  expect(screen.getByText("Draft")).toBeDefined();
  expect(screen.getAllByText("Unknown")).toHaveLength(2);
  expect(screen.queryByText(/approved/i)).toBeNull();
});

test("a list error does not imply an empty queue or hide health", async () => {
  showReviewer(null, null);
  await screen.findByText("Tracked pull requests unavailable.");
  await screen.findByText("Unreachable");
  expect(screen.queryByText(/No tracked/)).toBeNull();
});
