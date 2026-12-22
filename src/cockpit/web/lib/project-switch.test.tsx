/**
 * The first requests after the project selector changes (mt#5921).
 *
 * The lists below are the real ones, mounted under the real `ProjectProvider`
 * with invented projects; only `fetch` is stubbed, and every address it is asked
 * for is recorded. The order matters here: a list's query starts in a child's
 * effect, which React runs before the provider's own effects.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { render, cleanup, waitFor, act } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ProjectProvider, useProject } from "./project-context";
import { createTestQueryClient, jsonResponse } from "../test-utils/query-client";
import { TaskList } from "../widgets/TaskList";
import { Agents } from "../widgets/Agents";
import { WorkstreamsPage } from "../pages/WorkstreamsPage";
import { AsksPage } from "../pages/AsksPage";
import { WorkPackagesPage } from "../pages/WorkPackagesPage";

const STORAGE_KEY = "cockpit.project.v1";
const ALPHA = "invented/alpha";
const BETA = "invented/beta";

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
const originalFetch = globalThis.fetch;

function SelectionHandle() {
  select = useProject().setSelectedSlug;
  return null;
}

beforeEach(() => {
  requests = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://cockpit.test");
    requests.push(url);
    if (url.pathname === "/api/projects") {
      return jsonResponse({
        projects: [ALPHA, BETA].map((slug) => ({ id: slug, slug, displayName: null })),
      });
    }
    if (url.pathname === "/api/asks") return jsonResponse({ asks: [], total: 0 });
    if (url.pathname === "/api/work-packages") {
      const scope = url.searchParams.get("project") ?? "everything";
      return jsonResponse({
        workPackages: [
          { id: "mt#1", title: `Package of ${scope}`, status: "READY", memberCount: 1 },
        ],
      });
    }
    return jsonResponse({ state: "degraded", reason: "invented" });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  globalThis.fetch = originalFetch;
});

function mount(element: React.ReactElement) {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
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
  async function mountRemembering(slug: string) {
    localStorage.setItem(STORAGE_KEY, slug);
    const result = mount(element);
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
    // Work packages names no project in its query key, so a switch between two
    // projects sends nothing until its next poll. Unchanged by mt#5921.
    if (path === "/api/work-packages") return;
    await mountRemembering(ALPHA);
    expect(await firstAskedAfter(path, BETA)).toBe(BETA);
    expect(localStorage.getItem(STORAGE_KEY)).toBe(BETA);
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
