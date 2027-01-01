import { afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AreaPriorities } from "@minsky/domain/capacity/area-priorities";
import { startFakeClock, stopFakeClock } from "../test-utils/fake-clock";
// These assertions exercise the original detail tools at their new URL.
import { ConductorDetails } from "./conductor-page.fixtures";
import { CLAUDE_NOW, codexSample } from "../lib/conductor-reading.fixtures";
import { ConductorPriorities } from "./ConductorPriorities";
import {
  PriorityRequestError,
  type PriorityClient,
  type PriorityRequest,
} from "../lib/conductor-priorities";

const PROJECT = "org/repo";
const CORE = "core";
const WEB = "web";
const EDIT = "Edit order";
const REVIEW = "Review changes";
const SAVE = "Save order";
const SLUG = { selectedSlug: PROJECT, projects: [], isLoading: false };
const BASE: AreaPriorities = {
  token: "private-revision",
  order: [CORE, WEB],
  areas: [
    { key: CORE, phase: "active" },
    { key: WEB, phase: "active" },
  ],
  coverage: {
    missing: 2,
    unknown: 1,
    conflicting: 3,
    byArea: [
      { key: CORE, ready: 4, inProgress: 1, blocked: 0 },
      { key: WEB, ready: 0, inProgress: 2, blocked: 1 },
    ],
  },
};

const clients: QueryClient[] = [];

// Only advance this panel’s timers. Other files can still have work in the shared window.
beforeEach(startFakeClock);

afterEach(() => {
  cleanup();
  for (const cache of clients.splice(0)) cache.clear();
  stopFakeClock();
});
function start(initial = BASE, override?: PriorityClient) {
  const writes: PriorityRequest[] = [];
  const client: PriorityClient = async (req) => {
    if (req.action === "save") writes.push(req);
    if (override) return override(req);
    return req.action === "read" ? initial : { ...initial, order: req.order, token: "next" };
  };
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { gcTime: Infinity } },
  });
  clients.push(cache);
  const renderPanel = (selectedSlug: string | null) => (
    <QueryClientProvider client={cache}>
      <ConductorPriorities
        project={{ ...SLUG, selectedSlug }}
        client={client}
        notes={[{ name: "Earlier provider plan", priority: ["research", "old area"] }]}
      />
    </QueryClientProvider>
  );
  const panel = render(renderPanel(PROJECT));
  return { writes, select: (slug: string | null) => panel.rerender(renderPanel(slug)) };
}
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const ready = async (name = EDIT) => fireEvent.click(await screen.findByRole("button", { name }));
function ranking() {
  return within(screen.getByRole("list", { name: "Ranked areas" }))
    .getAllByRole("listitem")
    .map((row) => within(row).getByRole("code").textContent);
}

test("old plan notes never populate the empty list and new ranks require a review", async () => {
  const { writes } = start({ ...BASE, order: [] });
  expect(await screen.findByText("No areas ranked")).toBeDefined();
  expect(screen.getByText("research → old area")).toBeDefined();
  click("Set order");
  click("Add web");
  click("Add core");
  expect(ranking()).toEqual([WEB, CORE]);
  expect(screen.queryByRole("button", { name: SAVE })).toBeNull();
  click(REVIEW);
  expect(writes).toEqual([]);
  expect(screen.getByText(/web gets the first/)).toBeDefined();
  click(SAVE);
  await screen.findByRole("button", { name: EDIT });
  expect(writes).toEqual([
    { action: "save", project: PROJECT, expected: BASE.token, order: [WEB, CORE] },
  ]);
  expect(screen.queryByText(BASE.token)).toBeNull();
});

test("moves and undoes by key, clears explicitly and keeps unranked choices available", async () => {
  const { writes } = start();
  await ready();
  click("Move web up");
  expect(ranking()).toEqual([WEB, CORE]);
  click("Move web down");
  click("Remove core");
  expect(ranking()).toEqual([WEB]);
  click("Undo");
  expect(ranking()).toEqual(BASE.order);
  click("Clear");
  expect(screen.queryByRole("list", { name: "Ranked areas" })).toBeNull();
  click("Undo");
  expect(ranking()).toEqual(BASE.order);
  click("Clear");
  click(REVIEW);
  click(SAVE);
  await screen.findByText("No areas ranked");
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ order: [] });
});

test("a conflicting save preserves the local draft and requires reviewing the replacement", async () => {
  let current = BASE;
  const { writes } = start(BASE, async (request) => {
    if (request.action === "read") return current;
    if (request.expected === BASE.token) {
      current = { ...BASE, token: "newer", order: [CORE] };
      throw new PriorityRequestError(409);
    }
    return { ...current, order: request.order, token: "saved" };
  });
  await ready();
  click("Move web up");
  click(REVIEW);
  click(SAVE);
  await screen.findByText(/another tab/i);
  expect(ranking()).toEqual([WEB, CORE]);
  expect(screen.queryByRole("button", { name: SAVE })).toBeNull();
  await ready("Review my draft");
  click(SAVE);
  await screen.findByRole("button", { name: EDIT });
  expect(writes[1]).toMatchObject({ expected: "newer", order: [WEB, CORE] });
});

test("a failed read is distinct from an empty order and all projects never issues a read", async () => {
  const reads: string[] = [];
  const { select } = start(BASE, async (req) => {
    reads.push(req.project);
    throw new PriorityRequestError(503);
  });
  await screen.findByRole("alert");
  expect(screen.queryByText("No areas ranked")).toBeNull();
  select(null);
  expect(screen.getByText(/Choose a project/)).toBeDefined();
  expect(reads).toEqual([PROJECT]);
});

test("keeps a missing key visible and never equates an unavailable source with zero tasks", async () => {
  start({ ...BASE, areas: null, coverage: null });
  await screen.findByRole("button", { name: EDIT });
  expect(ranking()).toEqual(BASE.order);
  expect(screen.getByText(/register unavailable/i)).toBeDefined();
  expect(screen.getByText(/task counts unavailable/i)).toBeDefined();
});

test("does not apply an unfinished edit to a different project", async () => {
  const { select } = start(BASE, async (req) => ({
    ...BASE,
    order: req.project === PROJECT ? BASE.order : [CORE],
  }));
  await ready();
  click("Move web up");
  select("org/other");
  await waitFor(() => expect(ranking()).toEqual([CORE]));
  expect(screen.queryByRole("button", { name: REVIEW })).toBeNull();
});

test("keeps project priorities accessible between forecast and workload when no plan is available", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  clients.push(client);
  render(
    <QueryClientProvider client={client}>
      <ConductorDetails
        now={() => CLAUDE_NOW}
        loadGrok={null}
        loadAntigravity={null}
        loadClaude={null}
        loadCodex={async () => codexSample()}
        loadPlan={async () => ({ state: "cant-tell", reason: "network", detail: null })}
        priorityProject={{ selectedSlug: null, projects: [], isLoading: false }}
      />
    </QueryClientProvider>
  );
  // The cross-provider forecast opens with the first balance. Claude’s budget
  // has its own disclosure, even when that plan cannot currently be read.
  const forecast = await screen.findByText("Forecast across providers");
  const history = screen.getByText("Claude budget and usage history");
  const priorities = screen.getByRole("region", { name: "Area priorities" });
  const estimate = await screen.findByText("Estimate a workload");
  expect(within(priorities).getByText("Choose a project")).toBeDefined();
  expect(
    forecast.compareDocumentPosition(priorities) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeGreaterThan(0);
  expect(
    history.compareDocumentPosition(priorities) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeGreaterThan(0);
  expect(
    priorities.compareDocumentPosition(estimate) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeGreaterThan(0);
});

test("can check a failed save without reloading the page or losing the draft", async () => {
  let reads = 0;
  start(BASE, async (req) => {
    if (req.action === "save") throw new PriorityRequestError(503);
    reads++;
    return BASE;
  });
  await ready();
  click("Move web up");
  click(REVIEW);
  click(SAVE);
  await screen.findByRole("alert");
  click("Check saved order");
  await waitFor(() => expect(reads).toBe(2));
  expect(ranking()).toEqual([WEB, CORE]);
});
