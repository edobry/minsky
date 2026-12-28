import { afterEach, beforeEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { Link, MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { usePeek, restorePeekOpenerFocus } from "../lib/peek";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ProjectProvider, useProject } from "../lib/project-context";
import { MINSKY_PROJECT, projectsStubResponse, TEST_PROJECTS } from "../lib/test-support/projects";
import { passTime, startFakeClock, stopFakeClock } from "../test-utils/fake-clock";
import type { HistoryRequest } from "../widgets/reviewer-history-query";
import { TRACKED_CHANGESETS_FRESH_MS } from "./ChangesetsPage";
import { ReviewerPage } from "./ReviewerPage";

// The queue, history and health sections settle independently. Keep pending
// notifications local even when a test only needs one section to finish.
beforeEach(startFakeClock);
afterEach(() => {
  cleanup();
  stopFakeClock();
});

function PeekRoute() {
  const { panes } = usePeek();
  const navigate = useNavigate();
  const open = panes[0];
  return open ? (
    <button onClick={() => navigate(-1)}>{`Back from ${open.type} ${open.id}`}</button>
  ) : null;
}

function SelectProject() {
  const { setSelectedSlug } = useProject();
  return (
    <>
      <button onClick={() => setSelectedSlug(MINSKY_PROJECT.slug)}>Select project</button>
      <button onClick={() => setSelectedSlug(null)}>All projects</button>
    </>
  );
}

async function showReviewer(
  db: unknown,
  changesets: unknown[] | null,
  queue: (url: string) => Response | Promise<Response> = () => new Response(null, { status: 503 }),
  options: {
    cached?: unknown;
    nowMs?: () => number;
    switchProject?: boolean;
    watchPeek?: boolean;
    history?: HistoryRequest;
  } = {}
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
  // The client is local to each render. Do not schedule collection beyond the test.
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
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
            {options.switchProject && <SelectProject />}
            {options.watchPeek && <PeekRoute />}
            <main>
              <ReviewerPage
                request={request}
                nowMs={options.nowMs ?? (() => Date.parse(at))}
                historyRequest={
                  options.history ?? (async () => new Response(null, { status: 404 }))
                }
              />
            </main>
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

test("queue state counts open the matching PRs without rereading the queue or loading CI", async () => {
  const requests: string[] = [];
  const rows = Array.from({ length: 7 }, (_, i) => ({
    ...row,
    pr: i + 1,
    changesetId: `team/project#${i + 1}`,
    title: `Proposal ${i + 1}`,
    ...(i === 6 ? { state: "running", verdict: null, elapsedMs: 60_000, passes: null } : {}),
  }));
  await showReviewer(null, [], (url) => {
    requests.push(url);
    return Response.json({ ...snapshot, rows });
  });
  const running = await screen.findByRole("button", { name: "Running 1" });
  expect(screen.getByRole("button", { name: "Changes requested 6" })).toBeDefined();
  expect(screen.queryByRole("link", { name: /Proposal 7/ })).toBeNull();
  fireEvent.click(running);
  expect(running.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("link", { name: /Proposal 7/ }).getAttribute("href")).toBe(
    "/changeset/team%2Fproject%237"
  );
  expect(screen.queryByRole("link", { name: /Proposal 1/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Longest without activity/ }));
  expect(document.activeElement).toBe(screen.getByRole("link", { name: /Proposal 1/ }));
  fireEvent.click(screen.getByRole("button", { name: /Show all 7/ }));
  expect(screen.getAllByRole("button", { name: /Details for/ })).toHaveLength(7);
  expect(requests).toEqual(["/api/reviewer/queue"]);
});

test("distinguish the current commit from an earlier review and report only observed locations", async () => {
  const older = {
    ...row,
    pr: 8,
    changesetId: "team/project#8",
    state: "stale",
    reason: "Review covers another commit",
    reviewed: "e".repeat(40),
    verdict: null,
    findings: null,
    passes: null,
  };
  await showReviewer(null, [], (url) =>
    Response.json(
      url.includes("repository=")
        ? { at, sha, threads: [], ci: null }
        : { ...snapshot, rows: [{ ...row, moreFindings: true }, older] }
    )
  );
  const first = await screen.findByRole("button", { name: "Details for team/project#7" });
  expect(first.closest("li")?.textContent).toContain("1+ findings");
  const second = screen.getByRole("button", { name: "Details for team/project#8" });
  expect(second.closest("li")?.textContent).not.toMatch(/findings/i);
  fireEvent.click(first);
  expect(screen.getByText("Reviewed latest commit")).toBeDefined();
  fireEvent.click(second);
  const prior = screen.getByRole("region", { name: "Details for team/project#8" });
  expect(prior.textContent).toContain("Reviewed a different commit");
  expect(prior.textContent).toContain(older.reviewed);
  expect(prior.textContent).toContain(sha);
  expect(prior.textContent).not.toContain("Approved");
});

test("a later active review and an old approval never count as current approvals", async () => {
  const old = { ...row, state: "stale", verdict: null, reviewed: "e".repeat(40), passes: null };
  const active = {
    ...row,
    pr: 9,
    changesetId: "team/project#9",
    state: "running",
    verdict: "approved",
  };
  await showReviewer(null, [], () => Response.json({ ...snapshot, rows: [old, active] }));
  await screen.findByRole("button", { name: "Stale 1" });
  expect(screen.queryByRole("button", { name: /Approved/ })).toBeNull();
  expect(screen.getByText("Standing review · Approved")).toBeDefined();
  expect(screen.getByText(/openai.*example.*verification/)).toBeDefined();
});

test("keyboard users can dismiss expanded evidence immediately from its toggle", async () => {
  await showReviewer(null, [], (url) =>
    Response.json(url.includes("repository=") ? { at, sha, threads: [], ci: null } : snapshot)
  );
  const opener = await screen.findByRole("button", { name: "Details for team/project#7" });
  const user = userEvent.setup({ document, advanceTimers: passTime });
  opener.focus();
  await user.keyboard("{Enter}");
  expect(opener.getAttribute("aria-expanded")).toBe("true");
  await user.keyboard("{Escape}");
  expect(opener.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(opener);
});

test("finding evidence describes observed signals, and Escape returns to the PR details control", async () => {
  const findings = [
    null,
    "bypassed",
    "unknown",
    "future",
    "dismissed-as-FP",
    "fixed-by-code-change",
    "resolved-without-code-change",
  ].map((disposition, i) => ({
    ...row.findings[0],
    file: `src/file${i}.ts`,
    disposition,
  }));
  await showReviewer(null, [], (url) =>
    Response.json(
      url.includes("repository=")
        ? { at, sha, threads: null, ci: null }
        : { ...snapshot, rows: [{ ...row, findings }] }
    )
  );
  const opener = await screen.findByRole("button", { name: "Details for team/project#7" });
  fireEvent.click(opener);
  await screen.findByText("CI unavailable");
  const panel = screen.getByRole("region", { name: "Details for team/project#7" });
  expect(panel.textContent).toContain("Unevaluated");
  expect(panel.textContent).toContain("Downgraded by Reviewer");
  expect(panel.textContent).toContain("Dismissed · unverified");
  expect(panel.textContent).toContain("Cited file changed");
  expect(panel.textContent).toContain("No change recorded for cited file");
  expect(panel.textContent).toContain("finding and approving commits");
  expect(panel.textContent).not.toMatch(/fixed-by|future|false positive/i);
  for (const name of ["src/file2.ts", "src/file3.ts"]) {
    expect(screen.getByText(new RegExp(name)).closest("li")?.textContent).toContain("Unknown");
  }
  fireEvent.keyDown(panel, { key: "Escape" });
  expect(opener.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(opener);
});

test("jump to trends and history and change periods without refreshing or collapsing the queue", async () => {
  const queue: string[] = [];
  const periods: (string | number | undefined)[] = [];
  await showReviewer(
    null,
    [],
    (url) => {
      queue.push(url);
      return Response.json(
        url.includes("repository=") ? { at, sha, threads: null, ci: null } : snapshot
      );
    },
    {
      history: async (_path, params) => {
        periods.push(params.period);
        return new Response(null, { status: 404 });
      },
    }
  );
  const expand = await screen.findByRole("button", { name: /Details for team\/project#7/ });
  fireEvent.click(expand);
  await screen.findByRole("link", { name: "Bot review" });
  const original = queue.slice();
  const user = userEvent.setup({ document, advanceTimers: passTime });
  for (const title of ["Trends", "History"]) {
    const jump = screen.getByRole("button", { name: title });
    jump.focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: title }));
  }

  for (const label of ["24h", "30d"]) {
    fireEvent.click(screen.getByRole("button", { name: label }));
    await screen.findByText(/does not support Reviewer history/);
    expect(periods.at(-1)).toBe(label);
  }
  expect(periods).toEqual(["7d", "24h", "30d"]);
  expect(queue).toEqual(original);
  expect(expand.getAttribute("aria-expanded")).toBe("true");
});

test("section jumps respect the heading inset inside the scrolling content pane", async () => {
  await showReviewer(null, [], () => Response.json(snapshot));
  const jump = await screen.findByRole("button", { name: "History" });
  const history = screen.getByRole("heading", { name: "History" });
  const pane = screen.getByRole("main");
  // Both rectangles start at 0 in the component DOM. Leave the inset
  // above the heading even when it is already at the top of the pane.
  pane.scrollTop = 120;
  history.style.scrollMarginTop = "16px";
  fireEvent.click(jump);
  expect(document.activeElement).toBe(history);
  expect(pane.scrollTop).toBe(104);
});

test("a late queue response leaves focus where the reader moved after a jump", async () => {
  const pending = Promise.withResolvers<Response>();
  await showReviewer(null, [], () => pending.promise);
  const history = await screen.findByRole("button", { name: "History" });
  fireEvent.click(history);
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "History" }));
  const retry = await screen.findByRole("button", { name: "Retry history" });
  retry.focus();

  pending.resolve(Response.json(snapshot));
  await screen.findByRole("link", { name: /Keep queue evidence scoped/ });
  expect(document.activeElement).toBe(retry);
});

test("a queue filter reveals the shared reason only for the selected status", async () => {
  const rows = ["unknown", "unknown", "failed", "failed"].map((state, i) => ({
    ...row,
    pr: 7 + i,
    changesetId: "team/project#" + (7 + i),
    state,
    reason: state === "failed" ? "Review submission failed" : "Review activity unavailable",
    verdict: null,
  }));
  await showReviewer(null, [], () => Response.json({ ...snapshot, rows }));
  fireEvent.click(await screen.findByRole("button", { name: "Unknown 2" }));
  const reason = screen.getByText("2 PRs · Review activity unavailable");
  expect(reason.closest("details")?.open).toBe(true);
  expect(screen.queryByText(/Review submission failed/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Failed 2" }));
  expect(screen.getByText("2 PRs · Review submission failed").closest("details")?.open).toBe(true);
  expect(screen.queryByText(/Review activity unavailable/)).toBeNull();
});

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

test("expiry preserves a filtered PR beyond the preview and its open detail without rereading", async () => {
  const pending = Promise.withResolvers<Response>();
  const stamp = () => new Date(Date.now()).toISOString();
  const others = Array.from({ length: 6 }, (_, i) => ({
    ...row,
    pr: i + 1,
    changesetId: `team/project#${i + 1}`,
    title: `Earlier ${i + 1}`,
  }));
  const later = { ...row, verdict: "approved", title: "Seventh proposal" };
  const result = () => Response.json({ ...snapshot, at: stamp(), rows: [...others, later] });
  let lists = 0;
  let details = 0;
  await showReviewer(
    null,
    [],
    (url) => {
      if (url.includes("repository=")) {
        details++;
        return Response.json({ at: stamp(), sha, threads: [], ci: null });
      }
      return ++lists === 1 ? result() : pending.promise;
    },
    { nowMs: Date.now }
  );
  fireEvent.click(await screen.findByRole("button", { name: "Approved 1" }));
  fireEvent.click(screen.getByRole("button", { name: "Details for team/project#7" }));
  await screen.findByText("CI unavailable");
  const link = screen.getByRole("link", { name: /Seventh proposal/ });
  screen.getByRole("button", { name: "Close details" }).focus();
  await passTime(TRACKED_CHANGESETS_FRESH_MS);
  await screen.findByText(/Snapshot expired/);
  expect(screen.queryByText("CI unavailable")).toBeNull();
  expect(screen.queryByRole("button", { name: "Approved 1" })).toBeNull();
  expect(screen.getByRole("link", { name: /Seventh proposal/ })).toBe(link);
  expect(document.activeElement === link).toBe(true);
  expect(screen.queryByRole("link", { name: /Earlier 1/ })).toBeNull();
  pending.resolve(result());
  await screen.findByRole("button", { name: "Approved 1" });
  expect(screen.getByText("CI unavailable")).toBeDefined();
  expect(document.activeElement === link).toBe(true);
  expect({ lists, details }).toEqual({ lists: 2, details: 1 });
});

test("a conflicting filtered detail beyond the preview keeps the head change message on its PR", async () => {
  const pending = Promise.withResolvers<Response>();
  let lists = 0;
  const earlier = Array.from({ length: 5 }, (_, i) => ({
    ...row,
    pr: i + 1,
    changesetId: `team/project#${i + 1}`,
    title: `Earlier ${i + 1}`,
  }));
  await showReviewer(null, [], (url) => {
    if (url.includes("repository=")) return new Response(null, { status: 409 });
    return ++lists === 1
      ? Response.json({ ...snapshot, rows: [...earlier, { ...row, verdict: "approved" }] })
      : pending.promise;
  });
  fireEvent.click(await screen.findByRole("button", { name: "Approved 1" }));
  const toggle = screen.getByRole("button", { name: "Details for team/project#7" });
  toggle.focus();
  fireEvent.click(toggle);
  await screen.findByText(/Head changed or pull request closed/);
  const opener = screen.getByRole("link", { name: /Keep queue evidence scoped/ });
  expect(document.activeElement === opener).toBe(true);
  expect(screen.queryByText("Approved")).toBeNull();
  pending.resolve(Response.json({ ...snapshot, rows: earlier }));
  await screen.findByRole("button", { name: "Approved 0" });
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Open pull requests" }));
});

test("a selected status persists when its final match leaves and returns", async () => {
  const approved = {
    ...row,
    pr: 9,
    changesetId: "team/project#9",
    title: "Approved item",
    verdict: "approved",
  };
  let rows = [row, approved];
  await showReviewer(null, [], () => Response.json({ ...snapshot, rows }));
  fireEvent.click(await screen.findByRole("button", { name: "Approved 1" }));
  rows = [row];
  fireEvent.click(screen.getByRole("button", { name: "Refresh queue" }));
  const zero = await screen.findByRole("button", { name: "Approved 0" });
  expect(zero.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText(/No matching pull requests in this snapshot/)).toBeDefined();
  expect(screen.queryByRole("link", { name: /Keep queue evidence scoped/ })).toBeNull();
  rows = [row, approved];
  fireEvent.click(screen.getByRole("button", { name: "Refresh queue" }));
  const match = await screen.findByRole("button", { name: "Approved 1" });
  expect(match.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("link", { name: /Approved item/ })).toBeDefined();
  rows = [];
  fireEvent.click(screen.getByRole("button", { name: "Refresh queue" }));
  fireEvent.click(await screen.findByRole("button", { name: "All 0" }));
  expect(screen.getByText("No open or draft pull requests.")).toBeDefined();
});

test("expiry recovers a removed queue filter without moving a reader who has left the list", async () => {
  let offline = false;
  await showReviewer(null, [], () =>
    offline ? new Response(null, { status: 503 }) : Response.json(snapshot)
  );
  const retry = screen.getByRole("button", { name: "Refresh queue" });
  const heading = screen.getByRole("heading", { name: "Open pull requests" });
  const history = screen.getByRole("button", { name: "History" });
  (await screen.findByRole("button", { name: "All 1" })).focus();
  offline = true;
  // Request a background refresh without moving focus to the refresh button.
  fireEvent.click(retry);
  await screen.findByText(/Refresh failed\. Current reviews/);
  expect(document.activeElement === heading).toBe(true);

  offline = false;
  fireEvent.click(retry);
  (await screen.findByRole("button", { name: "All 1" })).focus();
  history.focus();
  offline = true;
  fireEvent.click(retry);
  await screen.findByText(/Refresh failed\. Current reviews/);
  expect(document.activeElement === history).toBe(true);
});

test("queue and detail refreshes keep keyboard focus while suppressing repeat activation", async () => {
  const nextList = Promise.withResolvers<Response>();
  const nextDetail = Promise.withResolvers<Response>();
  const evidence = { at, sha, threads: [], ci: null };
  let lists = 0;
  let details = 0;
  await showReviewer(null, [], (url) => {
    if (url.includes("repository=")) {
      return ++details === 1 ? Response.json(evidence) : nextDetail.promise;
    }
    return ++lists === 1 ? Response.json(snapshot) : nextList.promise;
  });
  fireEvent.click(await screen.findByRole("button", { name: "Details for team/project#7" }));
  await screen.findByText("CI unavailable");
  const keyboard = userEvent.setup({ document, advanceTimers: passTime });
  for (const [name, finish] of [
    ["Refresh details", () => nextDetail.resolve(Response.json(evidence))],
    ["Refresh queue", () => nextList.resolve(Response.json(snapshot))],
  ] as const) {
    const button = screen.getByRole("button", { name });
    button.focus();
    await keyboard.keyboard("{Enter}");
    await passTime(0);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.hasAttribute("disabled")).toBe(false);
    await keyboard.keyboard("{Enter}");
    finish();
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("false"));
    expect(document.activeElement === button).toBe(true);
  }
  expect({ lists, details }).toEqual({ lists: 2, details: 2 });
});

test("a queue refresh that removes the focused preview row returns focus to the queue", async () => {
  let displaced = false;
  let detailReads = 0;
  const added = Array.from({ length: 5 }, (_, i) => ({
    ...row,
    pr: i + 10,
    changesetId: `team/project#${i + 10}`,
    title: `Priority ${i + 1}`,
  }));
  await showReviewer(null, [], (url) => {
    if (url.includes("repository=")) {
      detailReads++;
      return Response.json({ at, sha, ci: null, threads: [] });
    }
    return Response.json(displaced ? { ...snapshot, rows: [...added, row] } : snapshot);
  });
  fireEvent.click(await screen.findByRole("button", { name: "Details for team/project#7" }));
  await screen.findByText("CI unavailable");
  screen.getByRole("button", { name: "Close details" }).focus();
  displaced = true;
  fireEvent.click(screen.getByRole("button", { name: "Refresh queue" }));
  await screen.findByRole("button", { name: /Show all 6 pull requests/ });
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Open pull requests" }));
  expect(screen.queryByText("CI unavailable")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Show all 6 pull requests/ }));
  expect(
    screen.getByRole("button", { name: "Details for team/project#7" }).getAttribute("aria-expanded")
  ).toBe("false");
  expect(detailReads).toBe(1);
});

test("a same-head refresh restores expanded evidence without another detail read", async () => {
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
  await userEvent.setup({ document, advanceTimers: passTime }).keyboard("{Enter}");
  expect(document.activeElement === screen.getByRole("link", { name: /Oldest issue/ })).toBe(true);
});

const approved = { ...row, verdict: "approved", reason: "Bot review posted" };
const approvedList = { ...snapshot, rows: [approved] };
const conflict = () => new Response(null, { status: 409 });

test("a 409 withdraws the approval while the replacement list stalls or fails", async () => {
  const replacement = Promise.withResolvers<Response>();
  let lists = 0;
  let details = 0;
  await showReviewer(null, [], (url) => {
    if (url.includes("repository=")) {
      details++;
      return conflict();
    }
    lists++;
    if (lists === 1) return Response.json(approvedList);
    if (lists === 2) return replacement.promise;
    const next = "e".repeat(40);
    return Response.json({ ...snapshot, rows: [{ ...row, sha: next, reviewed: next }] });
  });
  await screen.findByText("Approved");
  fireEvent.click(screen.getByRole("button", { name: /Details for team\/project#7/ }));
  await screen.findByText(/Head changed/);
  expect(screen.queryByText("Approved")).toBeNull();
  expect(screen.getByText("Current status unknown")).toBeDefined();
  expect(screen.queryByText(/Latest ·/)).toBeNull();
  expect({ lists, details }).toEqual({ lists: 2, details: 1 });
  replacement.resolve(new Response(null, { status: 503 }));
  await screen.findByText(/Refresh failed/);
  expect(screen.queryByText("Approved")).toBeNull();
  const retry = screen.getByRole("button", { name: "Refresh queue" });
  expect(retry.hasAttribute("disabled")).toBe(false);
  fireEvent.click(retry);
  await screen.findByText("Changes requested");
  expect(screen.queryByText(/Head changed/)).toBeNull();
  expect({ lists, details }).toEqual({ lists: 3, details: 1 });
});

const overlaps = ["manual refresh", "another conflict", "project switch", "busy list"] as const;

for (const during of overlaps) {
  test(`a 409 during ${during} supersedes the pending list until a later read succeeds`, async () => {
    const two = during === "another conflict";
    const away = during === "project switch";
    const busy = during === "busy list";
    const storageKey = "cockpit.project.v1";
    const previous = localStorage.getItem(storageKey);
    const second = { ...approved, pr: 8, changesetId: "team/project#8", title: "Another PR" };
    const old = Promise.withResolvers<Response>();
    const current = Promise.withResolvers<Response>();
    const firstDetail = Promise.withResolvers<Response>();
    const secondDetail = Promise.withResolvers<Response>();
    const details: string[] = [];
    let lists = 0;
    let selectedReads = 0;
    try {
      await showReviewer(
        null,
        [],
        (url) => {
          const params = new URL(url, "https://example.test").searchParams;
          const pr = params.get("pr");
          if (pr) {
            details.push(pr);
            return pr === "7" ? firstDetail.promise : secondDetail.promise;
          }
          if (params.has("project")) {
            selectedReads++;
            return Response.json(snapshot);
          }
          lists++;
          if (lists === 1) {
            return Response.json({ ...snapshot, rows: two ? [approved, second] : [second] });
          }
          if (busy && lists === 3) return new Response(null, { status: 503 });
          return lists === 2 ? old.promise : current.promise;
        },
        { switchProject: away }
      );
      if (two) {
        fireEvent.click(await screen.findByRole("button", { name: "Details for team/project#7" }));
      }
      fireEvent.click(await screen.findByRole("button", { name: "Details for team/project#8" }));
      if (two) {
        firstDetail.resolve(conflict());
        await screen.findByText(/Head changed/);
      } else {
        fireEvent.click(screen.getByRole("button", { name: "Refresh queue" }));
      }
      expect(lists).toBe(2);
      if (away) {
        fireEvent.click(screen.getByRole("button", { name: "Select project" }));
        await screen.findByText("Changes requested");
      }
      secondDetail.resolve(conflict());
      await passTime(0);
      await passTime(10);
      expect(screen.queryByText("Approved")).toBeNull();
      old.resolve(Response.json({ ...snapshot, rows: [second] }));
      await passTime(0);
      await passTime(10);
      if (away) {
        expect(screen.getByText("Changes requested")).toBeDefined();
        expect({ lists, selectedReads }).toEqual({ lists: 2, selectedReads: 1 });
        fireEvent.click(screen.getByRole("button", { name: "All projects" }));
      }
      expect(screen.queryByText("Approved")).toBeNull();
      expect(screen.getAllByText("Current status unknown")).toHaveLength(two ? 2 : 1);
      expect(lists).toBe(3);
      if (busy) {
        await screen.findByText(/Refresh failed/);
        expect(screen.queryByText("Approved")).toBeNull();
        expect(lists).toBe(3);
        fireEvent.click(screen.getByRole("button", { name: "Refresh queue" }));
      }
      const next = "e".repeat(40);
      const updated = { ...second, verdict: row.verdict, sha: next, reviewed: next };
      current.resolve(Response.json({ ...snapshot, rows: [updated] }));
      await screen.findByText("Changes requested");
      expect(screen.getByText(/eeeeeeee/)).toBeDefined();
      expect(screen.queryByText(/Head changed/)).toBeNull();
      expect(details).toEqual(two ? ["7", "8"] : ["8"]);
      expect(lists).toBe(busy ? 4 : 3);
    } finally {
      if (previous === null) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, previous);
    }
  });
}

for (const variation of ["head", "repository", "project"] as const) {
  test(`a delayed detail conflict cannot invalidate a replacement ${variation}`, async () => {
    const pending = Promise.withResolvers<Response>();
    const storageKey = "cockpit.project.v1";
    const previous = localStorage.getItem(storageKey);
    const next = variation === "head" ? "f".repeat(40) : sha;
    const requests: string[] = [];
    try {
      await showReviewer(
        null,
        [],
        (url) => {
          if (url.includes("repository=")) return pending.promise;
          requests.push(url);
          if (requests.length === 1) return Response.json(snapshot);
          const identity =
            variation === "repository" ? { repo: "another", changesetId: "team/another#7" } : {};
          return Response.json({
            ...snapshot,
            rows: [{ ...approved, ...identity, sha: next, reviewed: next }],
          });
        },
        { switchProject: variation === "project" }
      );
      fireEvent.click(await screen.findByRole("button", { name: /Details for team\/project#7/ }));
      await screen.findByText(/Loading CI and threads/);
      const action = variation === "project" ? "Select project" : "Refresh queue";
      fireEvent.click(screen.getByRole("button", { name: action }));
      await screen.findByText("Approved");
      pending.resolve(conflict());
      await passTime(10);
      expect(screen.getByText("Approved")).toBeDefined();
      expect(screen.queryByText(/Head changed/)).toBeNull();
      expect(requests).toHaveLength(2);
      if (variation === "project") {
        expect(requests[1]).toContain(encodeURIComponent(MINSKY_PROJECT.slug));
      }
    } finally {
      if (previous === null) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, previous);
    }
  });
}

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

test("a scoped review stays in place when opening its exact change and going back", async () => {
  const requests: string[] = [];
  await showReviewer(
    null,
    [],
    (url) => {
      requests.push(url);
      return Response.json(snapshot);
    },
    { switchProject: true, watchPeek: true }
  );
  fireEvent.click(screen.getByRole("button", { name: "Select project" }));
  await screen.findByText("Changes requested");
  expect(screen.getByLabelText("Queue and history scope").textContent).toContain(
    MINSKY_PROJECT.displayName ?? MINSKY_PROJECT.slug
  );
  expect(screen.getByText("Service · all projects")).toBeDefined();
  const link = screen.getByRole("link", { name: /Keep queue evidence scoped/ });
  const calls = [...requests];
  fireEvent.click(link);
  fireEvent.click(
    await screen.findByRole("button", { name: "Back from changeset team/project#7" })
  );
  expect(screen.queryByRole("button", { name: /Back from changeset/ })).toBeNull();
  expect(restorePeekOpenerFocus()).toBe(true);
  expect(document.activeElement).toBe(link);
  expect(requests).toEqual(calls);
  fireEvent.click(screen.getByRole("button", { name: "Open PRs" }));
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Open pull requests" }));
  fireEvent.click(screen.getByRole("button", { name: "All projects" }));
});

const REVIEWER_ROUTE = "/reviewer";
const SERVICES_ROUTE = "/services";

function ServicesStub() {
  const navigate = useNavigate();
  return (
    <div>
      <h1>Services</h1>
      <Link to={REVIEWER_ROUTE}>Open Reviewer</Link>
      <Link to={REVIEWER_ROUTE} replace>
        Replace with Reviewer
      </Link>
      <button type="button" onClick={() => navigate(-1)}>
        Browser back
      </button>
    </div>
  );
}

async function showRoutedReviewer(
  initialEntry: string,
  queue: (url: string) => Response | Promise<Response> = () => Response.json(snapshot),
  history: HistoryRequest = async () => new Response(null, { status: 404 })
) {
  const projectsUrl = "/api/projects";
  const request = async (url: string) => {
    if (url === projectsUrl) return projectsStubResponse();
    if (url.startsWith("/api/reviewer/queue")) return queue(url);
    if (url.startsWith("/api/changesets")) return Response.json({ changesets: [] });
    throw new Error(`Unexpected URL ${url}`);
  };
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const response = await request(projectsUrl);
  const { projects } = (await response.json()) as { projects: typeof TEST_PROJECTS };
  client.setQueryDefaults(["projects"], { enabled: false });
  client.setQueryData(["projects"], projects);
  client.setQueryDefaults(["widget"], { enabled: false });
  client.setQueryData(["widget", "reviewer-bot-status"], {
    state: "ok",
    payload: {
      health: {
        ok: true,
        statusCode: 200,
        lastProbeAt: at,
        inflightCount: 0,
        provider: "openai",
        model: "example",
      },
      db: null,
      anomalies: { a1ServiceUnreachable: false },
    },
  });
  render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <ProjectProvider>
            <SelectProject />
            <PeekRoute />
            <main>
              <Routes>
                <Route path={SERVICES_ROUTE} element={<ServicesStub />} />
                <Route
                  path={REVIEWER_ROUTE}
                  element={
                    <ReviewerPage
                      request={request}
                      nowMs={() => Date.parse(at)}
                      historyRequest={history}
                    />
                  }
                />
              </Routes>
            </main>
          </ProjectProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </StrictMode>
  );
}

// Regression mt#6858: entering Reviewer from a scrolled sibling route inside the shared <main>
// must start at the top without stealing focus, moving the outer window, or changing the project.
test("fresh route entry from scrolled Services resets the shared main pane to the top", async () => {
  const storageKey = "cockpit.project.v1";
  const previous = localStorage.getItem(storageKey);
  try {
    localStorage.setItem(storageKey, MINSKY_PROJECT.slug);
    await showRoutedReviewer(SERVICES_ROUTE);
    const pane = screen.getByRole("main");
    pane.scrollTop = 466;
    fireEvent.click(screen.getByRole("link", { name: "Open Reviewer" }));
    const heading = await screen.findByRole("heading", { name: "Reviewer" });
    expect(pane.scrollTop).toBe(0);
    expect(window.scrollY).toBe(0);
    expect(document.activeElement).not.toBe(heading);
    expect(screen.getByLabelText("Queue and history scope").textContent).toContain(
      MINSKY_PROJECT.displayName ?? MINSKY_PROJECT.slug
    );

    // Replace transitions from a deep scrolled route (e.g. mobile drawer) also start at 0.
    fireEvent.click(screen.getByRole("link", { name: "Service details" }));
    await screen.findByRole("heading", { name: "Services" });
    pane.scrollTop = 2085;
    fireEvent.click(screen.getByRole("link", { name: "Replace with Reviewer" }));
    await screen.findByRole("heading", { name: "Reviewer" });
    expect(pane.scrollTop).toBe(0);
    expect(window.scrollY).toBe(0);
  } finally {
    if (previous === null) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, previous);
  }
});

// Regression mt#6858: preserve restored scroll offsets on POP remount, same-page peek and Back,
// filters, data refresh, project selection, and section jumps.
test("preserves scroll position across POP remount, peek and Back, filters, refresh, project switch and jumps", async () => {
  const storageKey = "cockpit.project.v1";
  const previous = localStorage.getItem(storageKey);
  let queueReads = 0;
  const historyPeriods: (string | number | undefined)[] = [];
  try {
    localStorage.removeItem(storageKey);
    await showRoutedReviewer(
      SERVICES_ROUTE,
      () => {
        queueReads++;
        return Response.json(snapshot);
      },
      async (_path, params) => {
        historyPeriods.push(params.period);
        return new Response(null, { status: 404 });
      }
    );
    const pane = screen.getByRole("main");
    pane.scrollTop = 466;
    fireEvent.click(screen.getByRole("link", { name: "Open Reviewer" }));
    await screen.findByRole("heading", { name: "Reviewer" });
    expect(pane.scrollTop).toBe(0);

    await screen.findByText("Changes requested");
    pane.scrollTop = 1800;

    // Queue filter change keeps current scroll offset.
    fireEvent.click(screen.getByRole("button", { name: "Changes requested 1" }));
    expect(pane.scrollTop).toBe(1800);

    // History period filter change keeps current scroll offset.
    fireEvent.click(screen.getByRole("button", { name: "24h" }));
    await waitFor(() => expect(historyPeriods.at(-1)).toBe("24h"));
    expect(pane.scrollTop).toBe(1800);

    // Manual queue refresh keeps current scroll offset.
    const readsBeforeRefresh = queueReads;
    fireEvent.click(screen.getByRole("button", { name: "Refresh queue" }));
    await waitFor(() => expect(queueReads).toBe(readsBeforeRefresh + 1));
    expect(pane.scrollTop).toBe(1800);

    // Project selection keeps current scroll offset.
    fireEvent.click(screen.getByRole("button", { name: "Select project" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Queue and history scope").textContent).toContain(
        MINSKY_PROJECT.displayName ?? MINSKY_PROJECT.slug
      )
    );
    expect(pane.scrollTop).toBe(1800);

    // Same-page PR peek and Back keep scroll offset, project and opener focus;
    // opening a second peek after Back (POP -> PUSH while mounted) must not reset to top.
    const prLink = await screen.findByRole("link", { name: /Keep queue evidence scoped/ });
    fireEvent.click(prLink);
    const backFromPeek = await screen.findByRole("button", {
      name: "Back from changeset team/project#7",
    });
    expect(pane.scrollTop).toBe(1800);
    fireEvent.click(backFromPeek);
    expect(screen.queryByRole("button", { name: /Back from changeset/ })).toBeNull();
    expect(pane.scrollTop).toBe(1800);
    expect(restorePeekOpenerFocus()).toBe(true);
    expect(document.activeElement).toBe(prLink);
    expect(screen.getByLabelText("Queue and history scope").textContent).toContain(
      MINSKY_PROJECT.displayName ?? MINSKY_PROJECT.slug
    );

    fireEvent.click(prLink);
    const secondBack = await screen.findByRole("button", {
      name: "Back from changeset team/project#7",
    });
    expect(pane.scrollTop).toBe(1800);
    fireEvent.click(secondBack);
    expect(pane.scrollTop).toBe(1800);

    // Explicit section jump still aligns the target heading inside the pane.
    const historyHeading = screen.getByRole("heading", { name: "History" });
    historyHeading.style.scrollMarginTop = "16px";
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(document.activeElement).toBe(historyHeading);
    expect(pane.scrollTop).toBe(1784);

    // Browser Back (POP) that remounts ReviewerPage preserves the restored main scroll offset.
    fireEvent.click(screen.getByRole("link", { name: "Service details" }));
    await screen.findByRole("heading", { name: "Services" });
    pane.scrollTop = 1800;
    fireEvent.click(screen.getByRole("button", { name: "Browser back" }));
    await screen.findByRole("heading", { name: "Reviewer" });
    expect(pane.scrollTop).toBe(1800);
  } finally {
    if (previous === null) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, previous);
  }
});
