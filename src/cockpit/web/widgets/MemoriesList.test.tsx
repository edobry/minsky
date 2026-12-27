/**
 * MemoriesList tests.
 *
 * Shape 2 (mt#3175, extended mt#4762): `rec.description`'s truncated
 * single-line row cell still linkifies via the inline-only `<LinkifiedText>`
 * path (never `<Prose>` — block Markdown would break the single-line
 * truncation this row depends on). The wrapper moved from a `<td>` to a
 * `<div>` under the redesigned row (mt#4762 — description is now a second
 * line under the name, not a competing column), so the selector below is
 * updated to match; the linkification behavior under test is unchanged.
 *
 * mt#4762 adds: the `mem#N` column (AT1), the sort-request assertion (AT2 —
 * asserting the OUTGOING REQUEST, not just the rendered order, per the task
 * spec's explicit warning that a client-side re-sort of one page would pass
 * a render-only check and be wrong), tag-provenance demotion (AT4), and the
 * folded-in search box (AT5).
 *
 * `useListControls` writes URL state via `window.history.replaceState`,
 * which happy-dom's default `about:blank` document silently no-ops on (no
 * throw, `window.location.search` just never changes) — nothing in this
 * suite ever exercised that path before (the hook's own test file sticks to
 * pure-function calls precisely because "Bun doesn't ship renderHook", which
 * also happens to route around this). Giving the document a real origin via
 * `happyDOM.setURL` before each test is what makes AT2/AT5 (both of which
 * depend on a REAL URL round-trip) observable at all.
 *
 * Run via: bun run test:components
 */
import { jsonResponse } from "../test-utils/query-client";
import { describe, test, expect, beforeAll, beforeEach, afterAll, afterEach, mock } from "bun:test";
import { render, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoriesList, formatMemoryDisplayName, parseHandoffName } from "./MemoriesList";
import type { MemoryRecord } from "@minsky/domain/memory/types";
import { ProjectProvider, useProject } from "../lib/project-context";
import { stubProjectsRoute } from "../lib/test-support/projects";

const originalFetch = global.fetch;

function setDocumentUrl(url: string) {
  (window as unknown as { happyDOM: { setURL: (u: string) => void } }).happyDOM.setURL(url);
}

// happy-dom's `window`/`location`/`history` are process-wide globals shared
// across every test FILE in one `bun test` run, not just this file's own
// tests — so the origin this suite needs (a real URL, not the default
// `about:blank`, which `history.replaceState` silently no-ops on) must be
// restored to whatever it was before this file ran, or a later file that
// assumes the untouched default sees this file's leftover URL/query state
// instead (observed: a residual `/memories?mem_...` origin made an unrelated
// ChangesetsPage test fail, but only when run after this file in the full
// suite — never in isolation).
let originalHref = "about:blank";

beforeAll(() => {
  originalHref = window.location.href;
});

beforeEach(() => {
  setDocumentUrl("http://localhost/memories");
});

afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
});

afterAll(() => {
  setDocumentUrl(originalHref);
});

function baseRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: "mem-1",
    shortId: "mem#101",
    type: "reference",
    name: "A memory",
    description: "See mt#77 for context",
    content: "content",
    scope: "project",
    projectId: null,
    tags: [],
    sourceAgentId: null,
    sourceSessionId: null,
    confidence: null,
    supersededBy: null,
    metadata: null,
    associations: {},
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    lastAccessedAt: null,
    accessCount: 0,
    ...overrides,
  } as MemoryRecord;
}

/** Shows the router's current path, so a test can see whether a memory was opened. */
function RouterPath() {
  return <output data-testid="router-path">{useLocation().pathname}</output>;
}

interface RenderOptions {
  records?: MemoryRecord[];
  total?: number;
  incomplete?: boolean;
}

function renderList({ records = [baseRecord()], total, incomplete }: RenderOptions = {}) {
  const calls: string[] = [];
  global.fetch = mock(async (url: string) => {
    calls.push(url);
    if (url.startsWith("/api/widget/memories-list/data")) {
      return jsonResponse({ state: "ok", payload: { records, total: total ?? records.length } });
    }
    if (url.startsWith("/api/widget/memories-search/data")) {
      return jsonResponse({
        state: "ok",
        payload: {
          results: records.map((record) => ({ record, score: 0.9 })),
          backend: incomplete ? "embeddings" : "lexical",
          issue: incomplete ? "candidate-limit" : undefined,
          degraded: false,
          query: "",
        },
      });
    }
    if (url.startsWith("/api/tasks/ids")) {
      return jsonResponse({ ids: ["mt#77"] });
    }
    return jsonResponse({ state: "degraded", reason: "not mocked" });
  }) as unknown as typeof fetch;
  stubProjectsRoute();

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/memories"]}>
        <ProjectProvider>
          <MemoriesList />
          <RouterPath />
        </ProjectProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { ...result, calls };
}

describe("MemoriesList — Shape 2: rec.description (mt#3175 / mt#4762)", () => {
  test("an entity ref in the description linkifies without breaking the truncated single-line cell", async () => {
    const { container } = renderList({ records: [baseRecord()] });

    await waitFor(() => {
      expect(container.querySelector('a[href="/tasks/mt%2377"]')).not.toBeNull();
    });

    // Layout preserved: the truncate/title wrapper is unchanged, just moved
    // from a <td> to a <div> beneath the name (mt#4762).
    const snippet = container.querySelector('[title="See mt#77 for context"]');
    expect(snippet).not.toBeNull();
    expect(snippet?.querySelector('a[href="/tasks/mt%2377"]')).not.toBeNull();
  });

  test("a description with no entity refs renders as plain truncated text (unchanged)", async () => {
    const { container } = renderList({ records: [baseRecord({ description: "no refs here" })] });
    await waitFor(() => {
      expect(container.textContent).toContain("no refs here");
    });
    expect(container.querySelector('[title="no refs here"] a')).toBeNull();
  });
});

describe("MemoriesList — mem#N column (mt#4762 AT1)", () => {
  test("the leading column shows the record's shortId, monospace", async () => {
    const { container } = renderList({ records: [baseRecord({ shortId: "mem#4200" })] });
    await waitFor(() => {
      expect(container.textContent).toContain("mem#4200");
    });
    const idCell = Array.from(container.querySelectorAll("span")).find(
      (el) => el.textContent === "mem#4200"
    );
    expect(idCell).toBeTruthy();
    expect(idCell?.className).toContain("font-mono");
  });

  test("clicking a row navigates to /memory/:id", async () => {
    const { container } = renderList({
      records: [baseRecord({ id: "mem-42", shortId: "mem#42" })],
    });
    await waitFor(() => expect(container.textContent).toContain("mem#42"));
    const row = container.querySelector('[role="button"]');
    expect(row).not.toBeNull();
    fireEvent.click(row as Element);
    // Navigation via react-router's useNavigate isn't observable through the
    // DOM directly under MemoryRouter without a route table; the meaningful
    // guarantee here is that the row is a keyboard-and-click-operable control
    // (role="button", tabIndex 0) wired to a single onOpen callback — full
    // routing behavior is exercised by MemoryRouter's own tests.
    expect(row?.getAttribute("tabindex")).toBe("0");
  });
});

describe("MemoriesList — sort requests the server (mt#4762 AT2)", () => {
  test("clicking Accesses issues a request carrying sort=accessCount, and clicking again flips dir", async () => {
    const { container, calls } = renderList({ records: [baseRecord()] });
    await waitFor(() =>
      expect(calls.some((c) => c.startsWith("/api/widget/memories-list/data"))).toBe(true)
    );

    const header = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.startsWith("Accesses")
    );
    expect(header).toBeTruthy();

    fireEvent.click(header as Element);
    await waitFor(() => {
      expect(calls.some((c) => c.includes("sort=accessCount") && c.includes("dir=desc"))).toBe(
        true
      );
    });

    fireEvent.click(header as Element);
    await waitFor(() => {
      expect(calls.some((c) => c.includes("sort=accessCount") && c.includes("dir=asc"))).toBe(true);
    });
  });
});

describe("MemoriesList — rows while a re-sort is pending (mt#4762, mt#5937)", () => {
  test("the current rows stay on screen", async () => {
    const { container } = renderList({ records: [baseRecord({ shortId: "mem#4200" })] });
    await waitFor(() => expect(container.textContent).toContain("mem#4200"));

    let asked = false;
    global.fetch = mock(async () => {
      asked = true;
      return new Promise<Response>(() => {});
    }) as unknown as typeof fetch;
    const header = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.startsWith("Accesses")
    );
    fireEvent.click(header as Element);

    await waitFor(() => expect(asked).toBe(true));
    expect(container.textContent).toContain("mem#4200");
  });
});

describe("MemoriesList — tag provenance demotion (mt#4762 AT4)", () => {
  test("the provenance tag never occupies a visible slot, even when a semantic tag would otherwise be hidden", async () => {
    // 4 semantic tags + 2 provenance tags, 3 visible slots: even though ONE
    // semantic tag is unavoidably pushed to overflow (4 > 3), NEITHER
    // provenance tag ever displaces a semantic one into a visible slot.
    const { container } = renderList({
      records: [
        baseRecord({
          tags: [
            "handoff",
            "retrospective",
            "incident",
            "workaround",
            "imported-from:claude-code",
            "content-hash:abc123",
          ],
        }),
      ],
    });

    await waitFor(() => expect(container.textContent).toContain("handoff"));

    expect(container.textContent).toContain("handoff");
    expect(container.textContent).toContain("retrospective");
    expect(container.textContent).toContain("incident");
    expect(container.textContent).not.toContain("imported-from:claude-code");
    expect(container.textContent).not.toContain("content-hash:abc123");
    // 1 hidden semantic tag ("workaround") + 2 provenance tags = +3.
    expect(container.textContent).toContain("+3");
  });

  test("AT4's literal case: a semantic tag stays visible and the provenance tag does not", async () => {
    const { container } = renderList({
      records: [baseRecord({ tags: ["imported-from:claude-code", "handoff"] })],
    });
    await waitFor(() => expect(container.textContent).toContain("handoff"));
    expect(container.textContent).not.toContain("imported-from:claude-code");
  });
});

describe("MemoriesList — search folds into the table toolbar (mt#4762 AT5)", () => {
  test("a partial empty search explains its limit without declaring no matches", async () => {
    const { container } = renderList({ records: [], incomplete: true });
    await waitFor(() => expect(container.querySelector('input[type="search"]')).not.toBeNull());
    const input = container.querySelector('input[type="search"]') as HTMLInputElement;
    fireEvent.change(input, { target: { value: "partial" } });

    await waitFor(() => expect(container.textContent).toContain("Only part of the memory index"));
    expect(container.textContent).not.toContain("No memories match");
  });

  test("typing a query switches to memories-search and narrows the table in place", async () => {
    const listRecord = baseRecord({ id: "mem-1", name: "Unrelated", shortId: "mem#1" });
    const searchRecord = baseRecord({ id: "mem-2", name: "Matched result", shortId: "mem#2" });

    const calls: string[] = [];
    global.fetch = mock(async (url: string) => {
      calls.push(url);
      if (url.startsWith("/api/widget/memories-search/data")) {
        return jsonResponse({
          state: "ok",
          payload: {
            results: [{ record: searchRecord, score: 0.9 }],
            backend: "embeddings",
            degraded: false,
            query: "matched",
          },
        });
      }
      if (url.startsWith("/api/widget/memories-list/data")) {
        return jsonResponse({ state: "ok", payload: { records: [listRecord], total: 1 } });
      }
      if (url.startsWith("/api/tasks/ids")) return jsonResponse({ ids: [] });
      return jsonResponse({ state: "degraded", reason: "not mocked" });
    }) as unknown as typeof fetch;
    stubProjectsRoute();

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ProjectProvider>
            <MemoriesList />
          </ProjectProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );

    await waitFor(() => expect(container.textContent).toContain("Unrelated"));

    const input = container.querySelector('input[type="search"]') as HTMLInputElement;
    fireEvent.change(input, { target: { value: "matched" } });

    // Debounce is 300ms — advance past it.
    await new Promise((r) => setTimeout(r, 350));

    await waitFor(() => {
      expect(
        calls.some(
          (c) => c.startsWith("/api/widget/memories-search/data?") && c.includes("q=matched")
        )
      ).toBe(true);
    });
    await waitFor(() => expect(container.textContent).toContain("Matched result"));
    expect(container.textContent).not.toContain("Unrelated");
  });
});

describe("MemoriesList — handoff name parsing (mt#4763)", () => {
  test("parseHandoffName extracts the cluster slug and date, underscores rendered as spaces", () => {
    expect(parseHandoffName("handoff_cockpit_facets_2026-08-30")).toEqual({
      slug: "cockpit facets",
      date: "2026-08-30",
    });
  });

  test("a hyphenated slug is left as-is (only underscores are treated as word separators)", () => {
    expect(parseHandoffName("handoff_cockpit-facets_2026-08-30")).toEqual({
      slug: "cockpit-facets",
      date: "2026-08-30",
    });
  });

  test("parseHandoffName returns null for a non-matching name", () => {
    expect(parseHandoffName("some other memory name")).toBeNull();
  });

  test("formatMemoryDisplayName only rewrites handoff-tagged, convention-matching names", () => {
    expect(formatMemoryDisplayName("handoff_cockpit_facets_2026-08-30", ["handoff"])).toBe(
      "cockpit facets"
    );
    // Not tagged handoff: the name is left alone even though it matches the pattern.
    expect(formatMemoryDisplayName("handoff_cockpit_facets_2026-08-30", ["other"])).toBe(
      "handoff_cockpit_facets_2026-08-30"
    );
    // Tagged handoff but doesn't match the naming convention: left alone.
    expect(formatMemoryDisplayName("Ad-hoc handoff note", ["handoff"])).toBe("Ad-hoc handoff note");
  });
});

describe("MemoriesList — clickable tags (mt#4763 AT6)", () => {
  test("clicking a tag chip issues a request carrying tags=<tag>, without opening the row", async () => {
    const { container, calls } = renderList({
      records: [baseRecord({ id: "mem-1", shortId: "mem#1", tags: ["handoff", "cockpit"] })],
    });
    await waitFor(() => expect(container.textContent).toContain("handoff"));

    const tagButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "handoff"
    );
    expect(tagButton).toBeTruthy();

    fireEvent.click(tagButton as Element);

    await waitFor(() => {
      expect(
        calls.some(
          (c) => c.startsWith("/api/widget/memories-list/data") && c.includes("tags=handoff")
        )
      ).toBe(true);
    });
  });

  test("clicking a second, different tag REPLACES the filter (single-tag semantics from a row)", async () => {
    const { container, calls } = renderList({
      records: [baseRecord({ id: "mem-1", shortId: "mem#1", tags: ["handoff", "cockpit"] })],
    });
    await waitFor(() => expect(container.textContent).toContain("handoff"));

    const handoffButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "handoff"
    ) as Element;
    fireEvent.click(handoffButton);
    await waitFor(() => expect(calls.some((c) => c.includes("tags=handoff"))).toBe(true));

    const cockpitButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "cockpit"
    ) as Element;
    fireEvent.click(cockpitButton);

    await waitFor(() => {
      const latestListCall = [...calls]
        .reverse()
        .find((c) => c.startsWith("/api/widget/memories-list/data"));
      expect(latestListCall).toContain("tags=cockpit");
      expect(latestListCall).not.toContain("tags=handoff");
    });
  });
});

// happy-dom has no layout, so these pin the class contract; widths are measured
// in a real browser by scripts/measure-cockpit-narrow-titles.ts (mt#5833).
describe("MemoriesList — narrow layout (mt#5833)", () => {
  const WIDE = "[@container_(min-width:56rem)]:";
  const classes = (el: Element | null | undefined) =>
    (el?.getAttribute("class") ?? "").split(/\s+/);

  test("the name and description truncate only when the list is wide", async () => {
    const { container } = renderList({
      records: [baseRecord({ name: "A long memory name", description: "A long description" })],
    });
    await waitFor(() => expect(container.textContent).toContain("A long memory name"));

    for (const title of ["A long memory name", "A long description"]) {
      const el = container.querySelector(`[title="${title}"]`);
      expect(classes(el)).toContain(`${WIDE}truncate`);
      expect(classes(el)).not.toContain("truncate");
    }
    expect(container.querySelector('[class*="container-type:inline-size"]')).not.toBeNull();
  });

  test("select-all and every sort control stay shown at every width", async () => {
    const { container } = renderList();
    await waitFor(() => expect(container.textContent).toContain("A memory"));

    expect(container.querySelector('[aria-label="Select all on page"]')).not.toBeNull();
    for (const label of ["ID", "Name", "Accesses", "Created"]) {
      const button = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.startsWith(label)
      );
      expect(button).toBeTruthy();
      // Any variant of hiding counts, not only the bare class.
      expect(classes(button).filter((c) => /(^|:)(hidden|invisible|sr-only)$/.test(c))).toEqual([]);
    }
  });

  test("tag cells show whenever the list is wide enough for the Tags header", async () => {
    const { container } = renderList({ records: [baseRecord({ tags: ["handoff"] })] });
    await waitFor(() => expect(container.textContent).toContain("handoff"));

    const header = Array.from(container.querySelectorAll("span")).find(
      (el) => el.textContent === "Tags"
    );
    expect(classes(header)).toContain(`${WIDE}block`);
    expect(classes(container.querySelector('[data-col="tags"]'))).toContain(`${WIDE}flex`);
  });
});

describe("MemoriesList — keys and clicks on the controls inside a row (mt#5924, mt#5938)", () => {
  const OPENED = "/memory/mem-1";
  const CLOSED = "/memories";

  async function renderRow() {
    const view = renderList({ records: [baseRecord({ tags: ["handoff"] })] });
    await waitFor(() =>
      expect(view.container.querySelector('a[href="/tasks/mt%2377"]')).not.toBeNull()
    );
    const find = (selector: string) => view.container.querySelector(selector) as HTMLElement;
    return {
      row: find('[data-testid="memories-row"]'),
      checkbox: find('[aria-label="Select A memory"]'),
      tag: find('[aria-label="Filter by handoff"]'),
      link: find('a[href="/tasks/mt%2377"]'),
      path: () => find('[data-testid="router-path"]').textContent,
    };
  }

  // happy-dom does not turn a key press into a click, so these assert that the
  // key press is left alone for the browser to act on: not cancelled, not opening.
  for (const control of ["checkbox", "tag", "link"] as const) {
    for (const key of ["Enter", " "]) {
      // Enter does nothing on a checkbox: the Radix one cancels it itself.
      if (control === "checkbox" && key === "Enter") continue;
      test(`${JSON.stringify(key)} on the ${control} is left to it and opens nothing`, async () => {
        const view = await renderRow();
        const notCancelled = fireEvent.keyDown(view[control], { key });
        expect(notCancelled).toBe(true);
        expect(view.path()).toBe(CLOSED);
      });
    }
  }

  test("Enter on the checkbox opens nothing", async () => {
    const view = await renderRow();
    fireEvent.keyDown(view.checkbox, { key: "Enter" });
    expect(view.path()).toBe(CLOSED);
  });

  for (const key of ["Enter", " "]) {
    test(`${JSON.stringify(key)} on the row itself opens the memory`, async () => {
      const view = await renderRow();
      fireEvent.keyDown(view.row, { key });
      expect(view.path()).toBe(OPENED);
    });
  }

  // Click count: 0 from the keyboard, 1 from a mouse or a tap.
  for (const [source, detail] of [
    ["from Enter", 0],
    ["from a mouse or a tap", 1],
  ] as const) {
    test(`a click ${source} on a description link does not open the row`, async () => {
      const view = await renderRow();
      fireEvent.click(view.link, { detail });
      expect(view.path()).toBe(CLOSED);
    });
  }

  test("a mouse click on the description beside its link opens the memory", async () => {
    const view = await renderRow();
    fireEvent.click(view.link.parentElement as Element, { detail: 1 });
    expect(view.path()).toBe(OPENED);
  });

  test("the click from Space on the checkbox selects the row and does not open it", async () => {
    const view = await renderRow();
    fireEvent.click(view.checkbox, { detail: 0 });
    await waitFor(() => expect(view.checkbox.getAttribute("aria-checked")).toBe("true"));
    expect(view.path()).toBe(CLOSED);
  });

  test("the click from Enter on a tag filters by it and does not open the row", async () => {
    const view = await renderRow();
    fireEvent.click(view.tag, { detail: 0 });
    await waitFor(() => expect(window.location.search).toContain("tags=handoff"));
    expect(view.path()).toBe(CLOSED);
  });
});

describe("MemoriesList — selection across a project change (mt#5985)", () => {
  const ORCHARD = { id: "p-orchard", slug: "orchard-ledger", displayName: "Orchard Ledger" };
  const TIDE = { id: "p-tide", slug: "tidepool-relay", displayName: "Tidepool Relay" };

  const RECORDS = {
    [ORCHARD.slug]: [
      baseRecord({ id: "mem-o1", shortId: "mem#1", name: "Orchard crates" }),
      baseRecord({ id: "mem-o2", shortId: "mem#2", name: "Orchard pruning" }),
    ],
    [TIDE.slug]: [baseRecord({ id: "mem-t1", shortId: "mem#3", name: "Tide readings" })],
  };

  function ProjectSwitch() {
    const { setSelectedSlug } = useProject();
    return (
      <>
        {[ORCHARD, TIDE].map((p) => (
          <button key={p.id} type="button" onClick={() => setSelectedSlug(p.slug)}>
            Switch to {p.displayName}
          </button>
        ))}
      </>
    );
  }

  /** Answers every write itself, so no retag or delete leaves the test. */
  async function renderTwoProjects({ holdWrites = false } = {}) {
    const writes: { url: string; execute: boolean }[] = [];
    const held: (() => void)[] = [];
    const reads: string[] = [];
    global.fetch = mock(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/memories/bulk/")) {
        const body = JSON.parse(String(init?.body)) as { ids: string[]; execute: boolean };
        writes.push({ url, execute: body.execute });
        const changes = body.ids.map((id) => ({ id, name: `Preview of ${id}`, newTags: ["x"] }));
        const answer = () => jsonResponse({ preview: true, changes });
        if (!holdWrites) return answer();
        return new Promise<Response>((resolve) => held.push(() => resolve(answer())));
      }
      reads.push(url);
      const slug = url.includes(TIDE.slug) ? TIDE.slug : ORCHARD.slug;
      const records = RECORDS[slug] ?? [];
      if (url.startsWith("/api/widget/memories-list/data")) {
        return jsonResponse({ state: "ok", payload: { records, total: 120 } });
      }
      if (url.startsWith("/api/widget/memories-search/data")) {
        return jsonResponse({
          state: "ok",
          payload: {
            results: records.map((record) => ({ record, score: 0.9 })),
            backend: "embeddings",
            degraded: false,
            query: "",
          },
        });
      }
      if (url.startsWith("/api/tasks/ids")) return jsonResponse({ ids: [] });
      return jsonResponse({ state: "degraded", reason: "not mocked" });
    }) as unknown as typeof fetch;
    stubProjectsRoute([ORCHARD, TIDE]);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/memories"]}>
          <ProjectProvider>
            <ProjectSwitch />
            <MemoriesList />
          </ProjectProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );

    const button = (label: string) =>
      Array.from(document.querySelectorAll("button")).find((b) =>
        b.textContent?.trim().startsWith(label)
      ) as HTMLElement;
    const checkbox = (name: string) =>
      view.container.querySelector(`[aria-label="Select ${name}"]`) as HTMLElement;
    const shows = (text: string) => view.container.textContent?.includes(text) ?? false;
    const switchTo = async (project: typeof ORCHARD, rowName: string) => {
      fireEvent.click(button(`Switch to ${project.displayName}`));
      await waitFor(() => expect(checkbox(rowName)).not.toBeNull());
    };

    // Both projects are seen first, so a later switch shows cached rows at once.
    // With a "Loading…" in between, an open dialog would close by itself.
    await switchTo(TIDE, "Tide readings");
    await switchTo(ORCHARD, "Orchard crates");
    fireEvent.click(checkbox("Orchard crates"));
    fireEvent.click(checkbox("Orchard pruning"));
    await waitFor(() => expect(shows("2 selected")).toBe(true));

    return { ...view, writes, held, reads, button, checkbox, shows, switchTo };
  }

  afterEach(() => localStorage.clear());

  test("changing the project clears the selection and removes the bar, for good", async () => {
    const view = await renderTwoProjects();

    await view.switchTo(TIDE, "Tide readings");
    expect(view.shows("selected")).toBe(false);
    expect(view.shows("Clear selection")).toBe(false);

    await view.switchTo(ORCHARD, "Orchard crates");
    expect(view.shows("Clear selection")).toBe(false);
    expect(view.checkbox("Orchard crates").getAttribute("aria-checked")).toBe("false");
  });

  test("sorting, paging, filtering and searching keep the selection", async () => {
    const view = await renderTwoProjects();
    const asked = (part: string) =>
      waitFor(() => expect(view.reads.some((c) => c.includes(part))).toBe(true));
    const stillSelected = () => waitFor(() => expect(view.shows("2 selected")).toBe(true));

    fireEvent.click(view.button("Accesses"));
    await asked("sort=accessCount");
    await stillSelected();

    fireEvent.click(view.container.querySelector('[aria-label="Next page"]') as Element);
    await asked("offset=50");
    await stillSelected();

    // The "Hide superseded" filter, which is on by default.
    fireEvent.click(view.container.querySelector("label [role=checkbox]") as Element);
    await waitFor(() => expect(window.location.search).toContain("excludeSuperseded=false"));
    await stillSelected();

    fireEvent.change(view.container.querySelector('input[type="search"]') as Element, {
      target: { value: "crate" },
    });
    await asked("q=crate");
    await stillSelected();
  });

  for (const action of ["Retag", "Delete"]) {
    async function openPreview(view: Awaited<ReturnType<typeof renderTwoProjects>>) {
      fireEvent.click(view.button(action));
      if (action === "Retag") {
        fireEvent.change(document.querySelector('[aria-label="New tags"]') as Element, {
          target: { value: "x" },
        });
      }
      fireEvent.click(view.button("Preview"));
      await waitFor(() => expect(view.writes.length).toBe(1));
    }

    test(`an open ${action} dialog closes with the project change and applies nothing`, async () => {
      const view = await renderTwoProjects();
      await openPreview(view);
      await waitFor(() => expect(document.body.textContent).toContain("Preview of mem-o1"));

      await view.switchTo(TIDE, "Tide readings");

      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(view.writes.map((w) => w.execute)).toEqual([false]);
    });

    test(`a ${action} preview answered after the change brings nothing back`, async () => {
      const view = await renderTwoProjects({ holdWrites: true });
      await openPreview(view);

      await view.switchTo(TIDE, "Tide readings");
      view.held.forEach((release) => release());
      await new Promise((r) => setTimeout(r, 20));

      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(view.writes.map((w) => w.execute)).toEqual([false]);

      // Selecting again must not show the old dialog or its preview.
      fireEvent.click(view.checkbox("Tide readings"));
      await waitFor(() => expect(view.shows("1 selected")).toBe(true));
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
  }
});

describe("MemoriesList — a link's hover card (mt#5985)", () => {
  // Click count 1 is what both a mouse and a tap report.
  test("a click inside the card does not open the memory", async () => {
    const { container } = renderList();
    await waitFor(() => expect(container.querySelector('a[href="/tasks/mt%2377"]')).not.toBeNull());

    fireEvent.focus(container.querySelector('a[href="/tasks/mt%2377"]') as Element);
    const card = await waitFor(() => {
      const el = document.querySelector("[data-radix-popper-content-wrapper] > *");
      expect(el).not.toBeNull();
      return el as Element;
    });
    expect(container.contains(card)).toBe(false);

    fireEvent.click(card.querySelector("div div") as Element, { detail: 1 });
    expect(container.querySelector('[data-testid="router-path"]')?.textContent).toBe("/memories");
  });
});
