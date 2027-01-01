import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ProjectProvider } from "../lib/project-context";
import { PEEZOMBIE_PROJECT, requestUrl, stubProjectsRoute } from "../lib/test-support/projects";
import { HomePage } from "./HomePage";

const savedFetch = globalThis.fetch;
const projectKey = "cockpit.project.v1";
const minute = 60_000;

function run(id: string, title: string, liveness: string, age: number | null) {
  return {
    kind: "dispatched-agent",
    sessionId: id,
    title: "branch-" + id,
    taskTitle: title,
    shortId: "ws#" + id,
    liveness,
    lastActivityAt: age === null ? null : new Date(Date.now() - age * minute).toISOString(),
  };
}

interface Sample {
  agents?: unknown;
  cachedAt?: number;
  queryClient?: QueryClient;
  events?: unknown;
  parent?: string;
  project?: boolean;
  broken?: "agents" | "activity";
}

function show({
  agents = [],
  events = [],
  parent,
  project,
  broken,
  cachedAt,
  queryClient,
}: Sample) {
  if (project) localStorage.setItem(projectKey, PEEZOMBIE_PROJECT.slug);
  const requests: URL[] = [];
  const now = Date.now();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(requestUrl(input)), "https://fixture.invalid");
    requests.push(url);
    const path = url.pathname;
    const ok = (payload: unknown) => Response.json({ state: "ok", payload });
    if (path === "/api/asks")
      return Response.json({
        asks: parent
          ? [
              {
                id: "q",
                kind: "direction.decide",
                state: "routed",
                title: "Which plan?",
                createdAt: new Date(now - minute).toISOString(),
                parentSessionId: parent,
                parentTaskId: "mt#42",
                metadata: {},
              },
            ]
          : [],
      });
    if (path === "/api/standing-goals")
      return Response.json({ now, list: null, staleAfterMs: minute });
    if (path === "/api/widget/attention/data") return ok({ totalPending: parent ? 1 : 0 });
    if (path === "/api/widget/agents/data")
      return broken === "agents" ? new Response("", { status: 503 }) : ok({ agents });
    if (path === "/api/activity")
      return broken === "activity"
        ? new Response("", { status: 503 })
        : Response.json({ events, limit: 100 });
    if (path.startsWith("/api/widget/")) return ok({});
    throw Error("Unexpected route " + path);
  }) as typeof fetch;
  stubProjectsRoute();
  const client = queryClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (cachedAt !== undefined)
    client.setQueryData(
      ["agents", null],
      { state: "ok", payload: { agents } },
      { updatedAt: cachedAt }
    );
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ProjectProvider>
          <HomePage />
        </ProjectProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return requests;
}

function fleet() {
  return within(screen.getByRole("region", { name: "Fleet" }));
}

afterEach(() => {
  cleanup();
  globalThis.fetch = savedFetch;
  localStorage.removeItem(projectKey);
});

describe("Home decisions and workspace activity", () => {
  test("opens the named recent stale workspace, excluding older and future readings", async () => {
    show({
      agents: [
        run("a/b", "Import receipts", "stale", 47),
        run("2", "Old importer", "stale", 1500),
        run("3", "Clock skew", "stale", -30),
      ],
    });
    const row = await fleet().findByRole("link", { name: /Import receipts/ });
    expect(row.getAttribute("href")).toBe("/agents/a%2Fb");
    expect(row.textContent).toContain("Check workspace");
    expect(row.textContent).not.toMatch(/stopped|finished/);
    expect(fleet().getByLabelText("Fleet status — open agents").getAttribute("href")).toBe(
      "/agents"
    );
    expect(fleet().queryByText("Old importer")).toBeNull();
    expect(fleet().queryByText("Clock skew")).toBeNull();
  });
  test("bounds every project activity read to the moving 90-minute window in a separate cache", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const windowStart = () => Date.now() - 90 * minute;
    const before = windowStart();
    const views = show({
      project: true,
      agents: [run("3", "Refresh list", "healthy", 1)],
      queryClient: client,
    });
    const history = () => views.filter((u) => u.pathname === "/api/activity");
    await waitFor(() => expect(history()).toHaveLength(1));
    const after = windowStart();
    // A refetch exercises the same query function used by the periodic poll.
    await waitFor(() => expect(windowStart()).toBeGreaterThan(after));
    const next = windowStart();
    await client.refetchQueries({ queryKey: ["activity"], type: "active" });
    const calls = history();
    expect(calls).toHaveLength(2);
    for (const u of calls) {
      expect(u.searchParams.get("project")).toBe(PEEZOMBIE_PROJECT.slug);
      expect(u.searchParams.get("limit")).toBe("100");
    }
    const start = (url: URL | undefined) => Date.parse(url?.searchParams.get("since") ?? "");
    expect(start(calls[0])).toBeGreaterThanOrEqual(before);
    expect(start(calls[0])).toBeLessThanOrEqual(after);
    expect(start(calls[1])).toBeGreaterThanOrEqual(next);
    expect(start(calls[1])).toBeLessThanOrEqual(windowStart());
    expect(client.getQueryState(["activity", "all", true, PEEZOMBIE_PROJECT.slug])).toBeUndefined();
  });

  test("uses one scoped feed, with only time marks tied to this workspace", async () => {
    const event = (id: string, age: number) => ({
      id: id + "-" + age,
      relatedSessionId: id,
      createdAt: new Date(Date.now() - age * minute).toISOString(),
    });
    const views = show({
      project: true,
      agents: [run("1", "Search index", "healthy", 1), run("2", "Edit copy", "idle", 24)],
      events: [
        event("1", 45),
        event("1", 95),
        event("1", -10),
        event("3", 15),
        { relatedSessionId: "1", createdAt: "bad" },
      ],
    });
    const first = await fleet().findByRole("link", { name: /Search index/ });
    await waitFor(() => expect(first.querySelectorAll("[data-event-mark]")).toHaveLength(1));
    expect(first.querySelector("[data-event-mark]")?.getAttribute("x1")).toBe("50");
    expect(first.textContent).not.toContain("%");
    expect(first.querySelector('[role="img"]')?.getAttribute("aria-label")).toContain("1 event");
    expect(
      fleet()
        .getByRole("link", { name: /Edit copy/ })
        .querySelectorAll("[data-event-mark]")
    ).toHaveLength(0);
    const calls = views.filter((x) => x.pathname === "/api/activity");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.searchParams.get("project")).toBe(PEEZOMBIE_PROJECT.slug);
    expect(calls[0]?.searchParams.get("limit")).toBe("100");
  });
  test("does not draw unsampled time as silence when the event cap is reached", async () => {
    const events = Array.from({ length: 100 }, (_, index) => ({
      relatedSessionId: "1",
      createdAt: new Date(Date.now() - (index % 10) * minute).toISOString(),
    }));
    show({
      agents: [run("1", "Busy index", "healthy", 1), run("2", "Quiet copy", "idle", 4)],
      events,
    });
    await fleet().findByText(/Sample capped ·/);
    const quiet = fleet().getByRole("link", { name: /Quiet copy/ });
    expect(within(quiet).getByRole("img").getAttribute("aria-label")).toMatch(
      /capped.*not sampled/i
    );
    expect(within(quiet).getByRole("img").getAttribute("aria-label")).not.toMatch(
      /over 90 minutes/
    );
    expect(fleet().getByText((_, node) => node?.textContent === "−9m")).toBeDefined();
    expect(fleet().queryByText((_, node) => node?.textContent === "−90m")).toBeNull();
  });
  test("marks a project's partial history even when the task-scoped feed has no matches", async () => {
    // The server drops workspace events with no project task. No matching
    // event in the response is not evidence that this workspace was silent.
    const views = show({ project: true, agents: [run("7", "Check invoices", "healthy", 3)] });
    const row = await fleet().findByRole("link", { name: /Check invoices/ });
    await fleet().findByText("Partial history · events with a project task only");
    expect(within(row).getByRole("img").getAttribute("aria-label")).toMatch(
      /partial.*no matching events/i
    );
    expect(
      views.filter((x) => x.pathname === "/api/activity").map((x) => x.searchParams.get("project"))
    ).toEqual([PEEZOMBIE_PROJECT.slug]);
  });

  test("announces individual event positions separately from the workspace time", async () => {
    const events = [84, 6].map((age) => ({
      relatedSessionId: "1",
      createdAt: new Date(Date.now() - age * minute).toISOString(),
    }));
    show({ agents: [run("1", "Index updates", "idle", 2)], events });
    const row = await fleet().findByRole("link", { name: /Index updates/ });
    await waitFor(() => expect(row.querySelectorAll("[data-event-mark]")).toHaveLength(2));
    const label = within(row).getByRole("img").getAttribute("aria-label");
    expect(label).toContain("84 minutes ago");
    expect(label).toContain("6 minutes ago");
    expect(label).not.toMatch(/partial|2 minutes ago/i);
  });

  test("names the linked workspace without turning it into a second Ask target", async () => {
    show({
      parent: "2",
      agents: [
        { ...run("1", "Unrelated", "healthy", 4), taskId: "mt#42" },
        run("2", "Export invoices", "idle", 28),
      ],
    });
    const ask = await screen.findByRole("link", { name: /Which plan/ });
    await waitFor(() => expect(ask.textContent).toContain("Export invoices"));
    expect(ask.textContent).not.toContain("Unrelated");
    expect(ask.getAttribute("href")).toBe("/ask/q");
    expect(ask.querySelector("a,button")).toBeNull();
  });
  test("keeps names and links when history and last activity are missing", async () => {
    show({ agents: [run("1", "Adjust forms", "healthy", null)], broken: "activity" });
    // The SVG title and visible legend both describe the missing feed.
    await fleet().findByText("Activity unavailable", { selector: "span" });
    expect(fleet().getByRole("img", { name: "Activity unavailable" })).toBeDefined();
    const row = fleet().getByRole("link", { name: /Adjust forms/ });
    expect(row.getAttribute("href")).toBe("/agents/1");
    expect(row.textContent).toContain("Time unknown");
    expect(row.querySelector("[data-event-mark]")).toBeNull();
  });
  test("gives a visible count and latest event time independently of the workspace time", async () => {
    const events = [31, 7].map((age) => ({
      relatedSessionId: "4",
      createdAt: new Date(Date.now() - age * minute).toISOString(),
    }));
    show({ agents: [run("4", "Clean inventory", "idle", 2)], events });
    const row = await fleet().findByRole("link", { name: /Clean inventory/ });
    await within(row).findByText("2 events · 7m ago", { selector: "span" });
    expect(within(row).getByText("2m ago")).toBeDefined();
  });

  test("never plots the legacy creation fallback as a measured signal", async () => {
    // The agents widget supplies createdAt in lastActivityAt when the
    // workspace record has no activity. Its wire value has no source tag.
    const record = {
      createdAt: new Date(Date.now() - 13 * minute).toISOString(),
      lastActivityAt: null,
    };
    show({
      agents: [
        {
          ...run("1", "New workspace", "healthy", null),
          lastActivityAt: record.lastActivityAt ?? record.createdAt,
        },
      ],
    });
    const row = await fleet().findByRole("link", { name: /New workspace/ });
    await within(row).findByText("No matching events", { selector: "span" });
    expect(row.querySelectorAll("svg[role=img] line")).toHaveLength(0);
    expect(fleet().queryByText("Last seen")).toBeNull();
    expect(
      fleet().getByText("Activity or creation", { selector: "span.text-right" })
    ).toBeDefined();
    expect(row.getAttribute("href")).toBe("/agents/1");
  });

  test("uses the remount clock even if the cached reading is still fresh", async () => {
    const now = Date.now();
    show({
      cachedAt: now - 8_000,
      agents: [
        run("1", "Aged out", "stale", 1440.05),
        run("2", "After cache write", "stale", 0.05),
      ],
    });
    expect(fleet().queryByText("Aged out")).toBeNull();
    expect(fleet().getByText("After cache write")).toBeDefined();
  });

  test("limits the empty message and counts to workspaces when drives are active", async () => {
    show({ agents: [{ kind: "driven-session", liveness: "healthy", sessionId: "drive-1" }] });
    const index = await fleet().findByLabelText("Fleet status — open agents");
    expect(index.textContent).toContain("Workspaces");
    expect(index.getAttribute("href")).toBe("/agents");
    expect(fleet().getByText("No recent workspace activity")).toBeDefined();
    expect(fleet().queryByText("No recent agent work")).toBeNull();
  });

  test("distinguishes an empty fleet from lost readings", async () => {
    show({ agents: [] });
    // The empty state only covers workspaces, even with no other records.
    await fleet().findByText("No recent workspace activity");
    expect(fleet().queryByText("Activity unavailable")).toBeNull();
  });
  test("does not report idle for an invalid fleet payload", async () => {
    show({ agents: null });
    await fleet().findByText("Agent status unavailable");
    expect(fleet().queryByText("No recent workspace activity")).toBeNull();
    expect(fleet().queryByText("No recent agent work")).toBeNull();
  });
  test("reveals more work without losing stale rows or inventing progress", async () => {
    const list = Array.from({ length: 8 }, (_, i) =>
      run(String(i), "Section " + i, "healthy", i + 2)
    );
    show({ agents: [...list, run("late", "Check archive", "stale", 61)] });
    const more = await fleet().findByRole("button", { name: /Show .*more/ });
    expect(fleet().getByRole("link", { name: /Check archive/ })).toBeDefined();
    expect(more.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(more);
    expect(fleet().getByText("Section 7")).toBeDefined();
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(fleet().queryByRole("progressbar")).toBeNull();
  });
});
