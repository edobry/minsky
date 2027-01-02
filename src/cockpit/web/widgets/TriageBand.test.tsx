/**
 * Tests for the home page's needs-me band (mt#2881).
 *
 * Pure coverage: tier banding, ranking (tier then oldest-first), flood
 * grouping. Component coverage: ranked rendering, honest empty state, flood
 * collapse, tier-distribution health chip.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { render, screen, cleanup, waitFor, fireEvent, act } from "@testing-library/react";
import { BrowserRouter, MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  ASK_HOME_RESOLUTION_PATH_KEY,
  readAskHomeResolutionPath,
} from "@minsky/shared/ask-home-resolution";
import {
  TriageBand,
  displayTier,
  rankAsks,
  groupByKind,
  FLOOD_THRESHOLD,
  MIN_N_FOR_DISTRIBUTION,
} from "./TriageBand";
import { AsksPage } from "../pages/AsksPage";
import type { AskItem } from "./AskDetail";
import { ProjectProvider } from "../lib/project-context";
import { MINSKY_PROJECT, requestUrl, stubProjectsRoute } from "../lib/test-support/projects";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function ask(overrides: Partial<AskItem> & Pick<AskItem, "id" | "kind" | "createdAt">): AskItem {
  return {
    state: "routed",
    title: `Ask ${overrides.id}`,
    question: "q",
    requestor: "fixture-agent",
    windowMissedCount: 0,
    metadata: {},
    ...overrides,
  } as AskItem;
}

const HIGH_OLD = ask({
  id: "high-old",
  kind: "authorization.approve",
  createdAt: "2026-07-01T00:00:00Z",
});
const MEDIUM = ask({ id: "medium", kind: "direction.decide", createdAt: "2026-07-10T00:00:00Z" });
const LOW_NEW = ask({
  id: "low-new",
  kind: "information.retrieve",
  createdAt: "2026-07-16T00:00:00Z",
});
const HIGH_NEW = ask({
  id: "high-new",
  kind: "stuck.unblock",
  createdAt: "2026-07-15T00:00:00Z",
});

// ---------------------------------------------------------------------------
// Pure functions
// ---------------------------------------------------------------------------

describe("readAskHomeResolutionPath", () => {
  test("reads inline versus workspace disposition from ask metadata only", () => {
    expect(readAskHomeResolutionPath({ [ASK_HOME_RESOLUTION_PATH_KEY]: "inline" })).toBe("inline");
    expect(readAskHomeResolutionPath({ [ASK_HOME_RESOLUTION_PATH_KEY]: "workspace" })).toBe(
      "workspace"
    );
    expect(readAskHomeResolutionPath({})).toBe("unknown");
  });
});

describe("displayTier", () => {
  test("collapses the 7-band kind priority into 3 display tiers", () => {
    expect(displayTier({ kind: "stuck.unblock" })).toBe("high");
    expect(displayTier({ kind: "authorization.approve" })).toBe("high");
    expect(displayTier({ kind: "direction.decide" })).toBe("medium");
    expect(displayTier({ kind: "quality.review" })).toBe("medium");
    expect(displayTier({ kind: "coordination.notify" })).toBe("low");
    expect(displayTier({ kind: "information.retrieve" })).toBe("low");
  });
});

describe("rankAsks", () => {
  test("orders by tier first, then OLDEST first within a tier", () => {
    const ranked = rankAsks([LOW_NEW, MEDIUM, HIGH_NEW, HIGH_OLD]);
    expect(ranked.map((a) => a.id)).toEqual(["high-old", "high-new", "medium", "low-new"]);
  });
});

describe("groupByKind", () => {
  test("one group per kind with count and oldest timestamp, tier-ranked", () => {
    const groups = groupByKind([
      LOW_NEW,
      ask({ id: "a1", kind: "authorization.approve", createdAt: "2026-07-05T00:00:00Z" }),
      HIGH_OLD,
    ]);
    expect(groups[0]?.kind).toBe("authorization.approve");
    expect(groups[0]?.count).toBe(2);
    expect(groups[0]?.oldestCreatedAt).toBe("2026-07-01T00:00:00Z");
    expect(groups[1]?.kind).toBe("information.retrieve");
  });
});

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

const originalFetch = globalThis.fetch;

function stubAsks(asks: AskItem[]) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/asks")) {
      return new Response(JSON.stringify({ asks }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as unknown as typeof fetch;
  stubProjectsRoute();
}

function renderBand() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ProjectProvider>
          <TriageBand />
        </ProjectProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("TriageBand component", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    cleanup();
  });

  test("renders ranked rows linking to each ask's detail", async () => {
    stubAsks([LOW_NEW, HIGH_OLD]);
    renderBand();
    await waitFor(() => expect(screen.getByText("2 pending →")).toBeDefined());
    const links = screen
      .getAllByRole("link")
      .map((a) => a.getAttribute("href"))
      .filter((h) => h?.startsWith("/ask/"));
    expect(links[0]).toBe("/ask/high-old");
    expect(links[1]).toBe("/ask/low-new");
  });

  test("keeps distinct decisions for one task and identifies the action for each", async () => {
    stubAsks([
      { ...HIGH_OLD, parentTaskId: "mt#42", shortId: "ask#1" },
      {
        ...MEDIUM,
        parentTaskId: "mt#42",
        shortId: "ask#2",
        options: [
          { label: "Blue", value: "blue" },
          { label: "Green", value: "green" },
        ],
      },
      { ...LOW_NEW, shortId: "ask#3" },
    ]);
    renderBand();
    const first = await screen.findByText("Ask high-old");
    expect(first.closest("a")?.textContent).toContain("Approve or deny");
    const next = screen.getByText("Ask medium").closest("a");
    expect(next?.getAttribute("href")).toBe("/ask/medium");
    expect(next?.textContent).toContain("Choose an option");
    expect(next?.textContent).toContain("ask#2");
    expect(screen.getByText("Ask low-new").closest("a")?.textContent).toContain("Write a reply");
    expect(screen.getAllByText("mt#42")).toHaveLength(2);
  });

  test("renders an Ask question as Markdown instead of literal syntax", async () => {
    stubAsks([
      ask({
        id: "md",
        kind: "direction.decide",
        createdAt: "2026-07-01T00:00:00Z",
        title: "Pick a label order",
        question: "Use **season** order, not `size`.",
      }),
    ]);
    renderBand();
    const strong = await screen.findByText("season");
    expect(strong.tagName).toBe("STRONG");
    expect(screen.queryByText("Use **season** order, not `size`.")).toBeNull();
    expect(screen.getByText("size").tagName).toBe("CODE");
  });

  test("shows the actual workspace instructions separately from the response control and evidence", async () => {
    const common = {
      kind: "direction.decide" as const,
      createdAt: "2026-07-01T00:00:00Z",
      parentSessionId: "labels",
      contextRefs: [{ kind: "session" as const, ref: "labels", description: "Label run" }],
    };
    const required = "Compare the labels in this workspace before replying.";
    const inline = "Reply here with your choice. No workspace visit is needed.";
    stubAsks([
      ask({
        ...common,
        id: "compare",
        question: required,
        metadata: { [ASK_HOME_RESOLUTION_PATH_KEY]: "workspace" },
      }),
      ask({
        ...common,
        id: "choose",
        question: inline,
        metadata: { [ASK_HOME_RESOLUTION_PATH_KEY]: "inline" },
      }),
      ask({ ...common, id: "unspecified", question: "" }),
    ]);
    renderBand();
    await screen.findByText(required);
    expect(screen.getByText(inline)).toBeDefined();
    expect(screen.getByText("Workspace requirement unknown")).toBeDefined();
    const compare = document.querySelector('a[href="/ask/compare"]');
    const choose = document.querySelector('a[href="/ask/choose"]');
    expect(compare?.getAttribute("href")).toBe("/ask/compare");
    expect(choose?.getAttribute("href")).toBe("/ask/choose");
    expect(document.querySelector('a[href="/ask/unspecified"]')).not.toBeNull();
    expect(compare?.textContent).toContain("Check workspace first");
    expect(compare?.textContent).not.toContain("Write a reply");
    expect(choose?.textContent).toContain("Write a reply");
    expect(choose?.textContent).not.toContain("Check workspace first");
    expect(screen.getAllByRole("link", { name: /Inspect workspace/ })).toHaveLength(2);
  });

  test("shows instructions even without a parent workspace or evidence link", async () => {
    const common = {
      kind: "direction.decide" as const,
      createdAt: "2026-07-01T00:00:00Z",
    };
    const required = "Open the workspace and inspect the logs before replying.";
    const inline = "Reply here to choose a color.";
    stubAsks([
      ask({
        ...common,
        id: "logs",
        question: required,
        metadata: { [ASK_HOME_RESOLUTION_PATH_KEY]: "workspace" },
      }),
      ask({
        ...common,
        id: "color",
        question: inline,
        metadata: { [ASK_HOME_RESOLUTION_PATH_KEY]: "inline" },
      }),
      ask({ ...common, id: "long", question: "A long conditional request. ".repeat(10) }),
    ]);
    renderBand();
    await screen.findByText(required);
    const logs = document.querySelector('a[href="/ask/logs"]');
    expect(logs?.getAttribute("href")).toBe("/ask/logs");
    expect(logs?.textContent).toContain("Workspace visit required");
    expect(logs?.textContent).not.toContain("Write a reply");
    expect(logs?.textContent).not.toContain("Check workspace first");
    expect(document.querySelector('a[href="/ask/color"]')?.getAttribute("href")).toBe("/ask/color");
    // Long instructions remain readable without leaving Home, even without a workspace ID.
    const long = screen.getByText("A long conditional request. ".repeat(10).trim());
    expect(
      long.closest("details")?.parentElement?.querySelector('a[href="/ask/long"]')
    ).not.toBeNull();
    expect(screen.queryByRole("link", { name: /Inspect workspace/ })).toBeNull();
  });

  test("keeps the full condition on Home and opens a parent without calling it required", async () => {
    const common = { kind: "direction.decide" as const, createdAt: "2026-07-01T00:00:00Z" };
    const required =
      "Use the current packing list. ".repeat(8) + "Inspect the workspace before replying.";
    const inline = "Answer here without opening anything else.";
    stubAsks([
      ask({
        ...common,
        id: "packing",
        question: required,
        parentSessionId: "packing-12",
        metadata: { [ASK_HOME_RESOLUTION_PATH_KEY]: "workspace" },
      }),
      ask({
        ...common,
        id: "inline",
        question: inline,
        title: inline,
        metadata: { [ASK_HOME_RESOLUTION_PATH_KEY]: "inline" },
      }),
    ]);
    renderBand();
    const target = await screen.findByRole("link", { name: "Open parent workspace" });
    expect(target.getAttribute("href")).toBe("/agents/packing-12");
    expect(target.parentElement?.querySelector('a[href="/ask/packing"]')).not.toBeNull();
    const details = screen.getByText(required).closest("details");
    expect(details?.closest("a")).toBeNull();
    expect(details?.querySelector("summary")?.textContent).toBe("Read full instructions");
    expect(document.querySelector('a[href="/ask/inline"]')?.getAttribute("href")).toBe(
      "/ask/inline"
    );
    expect(screen.queryByText("Workspace requirement unknown")).toBeNull();
    expect(document.querySelector('a[href="/ask/inline"]')?.textContent).toContain("Write a reply");
    expect(
      screen.getByText("Ask packing", { selector: "a *" }).closest("a")?.textContent
    ).toContain("Check workspace first");
  });

  test("offers workspace inspection only when the record calls for it", async () => {
    const base = {
      kind: "direction.decide" as const,
      createdAt: "2026-07-01T00:00:00Z",
      parentSessionId: "parent-only",
    };
    stubAsks([
      ask({
        ...base,
        id: "here",
        question: "Reply here with your choice. No workspace visit is needed.",
        metadata: { [ASK_HOME_RESOLUTION_PATH_KEY]: "inline" },
      }),
      ask({
        ...base,
        id: "inspect",
        question: "Compare the labels in this workspace before replying.",
        metadata: { [ASK_HOME_RESOLUTION_PATH_KEY]: "workspace" },
        contextRefs: [
          { kind: "session", ref: "check-12", description: "Compare the two logs" },
          { kind: "session", ref: "check-12" },
        ],
      }),
    ]);
    renderBand();
    const target = await screen.findByRole("link", { name: /Inspect workspace/ });
    expect(target.getAttribute("href")).toBe("/agents/check-12");
    expect(target.parentElement?.querySelector('a[href="/ask/inspect"]')).not.toBeNull();
    expect(target.parentElement?.querySelector('a[href="/ask/here"]')).toBeNull();
    expect(screen.getByText(/Reply here with your choice/)).toBeDefined();
    expect(document.querySelector('a[href="/ask/here"]')?.textContent).toContain("Write a reply");
    expect(screen.getByText(/Compare the labels/)).toBeDefined();
    expect(document.querySelector('a[href="/ask/inspect"]')?.textContent).toContain(
      "Check workspace first"
    );
    expect(screen.getAllByRole("link", { name: /Inspect workspace/ })).toHaveLength(1);
  });

  test("shows both the age and the remaining time or missed deadline", async () => {
    const time = Date.now();
    stubAsks([
      {
        ...HIGH_OLD,
        deadline: new Date(time - 60000).toISOString(),
        createdAt: new Date(time - 90 * 60000).toISOString(),
      },
      {
        ...MEDIUM,
        deadline: new Date(time + 600000).toISOString(),
        createdAt: new Date(time - 120000).toISOString(),
      },
    ]);
    renderBand();
    const past = (await screen.findByText("Ask high-old")).closest("a");
    expect(past?.textContent).toContain("overdue");
    expect(past?.textContent).toContain("1h ago");
    const next = screen.getByText("Ask medium").closest("a");
    expect(next?.textContent).toMatch(/\dm left|10m left/);
    expect(next?.textContent).toContain("2m ago");
  });

  test("a grouped queue keeps overdue decisions visible", async () => {
    const items = Array.from({ length: FLOOD_THRESHOLD + 1 }, (_, i) => ({
      ...MEDIUM,
      id: "decision-" + i,
      deadline: new Date(Date.now() + (i === 0 ? -60000 : 600000)).toISOString(),
    }));
    stubAsks(items);
    renderBand();
    const label = await screen.findByText("11 × direction.decide");
    expect(label.closest("a")?.textContent).toContain("1 overdue");
    expect(label.closest("a")?.getAttribute("href")).toContain("direction.decide");
  });

  test("renders the honest empty state when nothing is pending", async () => {
    stubAsks([]);
    renderBand();
    // The Ask queue cannot speak for fleet or service alarms elsewhere on Home.
    await screen.findByText("No pending Asks");
    expect(screen.queryByText("Nothing needs you")).toBeNull();
  });

  test("collapses to per-kind flood rows above the threshold", async () => {
    const many = Array.from({ length: FLOOD_THRESHOLD + 2 }, (_, i) =>
      ask({
        id: `flood-${i}`,
        kind: "coordination.notify",
        createdAt: `2026-07-${String(1 + i).padStart(2, "0")}T00:00:00Z`,
      })
    );
    stubAsks(many);
    renderBand();
    await waitFor(() =>
      expect(screen.getByText(`${FLOOD_THRESHOLD + 2} × coordination.notify`)).toBeDefined()
    );
    // Individual rows are not rendered in flood mode.
    expect(screen.queryByText("Ask flood-0")).toBeNull();
  });

  test("flags unhealthy tier distribution on large queues", async () => {
    // n = MIN_N_FOR_DISTRIBUTION, 2 high → 20% > 5% ceiling.
    const queue = [
      ask({ id: "h1", kind: "stuck.unblock", createdAt: "2026-07-01T00:00:00Z" }),
      ask({ id: "h2", kind: "authorization.approve", createdAt: "2026-07-02T00:00:00Z" }),
      ...Array.from({ length: MIN_N_FOR_DISTRIBUTION - 2 }, (_, i) =>
        ask({
          id: `l${i}`,
          kind: "information.retrieve",
          createdAt: `2026-07-${String(3 + i).padStart(2, "0")}T00:00:00Z`,
        })
      ),
    ];
    stubAsks(queue);
    renderBand();
    await waitFor(() => expect(screen.getByText("tiering: 20% high")).toBeDefined());
  });
});

// ---------------------------------------------------------------------------
// Grouped count -> filtered Asks list (mt#5806)
// ---------------------------------------------------------------------------

// The key `ProjectProvider` persists the selection under.
const PROJECT_STORAGE_KEY = "cockpit.project.v1"; // gitleaks:allow

const KIND_COUNTS = [
  ["authorization.approve", 2],
  ["direction.decide", 7],
  ["coordination.notify", 4],
] as const;

function askSet(prefix: string, counts: ReadonlyArray<readonly [AskItem["kind"], number]>) {
  return counts.flatMap(([kind, n]) =>
    Array.from({ length: n }, (_, i) =>
      ask({ id: `${prefix}-${kind}-${i}`, kind, createdAt: "2026-07-01T00:00:00Z" })
    )
  );
}

const ALL_PROJECTS_ASKS = askSet("all", KIND_COUNTS);
// Different counts, so a page reading the wrong scope shows the wrong number.
const ONE_PROJECT_ASKS = askSet("one", [
  ["authorization.approve", 3],
  ["direction.decide", 9],
  ["coordination.notify", 1],
]);

/** Answers `/api/asks` by the request's `project` param, as the server does. */
function stubScopedAsks() {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(requestUrl(input), "http://localhost");
    if (url.pathname !== "/api/asks") return new Response("{}", { status: 404 });
    const asks = url.searchParams.get("project") ? ONE_PROJECT_ASKS : ALL_PROJECTS_ASKS;
    return new Response(JSON.stringify({ asks, total: asks.length }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
  stubProjectsRoute();
}

type HappyDomWindow = { happyDOM: { setURL: (url: string) => void } };

// A real BrowserRouter: the Asks page reads its filter from `window.location`,
// which a MemoryRouter never writes.
function renderHomeAndAsks() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <ProjectProvider>
          <Routes>
            <Route path="/" element={<TriageBand />} />
            <Route path="/asks" element={<AsksPage />} />
          </Routes>
        </ProjectProvider>
      </BrowserRouter>
    </QueryClientProvider>
  );
}

function location(): string {
  return `${window.location.pathname}${window.location.search}`;
}

describe("TriageBand grouped counts", () => {
  let originalHref = "about:blank";

  beforeEach(() => {
    originalHref = window.location.href;
    (window as unknown as HappyDomWindow).happyDOM.setURL("http://localhost/");
    stubScopedAsks();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    localStorage.removeItem(PROJECT_STORAGE_KEY);
    (window as unknown as HappyDomWindow).happyDOM.setURL(originalHref);
  });

  const SCOPES = [
    { name: "all projects", slug: null, asks: ALL_PROJECTS_ASKS },
    { name: "one project", slug: MINSKY_PROJECT.slug, asks: ONE_PROJECT_ASKS },
  ];

  for (const scope of SCOPES) {
    const groups = groupByKind(scope.asks);

    test(`each kind links to its own filter, and the total to none (${scope.name})`, async () => {
      if (scope.slug) localStorage.setItem(PROJECT_STORAGE_KEY, scope.slug);
      renderHomeAndAsks();
      const total = await screen.findByRole("link", { name: `${scope.asks.length} pending →` });
      expect(total.getAttribute("href")).toBe("/asks");
      for (const group of groups) {
        const row = screen.getByRole("link", { name: new RegExp(`× ${group.kind}`) });
        expect(row.getAttribute("href")).toBe(`/asks?asks_f_kind=${group.kind}`);
      }
    });

    for (const group of groups) {
      test(`${group.kind}: the filtered list holds the ${group.count} counted (${scope.name})`, async () => {
        if (scope.slug) localStorage.setItem(PROJECT_STORAGE_KEY, scope.slug);
        renderHomeAndAsks();
        fireEvent.click(await screen.findByText(`${group.count} × ${group.kind}`));

        // The heading counts pending asks. A task group can hold several independent decisions.
        await screen.findByText(`${group.count} pending`);
        const filter = screen.getByRole("combobox", { name: "Filter by kind" });
        expect(filter.textContent).toContain(group.kind);
        for (const other of groups) {
          if (other.kind === group.kind) continue;
          expect(screen.queryByText(new RegExp(other.kind.replace(".", "\\.")))).toBeNull();
        }

        fireEvent.click(screen.getByRole("button", { name: "Clear" }));
        await screen.findByText(`${scope.asks.length} pending`);
        expect(location()).toBe("/asks");
      });
    }
  }

  test("Back from the filtered list returns to Home", async () => {
    renderHomeAndAsks();
    fireEvent.click(await screen.findByText("7 × direction.decide"));
    await screen.findByRole("combobox", { name: "Filter by kind" });
    expect(location()).toBe("/asks?asks_f_kind=direction.decide");

    await act(async () => {
      window.history.back();
    });

    await screen.findByText("7 × direction.decide");
    expect(location()).toBe("/");
  });
});
