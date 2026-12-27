/**
 * Tests for the TaskList widget's tasks-page pass (mt#2919).
 *
 * Pure coverage: supervision-loop status priority ordering, the COMPLETED
 * retirement (ALL_STATUSES no longer lists it; taskSortFn no longer
 * special-cases it). Component coverage: default-render foregrounds the
 * active working set above the TODO/DONE/CLOSED tail, and no COMPLETED
 * filter pill is rendered.
 */
import { describe, test, expect, afterEach } from "bun:test";
import { render, screen, cleanup, fireEvent, waitFor, act } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ProjectProvider, useProject } from "../lib/project-context";
import {
  TaskList,
  ALL_STATUSES,
  STATUS_SORT_PRIORITY,
  statusPriority,
  taskSortFn,
  selectionNeedsTerminal,
  type TaskListItem,
} from "./TaskList";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function task(
  overrides: Partial<TaskListItem> & Pick<TaskListItem, "id" | "status">
): TaskListItem {
  return {
    title: `Task ${overrides.id}`,
    kind: "implementation",
    tags: [],
    parentId: null,
    project: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Pure functions
// ---------------------------------------------------------------------------

describe("ALL_STATUSES", () => {
  test("does not list the retired COMPLETED status", () => {
    expect(ALL_STATUSES).not.toContain("COMPLETED");
  });

  test("lists exactly the canonical state machine's 8 statuses", () => {
    expect([...ALL_STATUSES].sort()).toEqual(
      ["TODO", "PLANNING", "READY", "IN-PROGRESS", "IN-REVIEW", "DONE", "BLOCKED", "CLOSED"].sort()
    );
  });
});

describe("statusPriority", () => {
  test("ranks the active supervision loop above READY above the backlog above the settled tail", () => {
    expect(statusPriority("IN-REVIEW")).toBeLessThan(statusPriority("BLOCKED"));
    expect(statusPriority("BLOCKED")).toBeLessThan(statusPriority("IN-PROGRESS"));
    expect(statusPriority("IN-PROGRESS")).toBeLessThan(statusPriority("READY"));
    expect(statusPriority("READY")).toBeLessThan(statusPriority("PLANNING"));
    expect(statusPriority("PLANNING")).toBeLessThan(statusPriority("TODO"));
    expect(statusPriority("TODO")).toBeLessThan(statusPriority("DONE"));
    expect(statusPriority("DONE")).toBeLessThan(statusPriority("CLOSED"));
  });

  test("is case-insensitive", () => {
    expect(statusPriority("in-review")).toBe(statusPriority("IN-REVIEW"));
  });

  test("falls back to TODO's priority for an unrecognized status (e.g. the retired COMPLETED)", () => {
    expect(statusPriority("COMPLETED")).toBe(statusPriority("TODO"));
    expect(statusPriority("SOME-UNKNOWN-STATUS")).toBe(statusPriority("TODO"));
  });

  test("covers every key in STATUS_SORT_PRIORITY with a distinct rank", () => {
    const ranks = Object.values(STATUS_SORT_PRIORITY);
    expect(new Set(ranks).size).toBe(ranks.length);
  });
});

describe("taskSortFn", () => {
  test("status key sorts by supervision priority, not alphabetically", () => {
    const items = [
      task({ id: "mt#1", status: "TODO" }),
      task({ id: "mt#2", status: "IN-REVIEW" }),
      task({ id: "mt#3", status: "DONE" }),
      task({ id: "mt#4", status: "BLOCKED" }),
    ];
    const sorted = [...items].sort((a, b) => taskSortFn(a, b, "status", "asc"));
    expect(sorted.map((t) => t.status)).toEqual(["IN-REVIEW", "BLOCKED", "TODO", "DONE"]);
  });

  test("status key descending reverses the priority order", () => {
    const items = [task({ id: "mt#1", status: "TODO" }), task({ id: "mt#2", status: "IN-REVIEW" })];
    const sorted = [...items].sort((a, b) => taskSortFn(a, b, "status", "desc"));
    expect(sorted.map((t) => t.status)).toEqual(["TODO", "IN-REVIEW"]);
  });

  test("id key still sorts numerically (unaffected by the status-priority change)", () => {
    const items = [
      task({ id: "mt#20", status: "TODO" }),
      task({ id: "mt#3", status: "TODO" }),
      task({ id: "mt#100", status: "TODO" }),
    ];
    const sorted = [...items].sort((a, b) => taskSortFn(a, b, "id", "asc"));
    expect(sorted.map((t) => t.id)).toEqual(["mt#3", "mt#20", "mt#100"]);
  });
});

// ---------------------------------------------------------------------------
// Component — default view foregrounds the active working set
// ---------------------------------------------------------------------------

const originalFetch = globalThis.fetch;

interface StubProject {
  id: string;
  slug: string;
  displayName: string | null;
}

/**
 * `projects` defaults to `[]` — an empty list keeps the selector hidden and
 * selectedSlug at "All projects", matching this suite's pre-mt#2418
 * unscoped-fetch assertions. Tests exercising the mt#4729 project-badge
 * states pass 2+ fixtures explicitly.
 */
function stubTasks(tasks: TaskListItem[], projects: StubProject[] = []) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/widget/task-list/data")) {
      return new Response(JSON.stringify({ state: "ok", payload: { tasks } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    // ProjectProvider (mt#2418) fetches /api/projects on mount.
    if (url.includes("/api/projects")) {
      return new Response(JSON.stringify({ projects }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as unknown as typeof fetch;
}

function renderList() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ProjectProvider>
          <TaskList />
        </ProjectProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("TaskList component", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    cleanup();
  });

  test("default view renders the active working set above the TODO/DONE tail", async () => {
    stubTasks([
      task({ id: "mt#100", status: "TODO", title: "Backlog item" }),
      task({ id: "mt#200", status: "DONE", title: "Settled item" }),
      task({ id: "mt#300", status: "IN-REVIEW", title: "Needs review" }),
      task({ id: "mt#400", status: "BLOCKED", title: "Needs unblocking" }),
    ]);
    renderList();
    await waitFor(() => expect(screen.getByText("Needs review")).toBeDefined());

    const rowTitles = screen
      .getAllByText(/Backlog item|Settled item|Needs review|Needs unblocking/)
      .map((el) => el.textContent);
    expect(rowTitles).toEqual(["Needs review", "Needs unblocking", "Backlog item", "Settled item"]);
  });

  test("does not render a COMPLETED filter pill", async () => {
    stubTasks([task({ id: "mt#100", status: "TODO" })]);
    renderList();
    await waitFor(() => expect(screen.getByText("Task mt#100")).toBeDefined());
    expect(screen.queryByLabelText("Filter by COMPLETED")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Component — status filter pills (mt#5660)
//
// happy-dom does not resolve the theme's colors, so the contrast ratios
// themselves are measured in a real browser
// (scripts/measure-task-filter-contrast.ts). These pin the two things that
// made the labels unreadable, plus the cue for the pressed state.
// ---------------------------------------------------------------------------

describe("TaskList status filter pills (mt#5660)", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    window.history.replaceState(null, "", "/");
    cleanup();
  });

  const pill = (status: string) => screen.getByRole("button", { name: `Filter by ${status}` });

  async function renderPills() {
    stubTasks([
      task({ id: "mt#100", status: "TODO", title: "Backlog item" }),
      task({ id: "mt#300", status: "IN-REVIEW", title: "Needs review" }),
    ]);
    renderList();
    await waitFor(() => expect(screen.getByText("Needs review")).toBeDefined());
  }

  function expectUnselectedReadable(status: string) {
    const button = pill(status);
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(button.className).toContain("text-muted-foreground");
    expect(button.className).toContain("text-small");
    expect(button.style.color).toBe("");
    expect(button.style.opacity).toBe("");
    expect(button.className).not.toContain("transition");
    expect(button.querySelector("svg")).toBeNull();
  }

  test("unselected pills use the readable text token and are never faded", async () => {
    await renderPills();
    for (const status of ALL_STATUSES) expectUnselectedReadable(status);

    fireEvent.click(pill("TODO"));

    for (const status of ALL_STATUSES.filter((s) => s !== "TODO")) {
      expectUnselectedReadable(status);
    }
  });

  test("selected pills carry a check mark, and multi-select toggles and clears", async () => {
    await renderPills();

    fireEvent.click(pill("TODO"));
    fireEvent.click(pill("IN-REVIEW"));
    for (const status of ["TODO", "IN-REVIEW"]) {
      expect(pill(status).getAttribute("aria-pressed")).toBe("true");
      expect(pill(status).querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
      expect(pill(status).className).toContain("text-small");
      expect(pill(status).textContent).toBe(status);
    }

    fireEvent.click(pill("TODO"));
    expectUnselectedReadable("TODO");
    expect(screen.queryByText("Backlog item")).toBeNull();
    expect(screen.getByText("Needs review")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    for (const status of ALL_STATUSES) expectUnselectedReadable(status);
  });

  test("a selection matching nothing keeps the pills and reports zero results", async () => {
    await renderPills();

    fireEvent.click(pill("BLOCKED"));

    expect(screen.getByText("No tasks match these filters")).toBeDefined();
    expect(pill("BLOCKED").getAttribute("aria-pressed")).toBe("true");
  });
});

// ---------------------------------------------------------------------------
// Component — project badge states (mt#4729)
// ---------------------------------------------------------------------------

const MINSKY_PROJECT: StubProject = {
  id: "p-minsky",
  slug: "edobry/minsky",
  displayName: "Minsky",
};
const PEEZOMBIE_PROJECT: StubProject = {
  id: "p-peezombie",
  slug: "edobry/peezombie",
  displayName: null,
};

describe("TaskList project badge", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    cleanup();
  });

  test("renders a project badge per row when 2+ projects exist and none is selected", async () => {
    stubTasks(
      [
        task({ id: "mt#100", status: "TODO", title: "Minsky task", project: "edobry/minsky" }),
        task({
          id: "mt#200",
          status: "TODO",
          title: "Peezombie task",
          project: "edobry/peezombie",
        }),
      ],
      [MINSKY_PROJECT, PEEZOMBIE_PROJECT]
    );
    renderList();
    await waitFor(() => expect(screen.getByText("Minsky task")).toBeDefined());

    // displayName wins for Minsky; peezombie's null displayName falls back
    // to its slug (mirrors ProjectSelector's own fallback).
    //
    // Waited for, not read synchronously (mt#5288): the badges come from the
    // PROJECTS query, a second fetch that can resolve after the task rows have
    // rendered. Asserting right after the rows appeared failed once in CI on a
    // commit it had passed on (run 49948592365, attempt 2).
    await waitFor(() => expect(screen.getByText("Minsky")).toBeDefined());
    await waitFor(() => expect(screen.getByText("edobry/peezombie")).toBeDefined());
  });

  test("suppresses the project badge when only one project is known", async () => {
    stubTasks(
      [task({ id: "mt#100", status: "TODO", title: "Solo task", project: "edobry/minsky" })],
      [MINSKY_PROJECT]
    );
    renderList();
    await waitFor(() => expect(screen.getByText("Solo task")).toBeDefined());
    expect(screen.queryByText("Minsky")).toBeNull();
  });

  test("suppresses the project badge when a single project is explicitly selected", async () => {
    // Guaranteed cleanup (mt#4730 PR #3471 R2): the prior version removed this
    // key only after the assertions below, so a thrown assertion left it set
    // for the rest of the shared `bun test` process — `localStorage` is a
    // single global installed once by dom-setup.ts, not reset per file. That
    // was harmless before mt#4730's apiFetch() started default-appending the
    // CURRENT selection to every fetch; afterward it broke
    // widget-client.test.ts's exact-URL assertions in CI, where this file
    // (under widgets/) runs before lib/widget-client.test.ts. try/finally
    // guarantees the leak cannot happen regardless of assertion outcome.
    try {
      localStorage.setItem("cockpit.project.v1", "edobry/minsky");
    } catch {
      /* jsdom/happy-dom always provides localStorage; ignore if not */
    }
    try {
      stubTasks(
        [task({ id: "mt#100", status: "TODO", title: "Scoped task", project: "edobry/minsky" })],
        [MINSKY_PROJECT, PEEZOMBIE_PROJECT]
      );
      renderList();
      await waitFor(() => expect(screen.getByText("Scoped task")).toBeDefined());
      expect(screen.queryByText("Minsky")).toBeNull();
    } finally {
      try {
        localStorage.removeItem("cockpit.project.v1");
      } catch {
        /* ignore */
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Terminal-status fetch predicate (mt#4774)
//
// The DONE/CLOSED filter buttons were dead controls: the widget payload omits
// terminal statuses by default, so selecting DONE narrowed a set that could
// never contain one. This predicate is what turns a selection into the
// larger fetch; the server half is pinned in
// `src/cockpit/widgets/task-list.test.ts`.
// ---------------------------------------------------------------------------

describe("selectionNeedsTerminal (mt#4774)", () => {
  test("false for the default 'all' selection — the active-work payload stays the default", () => {
    expect(selectionNeedsTerminal("all")).toBe(false);
    expect(selectionNeedsTerminal("")).toBe(false);
  });

  test("false for any selection of only non-terminal statuses", () => {
    expect(selectionNeedsTerminal("TODO")).toBe(false);
    expect(selectionNeedsTerminal("TODO,IN-PROGRESS,BLOCKED")).toBe(false);
  });

  test("true for DONE or CLOSED, alone or mixed with active statuses", () => {
    expect(selectionNeedsTerminal("DONE")).toBe(true);
    expect(selectionNeedsTerminal("CLOSED")).toBe(true);
    expect(selectionNeedsTerminal("TODO,DONE")).toBe(true);
    expect(selectionNeedsTerminal("DONE,CLOSED")).toBe(true);
  });

  test("normalizes case and whitespace the same way the filter itself does", () => {
    // parseStatusFilter upper-cases and trims, so a URL-typed ?tl_status=done
    // must opt in too — otherwise a hand-edited deep link renders empty.
    expect(selectionNeedsTerminal("done")).toBe(true);
    expect(selectionNeedsTerminal(" DONE , TODO ")).toBe(true);
  });

  // NOT covered here, deliberately: "selecting DONE in a scope with zero DONE
  // tasks shows the empty banner rather than hanging on Loading" — the PR
  // #3530 R1 defect. Two approaches were tried and both fail at the same
  // point: this widget's status filter is URL-persisted through
  // `history.replaceState`, and under happy-dom that write is not reflected
  // back into `window.location.search`, so `useListControls` never observes
  // the change. Seeding the URL before render and clicking the real chip both
  // leave the filter at "all", which makes any assertion here vacuous — the
  // first attempt DID pass in the full suite while failing in isolation,
  // which is what a vacuous pass looks like.
  //
  // The behavior is verified in a real browser instead (recorded in the PR),
  // the same split `src/cockpit/CLAUDE.md` prescribes for anything happy-dom
  // structurally cannot observe. The defect is also gone by construction
  // rather than by re-gating: R2 deletes the suppression branch entirely, so
  // there is no state left that can fail to clear.

  test("every status the UI offers is classified — no status silently misses the opt-in", () => {
    // Guards the pair: ALL_STATUSES drives the buttons, and each one either
    // needs the larger payload or is present in the default one. A status
    // added to the UI later shows up here as a decision to make.
    const needsFetch = ALL_STATUSES.filter((s) => selectionNeedsTerminal(s));
    expect(needsFetch.sort()).toEqual(["CLOSED", "DONE"]);
  });
});

// ---------------------------------------------------------------------------
// Narrow lists (mt#5659) — widths are measured in a real browser by
// scripts/measure-cockpit-narrow-titles.ts.
// ---------------------------------------------------------------------------

describe("TaskList rows on narrow lists (mt#5659)", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    cleanup();
  });

  test("one link per task carries the title and ids, and names the parent id", async () => {
    stubTasks([
      task({ id: "mt#100", status: "TODO", title: "Child work", parentId: "mt#90" }),
      task({ id: "mt#101", status: "TODO", title: "Root work" }),
    ]);
    renderList();
    await waitFor(() => expect(screen.getByText("Child work")).toBeDefined());

    const child = screen.getByText("Child work").closest("a");
    expect(child?.getAttribute("href")).toBe("/tasks/mt%23100");
    expect(child?.textContent).toContain("mt#100");
    expect(child?.textContent).toContain("parent mt#90");
    expect(screen.getByText("Root work").closest("a")?.textContent).not.toContain("parent");
  });

  test("sorting stays reachable from the control bar, which the narrow list keeps", async () => {
    stubTasks([task({ id: "mt#100", status: "TODO" })]);
    renderList();
    await waitFor(() => expect(screen.getByText("Task mt#100")).toBeDefined());

    for (const name of [/^ID/, /^Title/, /^Status/, /^Kind/]) {
      const sorters = screen.getAllByRole("button", { name });
      expect(sorters.some((b) => b.getAttribute("aria-pressed") !== null)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Component — loading and failure after a filter change (mt#5811)
// ---------------------------------------------------------------------------

/**
 * A task-list endpoint whose widened and project-scoped responses are held
 * until the test answers them. `held` lists the unanswered requests.
 */
function stubSlowTasks(projects: StubProject[] = []) {
  const held: Array<{ answer: (body: unknown) => Promise<void>; fail: () => Promise<void> }> = [];
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  const active = [task({ id: "mt#100", status: "TODO", title: "Backlog item" })];
  const control = { held, failActive: false };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/projects")) return json({ projects });
    if (!url.includes("/api/widget/task-list/data")) {
      throw new Error(`Unexpected fetch in test: ${url}`);
    }
    const otherProject = url.includes("peezombie");
    if (!url.includes("includeTerminal") && !otherProject) {
      if (control.failActive) throw new TypeError("Failed to fetch");
      return json({ state: "ok", payload: { tasks: active } });
    }
    return new Promise<Response>((resolve, reject) => {
      held.push({
        answer: async (body) => {
          await act(async () => resolve(json(body)));
        },
        fail: async () => {
          await act(async () => reject(new TypeError("Failed to fetch")));
        },
      });
    });
  }) as unknown as typeof fetch;
  return control;
}

const widened = {
  state: "ok",
  payload: {
    tasks: [
      task({ id: "mt#100", status: "TODO", title: "Backlog item" }),
      task({ id: "mt#200", status: "DONE", title: "Settled item" }),
      task({ id: "mt#201", status: "CLOSED", title: "Dropped item" }),
    ],
  },
};

function ProjectSwitch() {
  const { setSelectedSlug } = useProject();
  return (
    <>
      <button onClick={() => setSelectedSlug(PEEZOMBIE_PROJECT.slug)}>Switch project</button>
      <button onClick={() => setSelectedSlug(MINSKY_PROJECT.slug)}>Switch back</button>
    </>
  );
}

describe("TaskList filter changes while loading (mt#5811)", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    window.history.replaceState(null, "", "/");
    localStorage.removeItem("cockpit.project.v1");
    cleanup();
  });

  const pill = (status: string) => screen.getByRole("button", { name: `Filter by ${status}` });
  const rows = () => screen.queryByText("Backlog item");

  function mount() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ProjectProvider>
            <ProjectSwitch />
            <TaskList />
          </ProjectProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );
    return queryClient;
  }

  async function mountLoaded() {
    const queryClient = mount();
    await waitFor(() => expect(rows()).not.toBeNull());
    return queryClient;
  }

  /** Focus a pill and activate it, as Space or Enter on a focused button does. */
  function activate(status: string) {
    const button = pill(status);
    button.focus();
    fireEvent.click(button);
    return button;
  }

  function expectStillFocused(button: HTMLElement, status: string) {
    expect(button.isConnected).toBe(true);
    expect(pill(status)).toBe(button);
    expect(document.activeElement).toBe(button);
  }

  test.each([
    ["DONE", "Settled item"],
    ["CLOSED", "Dropped item"],
  ])("%s keeps the pill, its focus and the previous rows while loading", async (status, title) => {
    const server = stubSlowTasks();
    await mountLoaded();

    const button = activate(status);
    await waitFor(() => expect(server.held.length).toBe(1));

    expectStillFocused(button, status);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("status").textContent).toBe("Loading tasks…");
    expect(rows()).not.toBeNull();
    expect(screen.queryByText("No tasks match these filters")).toBeNull();

    await server.held[0]?.answer(widened);
    await waitFor(() => expect(screen.getByText(title)).toBeDefined());
    expect(rows()).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("");
    expectStillFocused(button, status);
  });

  test.each([
    ["a request that fails", null, /Failed to load tasks/],
    ["a degraded payload", { state: "degraded", reason: "Database offline" }, /Database/],
  ])("%s leaves the filters usable, and removing the filter recovers", async (...args) => {
    const [, body, message] = args;
    const server = stubSlowTasks();
    await mountLoaded();

    const button = activate("DONE");
    await waitFor(() => expect(server.held.length).toBe(1));
    await (body ? server.held[0]?.answer(body) : server.held[0]?.fail());

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(message));
    expectStillFocused(button, "DONE");
    expect(rows()).toBeNull();

    fireEvent.click(button);
    await waitFor(() => expect(rows()).not.toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    expectStillFocused(button, "DONE");
  });

  test("a retry of a failed load does not bring the previous rows back", async () => {
    const server = stubSlowTasks();
    const queryClient = await mountLoaded();

    activate("DONE");
    await waitFor(() => expect(server.held.length).toBe(1));
    await server.held[0]?.fail();
    await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());

    act(() => void queryClient.refetchQueries({ queryKey: ["task-list"], type: "active" }));
    await waitFor(() => expect(server.held.length).toBe(2));

    expect(screen.getByRole("status").textContent).toBe("Loading tasks…");
    expect(rows()).toBeNull();
    await server.held[1]?.answer(widened);
  });

  test("a failed background refresh keeps the filters and focus", async () => {
    const server = stubSlowTasks();
    const queryClient = await mountLoaded();
    const button = pill("TODO");
    button.focus();

    server.failActive = true;
    await act(() => queryClient.refetchQueries({ queryKey: ["task-list"] }));

    await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());
    expectStillFocused(button, "TODO");
  });

  test("switching project during a filter load never shows the previous project's rows", async () => {
    const server = stubSlowTasks([MINSKY_PROJECT, PEEZOMBIE_PROJECT]);
    localStorage.setItem("cockpit.project.v1", MINSKY_PROJECT.slug);
    await mountLoaded();

    activate("DONE");
    await waitFor(() => expect(server.held.length).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "Switch project" }));
    await waitFor(() => expect(server.held.length).toBe(2));

    expect(rows()).toBeNull();
    expect(screen.getByText("Loading…")).toBeDefined();

    // The old project's late answer must not surface either.
    await server.held[0]?.answer(widened);
    expect(screen.queryByText("Settled item")).toBeNull();
    expect(rows()).toBeNull();

    // Nor when the new project's load fails.
    await server.held[1]?.fail();
    await waitFor(() => expect(screen.getByText(/Failed to load tasks/)).toBeDefined());
    expect(rows()).toBeNull();
  });

  test("a filter load after switching to a cached, failing project shows no other rows", async () => {
    const server = stubSlowTasks([MINSKY_PROJECT, PEEZOMBIE_PROJECT]);
    localStorage.setItem("cockpit.project.v1", MINSKY_PROJECT.slug);
    const queryClient = await mountLoaded();
    const switchTo = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

    // Cache the second project's tasks, then make its refresh fail.
    switchTo("Switch project");
    await waitFor(() => expect(server.held.length).toBe(1));
    await server.held[0]?.answer({
      state: "ok",
      payload: { tasks: [task({ id: "mt#900", status: "TODO", title: "Other item" })] },
    });
    await waitFor(() => expect(screen.getByText("Other item")).toBeDefined());
    act(() => void queryClient.refetchQueries({ queryKey: ["task-list", PEEZOMBIE_PROJECT.slug] }));
    await waitFor(() => expect(server.held.length).toBe(2));
    await server.held[1]?.fail();
    await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());

    switchTo("Switch back");
    await waitFor(() => expect(rows()).not.toBeNull());
    // Cached, so the list stays mounted through this switch.
    switchTo("Switch project");
    await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());
    expect(screen.queryByText("Loading…")).toBeNull();

    const before = server.held.length;
    activate("DONE");
    await waitFor(() => expect(server.held.length).toBe(before + 1));
    expect(screen.getByRole("status").textContent).toBe("Loading tasks…");
    expect(rows()).toBeNull();
  });

  test.each([
    ["a first load", false],
    ["a refresh", true],
  ])("the failure line of %s is the shared error state", async (_name, loadFirst) => {
    const server = stubSlowTasks();
    server.failActive = !loadFirst;
    const queryClient = loadFirst ? await mountLoaded() : mount();
    if (loadFirst) {
      server.failActive = true;
      await act(() => queryClient.refetchQueries({ queryKey: ["task-list"] }));
    }

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Failed to load tasks/);
    expect(alert.className).toContain("text-destructive");
    expect(alert.className).toContain("text-body");
  });

  test("the first load shows only its loading line", async () => {
    const server = stubSlowTasks([PEEZOMBIE_PROJECT]);
    localStorage.setItem("cockpit.project.v1", PEEZOMBIE_PROJECT.slug);
    mount();
    await waitFor(() => expect(server.held.length).toBe(1));

    expect(screen.getByText("Loading…")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Filter by DONE" })).toBeNull();
    await server.held[0]?.answer(widened);
  });
});
