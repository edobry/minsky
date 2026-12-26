import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ProjectProvider } from "../lib/project-context";
import { MINSKY_PROJECT, projectsStubResponse, TEST_PROJECTS } from "../lib/test-support/projects";
import { passTime, startFakeClock, stopFakeClock } from "../test-utils/fake-clock";
import { TRACKED_CHANGESETS_FRESH_MS } from "./ChangesetsPage";
import { ReviewerPage } from "./ReviewerPage";

afterEach(() => {
  cleanup();
  stopFakeClock();
});

async function showReviewer(
  db: unknown,
  changesets: unknown[] | null,
  queue: (url: string) => Response | Promise<Response> = () => new Response(null, { status: 503 }),
  options: { cached?: unknown; nowMs?: () => number } = {}
) {
  const health = {
    ok: false,
    statusCode: 503,
    lastProbeAt: "2026-12-01T00:00:00Z",
    inflightCount: null,
    provider: null,
    model: null,
  };
  const projectsUrl = "/api/projects";
  const request = async (url: string) => {
    if (url === projectsUrl) return projectsStubResponse();
    if (url.startsWith("/api/reviewer/queue")) return queue(url);
    if (url.startsWith("/api/changesets")) {
      return changesets ? Response.json({ changesets }) : new Response(null, { status: 503 });
    }
    throw new Error(`Unexpected URL ${url}`);
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // Resolve the project endpoint through the same local transport as the queue.
  // Seeding the provider's cache avoids replacing fetch for the entire test process.
  const response = await request(projectsUrl);
  const { projects } = (await response.json()) as { projects: typeof TEST_PROJECTS };
  client.setQueryDefaults(["projects"], { enabled: false });
  client.setQueryData(["projects"], projects);
  client.setQueryDefaults(["widget"], { enabled: false });
  client.setQueryData(["widget", "reviewer-bot-status"], {
    state: "ok",
    payload: { health, db, anomalies: { a1ServiceUnreachable: true } },
  });
  if (options.cached) client.setQueryData(["reviewer-queue", null], options.cached);
  render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ProjectProvider>
            <ReviewerPage request={request} nowMs={options.nowMs ?? (() => Date.parse(at))} />
          </ProjectProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </StrictMode>
  );
  return projects;
}

test("the project fixture keeps a selected queue failure scoped to its project", async () => {
  const storageKey = "cockpit.project.v1";
  const previous = localStorage.getItem(storageKey);
  const selected = MINSKY_PROJECT.slug;
  const requests: string[] = [];
  try {
    localStorage.setItem(storageKey, selected);
    const projects = await showReviewer(null, [], (url) => {
      requests.push(url);
      return new Response(null, { status: 503 });
    });
    expect(projects).toEqual(TEST_PROJECTS);
    await screen.findByText("Tracked pull requests unavailable for this project.");
    expect(requests).toEqual([`/api/reviewer/queue?project=${encodeURIComponent(selected)}`]);
    expect(screen.queryByText(/No tracked/)).toBeNull();
  } finally {
    if (previous === null) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, previous);
  }
});

test("retains activity during an outage and distinguishes zero tracked PRs", async () => {
  const started = "2026-11-30T23:58:00Z";
  await showReviewer({ lastReviewStartedAt: started }, []);
  await screen.findByText("Unreachable");
  expect(screen.getByTitle(started).textContent).not.toBe("Unknown");
  await screen.findByText("No tracked open or draft pull requests.");
  expect(screen.getByText(/Workspace snapshot read/)).toBeDefined();
});

test("separates repositories and drafts without attributing generic approvals to the bot", async () => {
  await showReviewer(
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
  await showReviewer(null, null);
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
  await showReviewer(null, [], (url) =>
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

test("grouped missing history keeps the verified decision visible on the affected PR", async () => {
  const clipped = {
    ...row,
    state: "unknown",
    reason: "Earlier delivery history unavailable",
    deliveries: null,
    deliverySince: "2026-11-30T00:00:00Z",
    postedAt: "2026-11-29T02:00:00Z",
  };
  const other = { ...clipped, pr: 8, changesetId: "team/project#8", verdict: null, postedAt: null };
  await showReviewer(null, [], () =>
    Response.json({
      ...snapshot,
      rows: [clipped, other],
      unavailable: ["earlier deliveries"],
    })
  );
  await screen.findByText(/2 PRs · Earlier delivery history unavailable/);
  expect(screen.getAllByText("Unknown")).toHaveLength(2);
  expect(screen.getByText("Standing review · Changes requested")).toBeDefined();
  expect(screen.getByText(/Partial queue/).textContent).toContain("earlier deliveries");
  fireEvent.click(screen.getByRole("button", { name: /Details for team\/project#7/ }));
  expect(screen.getByText(/No delivery confirmed · since/).textContent).toContain("2026-11-30");
});

test("separates a real empty queue from a partial snapshot", async () => {
  let partial = false;
  await showReviewer(null, [], () =>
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
  await showReviewer(null, [], (url) => {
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
  await showReviewer(null, [], () =>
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

test("older cached evidence is withheld throughout the next list read", async () => {
  const pending = Promise.withResolvers<Response>();
  let requested = false;
  const stamp = Date.parse(at) + 15_001;
  await showReviewer(
    null,
    [],
    () => {
      requested = true;
      return pending.promise;
    },
    { cached: snapshot, nowMs: () => stamp }
  );
  await waitFor(() => expect(requested).toBe(true));
  expect(screen.queryByText("Changes requested")).toBeNull();
  expect(screen.getByText(/Snapshot expired/)).toBeDefined();
  expect(screen.queryByRole("button", { name: /Details for/ })).toBeNull();
  pending.resolve(Response.json({ ...snapshot, at: new Date(stamp).toISOString() }));
  await screen.findByText("Changes requested");
});

test("the snapshot deadline includes time spent reading the queue", async () => {
  startFakeClock();
  const began = Date.now() - TRACKED_CHANGESETS_FRESH_MS + 1_000;
  let reads = 0;
  await showReviewer(
    null,
    [],
    () => {
      reads++;
      return Response.json({ ...snapshot, at: new Date(began).toISOString() });
    },
    { nowMs: Date.now }
  );
  await screen.findByText("Changes requested");
  await passTime(1_010);
  expect(screen.queryByText("Changes requested")).toBeNull();
  expect(screen.getByText(/Snapshot expired/)).toBeDefined();
  expect(reads).toBe(1);
});

test("a slow tracked refresh withdraws a visible empty count until fresh data arrives", async () => {
  startFakeClock();
  const pending = Promise.withResolvers<Response>();
  const stamp = () => new Date(Date.now()).toISOString();
  let reads = 0;
  await showReviewer(
    null,
    [],
    () => {
      reads++;
      return reads === 1 ? Response.json({ ...snapshot, at: stamp(), rows: [] }) : pending.promise;
    },
    { nowMs: Date.now }
  );
  const empty = "No open or draft pull requests.";
  await screen.findByText(empty);
  expect(reads).toBe(1);
  await passTime(TRACKED_CHANGESETS_FRESH_MS);
  await waitFor(() => expect(reads).toBe(2));
  expect(screen.queryByText(empty)).toBeNull();
  expect(screen.getByText(/Snapshot expired/)).toBeDefined();
  pending.resolve(Response.json({ ...snapshot, at: stamp() }));
  await screen.findByText("Changes requested");
  expect(screen.queryByText(/Snapshot expired/)).toBeNull();
  expect(reads).toBe(2);
});

test("a same-head refresh restores expanded evidence without another detail read", async () => {
  startFakeClock();
  const pending = Promise.withResolvers<Response>();
  const stamp = () => new Date(Date.now()).toISOString();
  let lists = 0;
  let details = 0;
  await showReviewer(
    null,
    [],
    (url) => {
      if (url.includes("repository=")) {
        details++;
        return Response.json({ at: stamp(), sha, ci: null, threads: [] });
      }
      lists++;
      return lists === 1 ? Response.json({ ...snapshot, at: stamp() }) : pending.promise;
    },
    { nowMs: Date.now }
  );
  fireEvent.click(await screen.findByRole("button", { name: /Details for team\/project#7/ }));
  const evidence = "Review evidence";
  await screen.findByText(evidence);
  await passTime(TRACKED_CHANGESETS_FRESH_MS);
  await screen.findByText(/Snapshot expired/);
  expect(screen.queryByText(evidence)).toBeNull();
  pending.resolve(Response.json({ ...snapshot, at: stamp() }));
  await screen.findByText("Changes requested");
  expect(screen.getByText(evidence)).toBeDefined();
  expect({ lists, details }).toEqual({ lists: 2, details: 1 });
});

test("returning to a hidden tab withdraws an expired empty count", async () => {
  let stamp = Date.parse(at);
  await showReviewer(null, [], () => Response.json({ ...snapshot, rows: [] }), {
    nowMs: () => stamp,
  });
  const empty = "No open or draft pull requests.";
  await screen.findByText(empty);
  stamp += 15_001;
  fireEvent(document, new Event("visibilitychange"));
  await waitFor(() => expect(screen.queryByText(empty)).toBeNull());
  expect(screen.getByText(/Snapshot expired/)).toBeDefined();
});

test("keyboard activation moves focus to the oldest unresolved pull request", async () => {
  const oldest = {
    ...row,
    pr: 8,
    changesetId: "team/project#8",
    title: "Oldest issue",
    quietMs: 900_000,
  };
  await showReviewer(null, [], () => Response.json({ ...snapshot, rows: [row, oldest] }));
  const shortcut = await screen.findByText(/Longest without activity/);
  shortcut.focus();
  await userEvent.setup({ document }).keyboard("{Enter}");
  expect(document.activeElement === screen.getByRole("link", { name: /Oldest issue/ })).toBe(true);
});

test("head change closes old detail and makes no automatic follow-up detail request", async () => {
  let requests = 0;
  let pushed = false;
  await showReviewer(null, [], (url) => {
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
