/**
 * The first requests after the project selector changes (mt#5921), and whose
 * rows a list shows around a switch (mt#5937).
 *
 * The lists below are the real ones, mounted under the real `ProjectProvider`
 * with invented projects; only `fetch` is stubbed, and every address it is asked
 * for is recorded. The order matters here: a list's query starts in a child's
 * effect, which React runs before the provider's own effects.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { render, cleanup, waitFor, act } from "@testing-library/react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ProjectProvider, useProject } from "./project-context";
import { createTestQueryClient, jsonResponse } from "../test-utils/query-client";
import { TaskList } from "../widgets/TaskList";
import { Agents } from "../widgets/Agents";
import { WorkstreamsPage } from "../pages/WorkstreamsPage";
import { AsksPage } from "../pages/AsksPage";
import { WorkPackagesPage } from "../pages/WorkPackagesPage";
import { MemoriesList } from "../widgets/MemoriesList";

const STORAGE_KEY = "cockpit.project.v1";
const ALPHA = "invented/alpha";
const BETA = "invented/beta";
const MEMORIES = "/api/widget/memories-list/data";

const LISTS = [
  { name: "Tasks", path: "/api/widget/task-list/data", element: <TaskList /> },
  { name: "Asks", path: "/api/asks", element: <AsksPage /> },
  { name: "Agents", path: "/api/widget/agents/data", element: <Agents /> },
  {
    name: "Workstreams",
    path: "/api/widget/workstreams/data",
    element: <WorkstreamsPage />,
  },
  { name: "Work packages", path: "/api/work-packages", element: <WorkPackagesPage /> },
];

let requests: URL[] = [];
let select: (slug: string | null) => void = () => {};
/** Projects whose memories never arrive. */
let unanswered = new Set<string>();
const originalFetch = globalThis.fetch;

function SelectionHandle() {
  select = useProject().setSelectedSlug;
  return null;
}

beforeEach(() => {
  requests = [];
  unanswered = new Set();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://cockpit.test");
    requests.push(url);
    const scope = url.searchParams.get("project") ?? "everything";
    if (url.pathname === "/api/projects") {
      return jsonResponse({
        projects: [ALPHA, BETA].map((slug) => ({ id: slug, slug, displayName: null })),
      });
    }
    if (url.pathname === "/api/asks") return jsonResponse({ asks: [], total: 0 });
    if (url.pathname === "/api/work-packages") {
      return jsonResponse({
        workPackages: [
          { id: "mt#1", title: `Package of ${scope}`, status: "READY", memberCount: 1 },
        ],
      });
    }
    if (url.pathname === MEMORIES) {
      if (unanswered.has(scope)) return new Promise<Response>(() => {});
      const record = {
        id: `memory-${scope}`,
        shortId: "mem#1",
        type: "project",
        name: `Memory of ${scope}`,
        description: "invented",
        scope: "project",
        tags: [],
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      return jsonResponse({ state: "ok", payload: { records: [record], total: 1 } });
    }
    if (url.pathname === "/api/tasks/ids") return jsonResponse({ ids: [] });
    return jsonResponse({ state: "degraded", reason: "invented" });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  globalThis.fetch = originalFetch;
});

function mount(element: React.ReactElement, client: QueryClient = createTestQueryClient()) {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ProjectProvider>
          <SelectionHandle />
          {element}
        </ProjectProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

/** `?project=` of every request made to `path`, in order. */
function projectsAsked(path: string): (string | null)[] {
  return requests.filter((u) => u.pathname === path).map((u) => u.searchParams.get("project"));
}

async function firstAskedAfter(path: string, slug: string | null): Promise<string | null> {
  requests = [];
  act(() => select(slug));
  await waitFor(() => expect(projectsAsked(path).length).toBeGreaterThan(0));
  return projectsAsked(path)[0] ?? null;
}

describe.each(LISTS)("$name follows the project selector (mt#5921)", ({ path, element }) => {
  async function mountRemembering(slug: string, client?: QueryClient) {
    localStorage.setItem(STORAGE_KEY, slug);
    const result = mount(element, client);
    await waitFor(() => expect(projectsAsked(path).length).toBeGreaterThan(0));
    return result;
  }

  test("a reload asks for the remembered project", async () => {
    await mountRemembering(ALPHA);
    expect(projectsAsked(path)[0]).toBe(ALPHA);
  });

  test('switching to "All projects" asks for no project', async () => {
    await mountRemembering(ALPHA);
    expect(await firstAskedAfter(path, null)).toBeNull();
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  test("switching between two projects asks for the new one", async () => {
    await mountRemembering(ALPHA);
    expect(await firstAskedAfter(path, BETA)).toBe(BETA);
    expect(localStorage.getItem(STORAGE_KEY)).toBe(BETA);
  });

  // Another tab's selection reaches this one only through browser storage.
  test.each([ALPHA, null])(
    "keeps asking for %p after another tab selects a different project",
    async (mine) => {
      const client = createTestQueryClient();
      await mountRemembering(ALPHA, client);
      if (mine === null) await firstAskedAfter(path, null);

      localStorage.setItem(STORAGE_KEY, BETA);
      requests = [];
      // Only what is on screen; the list left behind keeps its own project.
      await act(() => client.refetchQueries({ type: "active" }));

      expect(projectsAsked(path).length).toBeGreaterThan(0);
      expect(new Set(projectsAsked(path))).toEqual(new Set([mine]));
    }
  );
});

describe("a switch between two projects (mt#5937)", () => {
  test.each([
    { name: "Work packages", element: <WorkPackagesPage />, row: "Package of" },
    { name: "Memories", element: <MemoriesList />, row: "Memory of" },
  ])("$name replaces the previous project's rows", async ({ element, row }) => {
    localStorage.setItem(STORAGE_KEY, ALPHA);
    const view = mount(element);
    await view.findByText(`${row} ${ALPHA}`);

    act(() => select(BETA));

    await view.findByText(`${row} ${BETA}`);
    expect(view.queryByText(`${row} ${ALPHA}`)).toBeNull();
  });

  test("Memories drops the previous project's rows before the new ones arrive", async () => {
    localStorage.setItem(STORAGE_KEY, ALPHA);
    unanswered.add(BETA);
    const view = mount(<MemoriesList />);
    await view.findByText(`Memory of ${ALPHA}`);

    act(() => select(BETA));

    await waitFor(() => expect(projectsAsked(MEMORIES)).toContain(BETA));
    expect(view.queryByText(`Memory of ${ALPHA}`)).toBeNull();
  });
});

describe('work packages never show one project\'s rows under "All projects" (mt#5921)', () => {
  test("the rows fetched for a project are replaced on switching", async () => {
    localStorage.setItem(STORAGE_KEY, ALPHA);
    const view = mount(<WorkPackagesPage />);
    await view.findByText(`Package of ${ALPHA}`);

    act(() => select(null));

    await view.findByText("Package of everything");
    expect(view.queryByText(`Package of ${ALPHA}`)).toBeNull();
  });
});

describe("a remembered project that no longer exists (mt#5921)", () => {
  test('the fall back to "All projects" asks for no project', async () => {
    localStorage.setItem(STORAGE_KEY, "invented/gone");
    mount(<TaskList />);
    const path = "/api/widget/task-list/data";

    await waitFor(() => expect(projectsAsked(path)).toContain(null));
    expect(projectsAsked(path)).toEqual(["invented/gone", null]);
  });
});
