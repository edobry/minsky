import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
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

function showReviewer(
  db: unknown,
  changesets: unknown[] | null,
  queue: (url: string) => Response = () => new Response(null, { status: 503 })
) {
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
    if (url.startsWith("/api/reviewer/queue")) return queue(url);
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
    <StrictMode>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ProjectProvider>
            <ReviewerPage />
          </ProjectProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </StrictMode>
  );
}

test("retains activity during an outage and distinguishes zero tracked PRs", async () => {
  const started = "2026-11-30T23:58:00Z";
  showReviewer({ lastReviewStartedAt: started }, []);
  await screen.findByText("Unreachable");
  expect(screen.getByTitle(started).textContent).not.toBe("Unknown");
  await screen.findByText("No tracked open or draft pull requests.");
  expect(screen.getByText(/Workspace snapshot read/)).toBeDefined();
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

const at = "2026-12-01T00:00:00Z";
const sha = "d".repeat(40);
const row = {
  owner: "team",
  repo: "project",
  pr: 7,
  sha,
  branch: "fix/verification",
  title: "Keep queue evidence scoped",
  draft: false,
  changesetId: "team/project#7",
  state: "posted",
  reason: "Inspect the requested changes",
  verdict: "changes_requested",
  reviewed: sha,
  postedAt: at,
  reviewUrl: "https://github.com/team/project/pull/7#pullrequestreview-1",
  activityAt: at,
  activityFromPR: false,
  openedAt: at,
  quietMs: 180_000,
  deliveries: 2,
  failures: 0,
  iteration: 1,
  findings: [{ file: "src/route.ts", line: 8, severity: "BLOCKING", disposition: null }],
  passes: [
    {
      index: 0,
      mode: "verification",
      role: "primary",
      scope: "incremental",
      provider: "openai",
      model: "example",
      calls: 1,
      retries: 0,
      truncated: true,
      supplied: 1,
      total: 2,
      unit: "chunks",
      coverage: "partial",
      outcome: "returned",
    },
  ],
};
const snapshot = { at, unavailable: [], rows: [row] };

test("groups common failures, shows individual retry counts and links a confirmed notice", async () => {
  const noticeUrl = "https://github.com/team/project/pull/7#pullrequestreview-9";
  const failed = {
    ...row,
    state: "failed",
    reason: "Review submission failed",
    failures: 3,
    verdict: "approved",
    noticeUrl,
    noticeAt: at,
  };
  const another = { ...failed, pr: 8, changesetId: "team/project#8", failures: 2, noticeUrl: null };
  showReviewer(null, [], (url) =>
    Response.json(
      url.includes("repository=")
        ? { at, sha, threads: null, ci: null }
        : { ...snapshot, rows: [failed, another] }
    )
  );
  await screen.findByText(/2 PRs · Review submission failed/);
  expect(screen.getAllByText(/Review submission failed/)).toHaveLength(1);
  expect(screen.getByText(/3 consecutive failures/)).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: /Details for team\/project#7/ }));
  expect(screen.getByRole("link", { name: "Failure notice" }).getAttribute("href")).toBe(noticeUrl);
  expect(screen.getByText(/Standing decision · Approved/)).toBeDefined();
});

test("separates a real empty queue from a partial snapshot", async () => {
  let partial = false;
  showReviewer(null, [], () =>
    Response.json({ at, rows: [], unavailable: partial ? ["repositories"] : [] })
  );
  await screen.findByText("No open or draft pull requests.");
  partial = true;
  fireEvent.click(screen.getByRole("button", { name: "Refresh queue" }));
  await screen.findByText(/Partial queue/);
  expect(screen.queryByText("No open or draft pull requests.")).toBeNull();
});

test("opens scoped links and loads detail only on demand, with partial delivery labelled", async () => {
  const details: string[] = [];
  let lists = 0;
  showReviewer(null, [], (url) => {
    if (!url.includes("repository=")) {
      lists++;
      return Response.json(snapshot);
    }
    details.push(url);
    return Response.json({
      at,
      sha,
      threads: [],
      ci: { total: 2, pending: 1, failed: 0, passed: 1, incomplete: false },
    });
  });
  const pr = await screen.findByRole("link", { name: /Keep queue evidence scoped/ });
  expect(pr.getAttribute("href")).toBe("/changeset/team%2Fproject%237");
  expect(details).toEqual([]);
  expect(lists).toBe(1);
  expect(screen.getByText("Changes requested")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: /Details for team\/project#7/ }));
  await screen.findByText(/1 pending/);
  expect(details).toHaveLength(1);
  const params = new URL(details[0] ?? "", "https://example.test").searchParams;
  expect(params.get("repository")).toBe("team/project");
  expect(params.get("sha")).toBe(sha);
  expect(params.get("pr")).toBe("7");
  expect(screen.getByRole("link", { name: "Bot review" }).getAttribute("href")).toBe(row.reviewUrl);
  expect(screen.getByText(/src\/route.ts:8/)).toBeDefined();
  expect(screen.getByText(/1 of 2 chunks/)).toBeDefined();
  expect(screen.getByText(/truncated/)).toBeDefined();
  expect(screen.queryByText(/full coverage/i)).toBeNull();
});

test("withdraws current verdicts and dates retained evidence after a failed refresh", async () => {
  let unavailable = false;
  showReviewer(null, [], () =>
    unavailable ? new Response(null, { status: 503 }) : Response.json(snapshot)
  );
  await screen.findByText("Changes requested");
  unavailable = true;
  fireEvent.click(screen.getByRole("button", { name: "Refresh queue" }));
  await screen.findByText(/Refresh failed/);
  await waitFor(() => expect(screen.queryByText("Changes requested")).toBeNull());
  expect(screen.getByRole("link", { name: /Keep queue evidence scoped/ })).toBeDefined();
  expect(screen.getByText(/Snapshot from/).textContent).toContain("2026-12-01");
});

test("head change closes old detail and makes no automatic follow-up detail request", async () => {
  let requests = 0;
  let pushed = false;
  showReviewer(null, [], (url) => {
    if (url.includes("repository=")) {
      requests++;
      return Response.json({ at, sha, threads: [], ci: null });
    }
    return Response.json(
      pushed
        ? {
            ...snapshot,
            rows: [
              {
                ...row,
                sha: "f".repeat(40),
                state: "stale",
                verdict: null,
                findings: null,
                iteration: null,
                passes: null,
              },
            ],
          }
        : snapshot
    );
  });
  fireEvent.click(await screen.findByRole("button", { name: /Details for team\/project#7/ }));
  await screen.findByText("CI unavailable");
  pushed = true;
  fireEvent.click(screen.getByRole("button", { name: "Refresh queue" }));
  await screen.findByText("Stale");
  expect(screen.queryByText("CI unavailable")).toBeNull();
  expect(requests).toBe(1);
});
