#!/usr/bin/env bun
/**
 * Title widths in the Cockpit's Asks, Agents, Tasks and Workstreams lists,
 * measured in a real browser at phone, tablet and desktop widths (mt#5659),
 * and the Workstreams and Agents page headers at the same widths (mt#5832),
 * and the Memories list and families view (mt#5833).
 *
 * The component suite runs under happy-dom, which has no layout: a title at
 * zero width passes every text assertion there. This script is the geometry
 * half of those tests.
 *
 * It needs no running Cockpit and touches no real data. It serves a built web
 * bundle itself, answers every API request from the invented fixtures below,
 * and records any non-GET request (there must be none). It launches its own
 * headless Chrome with a throwaway profile and stops only that process.
 *
 * ## Assertions
 *
 * For every row title, at every width:
 *   1. The title is at least `MIN_TITLE_PX` wide.
 *   2. Below the sidebar breakpoint the title is not clipped (it wraps).
 *   3. No list row runs off the right edge. Sideways scroll outside the lists
 *      is printed as a note.
 *   4. Below the sidebar breakpoint every answer button starts under the title.
 *
 * For the Workstreams and Agents headers, at every width:
 *   5. Every header control (and the Agents failed-start message) is fully on
 *      screen, and below the sidebar breakpoint the page does not scroll
 *      sideways. The failed-start message's text, as painted, covers neither
 *      the heading nor a button.
 *   6. The Workstreams view buttons sit on one line with their label, and
 *      exactly one of them has `aria-pressed="true"`.
 * The Agents header is also checked with an invented failed-start message. That
 * error is produced by a `fetch` stub in the page, so nothing is started.
 * At 390 and 1440px every header control is reached with Tab.
 *
 * For the Memories list and families view:
 *   7. Below the sidebar breakpoint the details sit under the name; at 1440px
 *      they share its line, under their column headers.
 *   8. A list wide enough for columns shows the Tags cells under the Tags
 *      header even in a window below the `lg` breakpoint.
 *   9. At 390 and 1440px the sort controls, select-all and a row's own checkbox
 *      work by touch and by keyboard.
 *
 * And at 390 and 1440px: each disclosure toggles, and each detail link is
 * followed, by keyboard (Tab to it, then Enter) and by an emulated touch tap,
 * reaching the same target both ways and in both layouts.
 *
 * ## Usage
 *
 *   bunx vite build
 *   bun scripts/measure-cockpit-narrow-titles.ts
 *   bun scripts/measure-cockpit-narrow-titles.ts --sparse
 *   bun scripts/measure-cockpit-narrow-titles.ts --dist <dir> --shots <dir> --report-only
 *
 * `CHROME_PATH` overrides the browser. Without one, Playwright's
 * `chrome-headless-shell` is used; with neither the script prints `SKIP:` and
 * exits 0.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cdp, evaluate, openTab, pollUntil, setViewport, sleep } from "./lib/cdp-tab";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const WIDTHS = [320, 375, 390, 430, 768, 1024, 1440];
const SHOT_WIDTHS = arg("--shot-widths")?.split(",").map(Number) ?? [390, 1440];
const PHONE_MAX = 767;
const MIN_TITLE_PX = 160;
const CHECK_TIMEOUT_MS = 40_000;
const START_FAILURE =
  "Invented failure: ENOENT, posix_spawn '/opt/orchard-ledger/invented/toolchain/bin/claude'";

// ---------------------------------------------------------------------------
// Invented fixtures
// ---------------------------------------------------------------------------

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

const PROJECTS = [
  { id: "p-orchard", slug: "orchard-ledger", displayName: "Orchard Ledger" },
  { id: "p-tide", slug: "tidepool-relay-service", displayName: "Tidepool Relay Service" },
];

const ASK_TITLES = [
  "Should the orchard ledger keep archived harvest records after the season closes?",
  "Which relay region should receive the overnight tide readings first?",
  "Approve rewriting the pruning schedule importer before the spring rollout?",
  "Is the duplicate-crate warning worth a release of its own this week?",
];

const TASK_TITLES = [
  "Keep harvest totals correct when two pickers submit the same crate at once",
  "Retry tide readings that arrive while the relay is restarting",
  "Show which orchard block a spoiled shipment came from",
  "Stop the pruning reminder from firing twice after daylight saving changes",
];

const SUBAGENT_LABEL = "Check the crate merge rule against last season's duplicate submissions";

const asks = ASK_TITLES.map((title, i) => ({
  id: `00000000-0000-4000-8000-00000000000${i}`,
  shortId: `ask#${9100 + i}`,
  kind: i === 2 ? "quality.review" : "direction.decide",
  state: "suspended",
  projectId: PROJECTS[i % 2]?.id,
  title,
  question: `${title} The season report is due soon and either answer changes what it shows.`,
  requestor: "minsky.native-subagent:invented-fixture",
  parentTaskId: `mt#${7000 + i}`,
  options:
    i === 2
      ? undefined
      : [
          { label: "[a] Keep every record for a full year (recommended)", value: "a" },
          { label: "[b] Keep only the season totals", value: "b" },
        ],
  createdAt: ago(30 + i),
  windowMissedCount: 0,
  metadata: {},
}));

const agents = TASK_TITLES.map((taskTitle, i) => ({
  sessionId: `10000000-0000-4000-8000-00000000000${i}`,
  kind: "dispatched-agent",
  title: `task/mt-${7000 + i}`,
  liveness: "healthy",
  taskId: `mt#${7000 + i}`,
  taskTitle,
  projectId: PROJECTS[i % 2]?.id,
  prNumber: 4200 + i,
  prStatus: "open",
  lastActivityAt: ago(i + 1),
  agentId: null,
  conversationId: `20000000-0000-4000-8000-00000000000${i}`,
  cwd: null,
  subagents:
    i === 0
      ? [
          {
            conversationId: "30000000-0000-4000-8000-000000000000",
            label: SUBAGENT_LABEL,
            model: "claude-sonnet-5",
            startedAt: ago(2),
            endedAt: ago(1),
          },
        ]
      : [],
  model: "claude-sonnet-5",
  driven: i === 1 ? { sessionId: "driven-fixture", status: "running" } : null,
  attachState: null,
  interfaceBinding: null,
}));

const tasks = TASK_TITLES.map((title, i) => ({
  id: `mt#${7000 + i}`,
  title,
  status: ["IN-REVIEW", "IN-PROGRESS", "BLOCKED", "PLANNING"][i] ?? "TODO",
  kind: "implementation",
  tags: [],
  parentId: i % 2 === 0 ? "mt#6900" : null,
  project: PROJECTS[i % 2]?.slug ?? null,
}));

const workstreams = [0, 1].map((w) => ({
  parentId: `mt#${6900 + w}`,
  parentTitle:
    w === 0
      ? "Make the season report trustworthy enough to send to growers unreviewed"
      : "Move tide readings onto the new relay without losing a night of data",
  parentStatus: "IN-PROGRESS",
  children: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status })),
  activeChildCount: 4,
  doneChildCount: 12,
  blockedChildCount: 1,
  lastActivityAt: ago(150),
  projectId: PROJECTS[w]?.id,
}));

const MEMORY_NAMES = [
  "Orchard harvest totals are counted once per crate, never once per picker",
  "Relay restarts drop the tide readings that arrive during the first minute",
  "Pruning reminders follow the grower's local clock across daylight saving",
  "Spoiled shipments are traced to an orchard block by the crate stamp",
];

const FAMILY_SLUGS = [
  "duplicate-crate-counted-twice-across-pickers",
  "tide-reading-lost-during-relay-restart",
];

const memories = MEMORY_NAMES.map((name, i) => ({
  id: `40000000-0000-4000-8000-00000000000${i}`,
  shortId: `mem#${1200 + i}`,
  type: ["feedback", "project", "reference", "user"][i],
  name,
  description: `${name}. Invented note for the season report, long enough to need a second line.`,
  scope: "project",
  tags: i % 2 === 0 ? ["harvest", "family:duplicate-crate", "content-hash:fixture"] : [],
  createdAt: ago(24 * (i * 40 + 1)),
}));

const families = FAMILY_SLUGS.map((slug, i) => ({
  slug,
  tag: `family:${slug}`,
  memberCount: 14 - i * 13,
  firstMemberAt: ago(24 * 200),
  mostRecentMemberAt: ago(24 * (i + 2)),
  structuralFixTasks: i === 0 ? ["mt#7000", "mt#7001"] : [],
}));

// `--sparse`: one known project (so no badges) and rows missing their optional
// metadata, which is the other shape these lists take.
if (process.argv.includes("--sparse")) {
  PROJECTS.splice(1);
  for (const ask of asks) Object.assign(ask, { shortId: undefined, parentTaskId: undefined });
  for (const agent of agents) {
    Object.assign(agent, {
      taskId: null,
      prNumber: null,
      prStatus: null,
      model: null,
      driven: null,
    });
  }
  for (const task of tasks) Object.assign(task, { parentId: null, project: null });
  for (const stream of workstreams) Object.assign(stream, { lastActivityAt: null });
}

// ---------------------------------------------------------------------------
// Fixture server
// ---------------------------------------------------------------------------

const mutations: string[] = [];

function apiResponse(pathname: string): unknown {
  // A local Cockpit has no sign-in gate, and says so here.
  if (pathname === "/api/auth/status") {
    return { gated: false, authenticated: true, enrollmentOpen: false };
  }
  if (pathname === "/api/projects") return { projects: PROJECTS };
  if (pathname === "/api/asks") return { asks, total: asks.length };
  if (pathname === "/api/widget/agents/data") {
    return { state: "ok", payload: { agents, totalCount: agents.length } };
  }
  if (pathname === "/api/widget/task-list/data") return { state: "ok", payload: { tasks } };
  if (pathname === "/api/widget/workstreams/data") {
    return { state: "ok", payload: { workstreams } };
  }
  if (pathname === "/api/widget/memories-list/data") {
    return { state: "ok", payload: { records: memories, total: 134 } };
  }
  if (pathname === "/api/widget/memories-families/data") {
    return { state: "ok", payload: { families } };
  }
  if (pathname === "/api/tasks/ids") return { ids: tasks.map((task) => task.id) };
  // The page's other panels hide or say why when their data is unavailable.
  if (pathname.startsWith("/api/widget/memories-")) {
    return { state: "degraded", reason: "Not part of this fixture." };
  }
  if (pathname === "/api/widgets") return [];
  return null;
}

function serve(dist: string) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (request.method !== "GET" && request.method !== "HEAD") {
        mutations.push(`${request.method} ${pathname}`);
        return new Response("fixtures are read-only", { status: 405 });
      }
      if (pathname.startsWith("/api/")) {
        const body = apiResponse(pathname);
        if (body === null) process.stderr.write(`no fixture: ${pathname}\n`);
        return body === null
          ? new Response("no fixture", { status: 404 })
          : Response.json(body as Record<string, unknown>);
      }
      const file = Bun.file(join(dist, pathname));
      if (pathname !== "/" && (await file.exists())) return new Response(file);
      return new Response(Bun.file(join(dist, "index.html")));
    },
  });
}

// ---------------------------------------------------------------------------
// Browser
// ---------------------------------------------------------------------------

async function findChrome(): Promise<string | null> {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const root = join(homedir(), "Library/Caches/ms-playwright");
  const glob = new Bun.Glob("chromium_headless_shell-*/*/chrome-headless-shell");
  const found: string[] = [];
  try {
    for await (const match of glob.scan({ cwd: root })) found.push(join(root, match));
  } catch {
    // intentional-swallow: no Playwright cache on this machine; the caller skips.
    return null;
  }
  return found.sort().at(-1) ?? null;
}

async function launchChrome(binary: string) {
  const profile = await mkdtemp(join(tmpdir(), "mt5659-chrome-"));
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port;
  await probe.stop(true);
  const child = Bun.spawn(
    [
      binary,
      "--headless",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--hide-scrollbars",
      "about:blank",
    ],
    { stdout: "ignore", stderr: "ignore" }
  );
  const cdpUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const ok = await fetch(`${cdpUrl}/json/version`).then(
      (r) => r.ok,
      () => false
    );
    if (ok) break;
    await sleep(100);
  }
  return {
    cdpUrl,
    async stop() {
      child.kill();
      await child.exited;
      await rm(profile, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// Keyboard and touch
// ---------------------------------------------------------------------------

const INTERACTION_WIDTHS = [390, 1440];

/** Disclosure controls and detail links, by page. The first match is used. */
const CONTROLS: Record<string, { toggles: string[]; links: string[] }> = {
  asks: {
    toggles: [`button[aria-label$=${JSON.stringify(`question: ${ASK_TITLES[0]}`)}]`],
    links: ['button[aria-label^="Open ask"]'],
  },
  agents: {
    toggles: ['button[aria-label$="subagents"]'],
    links: ['main a[aria-label^="Open session"]'],
  },
  tasks: { toggles: [], links: ['main a[href^="/tasks/mt"]'] },
  memories: { toggles: [], links: ['main [aria-label^="View details for"]'] },
  workstreams: {
    toggles: ['button[aria-label$="workstream"]'],
    links: ['main a[href="/tasks/mt%236900"]', 'main a[href="/tasks/mt%237000"]'],
  },
};

type Method = "keyboard" | "touch";

const KEYS = {
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
} as const;

async function key(ws: WebSocket, name: keyof typeof KEYS): Promise<void> {
  const { text, ...base }: { key: string; text?: string } = KEYS[name];
  await cdp(ws, "Input.dispatchKeyEvent", { type: "keyDown", ...base, ...(text ? { text } : {}) });
  await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

/**
 * Activate the control the way a person would: Tab to it and press `press`
 * (a checkbox answers Space, not Enter), or tap it.
 */
async function activate(
  ws: WebSocket,
  selector: string,
  method: Method,
  press: "Enter" | "Space" = "Enter"
): Promise<void> {
  const target = `document.querySelector(${JSON.stringify(selector)})`;
  if (method === "keyboard") {
    await evaluate(ws, `String(document.activeElement?.blur())`);
    for (let presses = 0; presses < 200; presses++) {
      await key(ws, "Tab");
      const there = await evaluate(ws, `String(document.activeElement === ${target})`);
      if (there === "true") {
        await key(ws, press);
        return;
      }
    }
    throw new Error(`Tab never reached ${selector}`);
  }
  const point = JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const el = ${target};
        el.scrollIntoView({ block: "center" });
        const r = el.getBoundingClientRect();
        return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
      })()`
    )
  ) as { x: number; y: number };
  await cdp(ws, "Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  await cdp(ws, "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

/** Returns where each detail link led, and throws if any control did not respond. */
async function interact(cdpUrl: string, base: string, page: Page, width: number) {
  const tab = await openTab({ cdpUrl, url: `${base}${page.path}`, newTabTimeoutMs: 10_000 });
  const reached: string[] = [];
  try {
    await setViewport(tab.ws, { width, height: width <= PHONE_MAX ? 844 : 900 });
    await cdp(tab.ws, "Emulation.setTouchEmulationEnabled", { enabled: true });
    const { toggles, links } = CONTROLS[page.name] ?? { toggles: [], links: [] };
    const waitFor = async (expression: string, what: string) => {
      const ok = await pollUntil(tab.ws, expression, (v) => v === "true", 8_000);
      if (!ok) throw new Error(`${page.name} at ${width}px: ${what}`);
    };
    const present = (selector: string) =>
      waitFor(
        `String(document.querySelector(${JSON.stringify(selector)}) !== null)`,
        `no ${selector}`
      );

    for (const selector of toggles) {
      const state = `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        return el.getAttribute("aria-expanded") ?? el.getAttribute("aria-label");
      })()`;
      for (const method of ["keyboard", "touch"] as const) {
        await present(selector);
        const before = await evaluate(tab.ws, state);
        await activate(tab.ws, selector, method);
        await waitFor(
          `String(${state} !== ${JSON.stringify(before)})`,
          `${method} did not toggle ${selector}`
        );
      }
    }

    for (const selector of links) {
      const targets: string[] = [];
      for (const method of ["keyboard", "touch"] as const) {
        await present(selector);
        await activate(tab.ws, selector, method);
        await waitFor(
          `String(location.pathname !== ${JSON.stringify(page.path)})`,
          `${method} did not follow ${selector}`
        );
        targets.push(await evaluate(tab.ws, "location.pathname"));
        await evaluate(tab.ws, "String(history.back())");
        await waitFor(`String(location.pathname === ${JSON.stringify(page.path)})`, "no way back");
      }
      if (targets[0] !== targets[1]) {
        throw new Error(
          `${page.name} at ${width}px: keyboard and touch led to ${targets.join(", ")}`
        );
      }
      reached.push(targets[0] as string);
    }
    return { toggles: toggles.length, reached };
  } finally {
    await tab.close();
  }
}

// ---------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------

type Page = {
  name: string;
  path: string;
  titles: string[];
  expand?: string;
  /** Names of the header's controls, in order. Set for the pages whose header is checked. */
  headerControls?: string[];
  /** Press "New conversation" against a stubbed failure before measuring. */
  startFails?: boolean;
  /** A row of the list and, within it, the detail that sits beside or under the name. */
  stacks?: { row: string; detail: string };
};

const AGENTS_HEADER = ["Cost & usage", "New conversation"];

const PAGES: Page[] = [
  { name: "asks", path: "/asks", titles: ASK_TITLES },
  {
    name: "agents",
    path: "/agents",
    titles: [...TASK_TITLES, SUBAGENT_LABEL],
    expand: 'button[aria-label^="Expand subagents"]',
    headerControls: AGENTS_HEADER,
  },
  {
    name: "agents-failed",
    path: "/agents",
    titles: [...TASK_TITLES, SUBAGENT_LABEL],
    expand: 'button[aria-label^="Expand subagents"]',
    headerControls: AGENTS_HEADER,
    startFails: true,
  },
  { name: "tasks", path: "/tasks", titles: TASK_TITLES },
  {
    name: "workstreams",
    path: "/workstreams",
    titles: [...workstreams.map((w) => w.parentTitle), ...TASK_TITLES],
    headerControls: ["Full", "Rollup", "Actionable"],
  },
  {
    name: "memories",
    path: "/memories",
    titles: MEMORY_NAMES,
    stacks: { row: '[data-testid="memories-row"]', detail: '[data-col="created"]' },
  },
  {
    name: "families",
    path: "/memories?mem_view=families",
    titles: FAMILY_SLUGS,
    stacks: { row: '[data-testid="family-row"]', detail: ":scope > span" },
  },
];

type TitleBox = { text: string; width: number; lines: number; clipped: boolean; bottom: number };
type Measurement = {
  titles: TitleBox[];
  overflowX: number;
  offenders: { inList: boolean; name: string }[];
  buttonsAboveTitle: string[];
  standingChipLines: number;
  header: Header | null;
  /** Rows whose detail starts below the title, out of all rows found. */
  stacked: { below: number; rows: number };
};
type Box = { name: string; x: number; y: number; width: number; height: number };
type Header = {
  controls: string[];
  boxes: Box[];
  /** The header items the failed-start message's text is painted over. */
  covered: string[];
  /** How far the furthest header item reaches past either edge; 0 when none does. */
  pastEdge: number;
  groupCentres: number[];
  pressed: (string | null)[];
};

/** Everything in the page header a person reads or presses. */
const HEADER_EXPRESSION = `(() => {
  const main = document.querySelector("main");
  const heading = main.querySelector("h1");
  const row = heading.parentElement;
  const bounds = main.getBoundingClientRect();
  const right = bounds.left + main.clientWidth;
  const items = [...row.querySelectorAll('h1, a, button, [role="group"] > span, [role="alert"]')];
  const boxes = items.map((e) => {
    const r = e.getBoundingClientRect();
    return {
      name: e.getAttribute("role") === "alert" ? "failed-start message" : e.textContent.trim(),
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  });
  // Text that does not wrap paints outside its own box, so the message is
  // measured by its text, one rectangle for each line.
  const alert = row.querySelector('[role="alert"]');
  let painted = [];
  if (alert) {
    const range = document.createRange();
    range.selectNodeContents(alert);
    painted = [...range.getClientRects()];
  }
  const pastEdge = Math.max(
    0,
    ...[...items.map((e) => e.getBoundingClientRect()), ...painted].map((r) =>
      Math.round(Math.max(r.right - right, bounds.left - r.left))
    )
  );
  const covered = items
    .filter((e) => e !== alert)
    .filter((e) => {
      const r = e.getBoundingClientRect();
      return painted.some(
        (t) =>
          Math.min(t.right, r.right) - Math.max(t.left, r.left) > 1 &&
          Math.min(t.bottom, r.bottom) - Math.max(t.top, r.top) > 1
      );
    })
    .map((e) => e.textContent.trim());
  const group = [...row.querySelectorAll('[role="group"] > *')];
  return {
    controls: [...row.querySelectorAll("a, button")].map((e) => e.textContent.trim()),
    boxes,
    pastEdge,
    covered,
    groupCentres: group.map((e) => {
      const r = e.getBoundingClientRect();
      return Math.round(r.top + r.height / 2);
    }),
    pressed: group.filter((e) => e.tagName === "BUTTON").map((e) => e.getAttribute("aria-pressed")),
  };
})()`;

/** Press "New conversation" with `fetch` stubbed to fail, so the request never leaves the page. */
async function failStart(ws: WebSocket, at: string): Promise<void> {
  await evaluate(
    ws,
    `(() => {
      const real = window.fetch.bind(window);
      window.fetch = (input, init) =>
        String(input).includes("/api/driven-session")
          ? Promise.resolve(Response.json({ error: ${JSON.stringify(START_FAILURE)} }, { status: 500 }))
          : real(input, init);
      const button = [...document.querySelectorAll("main button")].find(
        (b) => b.textContent.trim() === "New conversation"
      );
      button.click();
      return "clicked";
    })()`
  );
  const shown = await pollUntil(
    ws,
    `String(document.querySelector('main [role="alert"]')?.textContent === ${JSON.stringify(
      START_FAILURE
    )})`,
    (v) => v === "true",
    8_000
  );
  if (!shown) throw new Error(`${at}: the failed-start message never appeared`);
}

/** Tab through the page and throw unless every header control takes focus. */
async function reachHeader(cdpUrl: string, base: string, page: Page, width: number) {
  const tab = await openTab({ cdpUrl, url: `${base}${page.path}`, newTabTimeoutMs: 10_000 });
  const at = `${page.name} at ${width}px`;
  try {
    await setViewport(tab.ws, { width, height: width <= PHONE_MAX ? 844 : 900 });
    const ready = await pollUntil(
      tab.ws,
      `String(document.querySelector("main")?.textContent?.includes(${JSON.stringify(
        page.titles[0]
      )}) ?? false)`,
      (v) => v === "true",
      CHECK_TIMEOUT_MS / 2
    );
    if (!ready) throw new Error(`${at}: never showed its rows`);
    if (page.startFails) await failStart(tab.ws, at);
    await evaluate(tab.ws, `String(document.activeElement?.blur())`);
    const wanted = page.headerControls ?? [];
    const reached = new Set<string>();
    for (let presses = 0; presses < 200 && reached.size < wanted.length; presses++) {
      await key(tab.ws, "Tab");
      const name = await evaluate(
        tab.ws,
        `(() => {
          const el = document.activeElement;
          const row = document.querySelector("main h1").parentElement;
          return row.contains(el) ? el.textContent.trim() : "";
        })()`
      );
      if (wanted.includes(name)) reached.add(name);
    }
    const missed = wanted.filter((name) => !reached.has(name));
    if (missed.length > 0) throw new Error(`${at}: Tab never reached ${missed.join(", ")}`);
    return [...reached];
  } finally {
    await tab.close();
  }
}

function measureExpression(titles: string[], withHeader: boolean, stacks: Page["stacks"]): string {
  return `(() => {
    const wanted = ${JSON.stringify(titles)};
    const stacks = ${JSON.stringify(stacks ?? null)};
    const main = document.querySelector("main");
    const pastRight = (e) =>
      e.getBoundingClientRect().right > main.getBoundingClientRect().right + 1;
    const found = [];
    const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!wanted.includes(node.textContent)) continue;
      const el = node.parentElement;
      const rect = el.getBoundingClientRect();
      const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 20;
      found.push({
        el,
        text: node.textContent,
        width: Math.round(rect.width),
        lines: Math.round(rect.height / lineHeight),
        clipped: el.scrollWidth > el.clientWidth + 1,
        bottom: rect.bottom,
      });
    }
    const buttonsAboveTitle = [];
    // Options are labelled radios (mt#5804); Defer is a button.
    for (const button of main.querySelectorAll("button, label")) {
      // The expand control holds the title itself; it is not an answer.
      if (found.some((f) => button.contains(f.el))) continue;
      const label = button.textContent.trim();
      if (!/Keep|Defer|Approve|Deny|Request changes/.test(label)) continue;
      const top = button.getBoundingClientRect().top;
      let card = button.parentElement;
      while (card && !found.some((f) => card.contains(f.el))) card = card.parentElement;
      const title = found.find((f) => card && card.contains(f.el));
      if (title && top < title.bottom - 0.5) buttonsAboveTitle.push(label);
    }
    const chip = [...main.querySelectorAll("h1 span")].find((s) => /standing/.test(s.textContent));
    return JSON.stringify({
      titles: found.map(({ el, ...rest }) => rest),
      overflowX: main.scrollWidth - main.clientWidth,
      // The innermost elements poking past the right edge, so a failure names
      // them. A list's own wrapper is marked by its container type.
      offenders: [...main.querySelectorAll("*")]
        .filter(pastRight)
        .filter((e) => ![...e.children].some(pastRight))
        .map((e) => ({
          inList: e.closest('[class*="container-type"]') !== null,
          name: e.tagName.toLowerCase() + " " + JSON.stringify((e.textContent || "").slice(0, 40)),
        })),
      buttonsAboveTitle,
      standingChipLines: chip ? chip.getClientRects().length : 0,
      header: ${withHeader ? HEADER_EXPRESSION : "null"},
      stacked: (() => {
        const rows = stacks ? [...main.querySelectorAll(stacks.row)] : [];
        const below = rows.filter((row) => {
          const title = found.find((f) => row.contains(f.el));
          const detail = row.querySelector(stacks.detail);
          return title && detail && detail.getBoundingClientRect().top >= title.bottom - 0.5;
        });
        return { below: below.length, rows: rows.length };
      })(),
    });
  })()`;
}

async function measure(
  cdpUrl: string,
  base: string,
  page: Page,
  width: number,
  shots: string | undefined
): Promise<Measurement> {
  const tab = await openTab({ cdpUrl, url: `${base}${page.path}`, newTabTimeoutMs: 10_000 });
  try {
    await setViewport(tab.ws, { width, height: width <= PHONE_MAX ? 844 : 900 });
    const ready = await pollUntil(
      tab.ws,
      `String(document.querySelector("main")?.textContent?.includes(${JSON.stringify(
        page.titles[0]
      )}) ?? false)`,
      (v) => v === "true",
      CHECK_TIMEOUT_MS / 2
    );
    if (!ready) {
      const seen = await evaluate(
        tab.ws,
        'location.href + " :: " + (document.body?.innerText ?? "").slice(0, 600)'
      );
      throw new Error(`${page.name} at ${width}px never showed its rows: ${seen}`);
    }
    if (page.expand) {
      await evaluate(tab.ws, `String(document.querySelector('${page.expand}')?.click())`);
    }
    if (page.startFails) await failStart(tab.ws, `${page.name} at ${width}px`);
    await sleep(500);
    const result = JSON.parse(
      await evaluate(
        tab.ws,
        measureExpression(page.titles, page.headerControls !== undefined, page.stacks)
      )
    ) as Measurement;
    if (shots && SHOT_WIDTHS.includes(width)) {
      const shot = await cdp(tab.ws, "Page.captureScreenshot", { format: "png" });
      await Bun.write(
        join(shots, `${page.name}-${width}.png`),
        Buffer.from(shot.data ?? "", "base64")
      );
    }
    return result;
  } finally {
    await tab.close();
  }
}

function failuresFor(page: Page, width: number, m: Measurement): string[] {
  const at = `${page.name} at ${width}px`;
  const out: string[] = [];
  if (m.titles.length < page.titles.length) {
    out.push(`${at}: found ${m.titles.length} of ${page.titles.length} titles`);
  }
  const narrowest = Math.min(...m.titles.map((t) => t.width));
  if (narrowest < MIN_TITLE_PX) out.push(`${at}: narrowest title ${narrowest}px`);
  if (width <= PHONE_MAX && m.titles.some((t) => t.clipped)) out.push(`${at}: a title is clipped`);
  if (width <= PHONE_MAX && m.buttonsAboveTitle.length > 0) {
    out.push(`${at}: answer buttons beside or above the title: ${m.buttonsAboveTitle.join(", ")}`);
  }
  const stray = m.offenders
    .filter((o) => o.inList)
    .map((o) => o.name)
    .slice(0, 4);
  if (stray.length > 0) out.push(`${at}: a list row runs off the page: ${stray.join(", ")}`);
  if (m.standingChipLines > 1) out.push(`${at}: standing count breaks across lines`);
  if (page.headerControls) out.push(...headerFailuresFor(page, width, m));
  if (page.stacks) {
    const { below, rows } = m.stacked;
    if (rows === 0) out.push(`${at}: no rows to check`);
    if (width <= PHONE_MAX && below !== rows) {
      out.push(`${at}: ${rows - below} of ${rows} rows keep details beside the name`);
    }
    if (width === 1440 && (below !== 0 || m.titles.some((t) => t.lines > 1))) {
      out.push(`${at}: a row is not on one line of columns`);
    }
  }
  return out;
}

function headerFailuresFor(page: Page, width: number, m: Measurement): string[] {
  const at = `${page.name} at ${width}px`;
  const header = m.header;
  const wanted = page.headerControls ?? [];
  if (!header || header.controls.join("|") !== wanted.join("|")) {
    return [`${at}: header controls were ${header?.controls.join(", ") ?? "not found"}`];
  }
  const out: string[] = [];
  if (header.pastEdge > 1) {
    out.push(`${at}: a header control passes the edge by ${header.pastEdge}px`);
  }
  if (header.covered.length > 0) {
    out.push(`${at}: the failed-start message runs over ${header.covered.join(", ")}`);
  }
  if (width <= PHONE_MAX && m.overflowX > 1) {
    out.push(`${at}: the page scrolls sideways by ${m.overflowX}px`);
  }
  if (header.groupCentres.length > 0) {
    if (Math.max(...header.groupCentres) - Math.min(...header.groupCentres) > 4) {
      out.push(`${at}: the view buttons are split from each other or their label`);
    }
    if (header.pressed.filter((v) => v === "true").length !== 1 || header.pressed.includes(null)) {
      out.push(`${at}: view buttons have aria-pressed ${header.pressed.join(", ")}`);
    }
  }
  return out;
}

/** Sorting and selection on the Memories list, by touch and by keyboard. */
async function memoriesControls(cdpUrl: string, base: string, width: number): Promise<string> {
  const tab = await openTab({ cdpUrl, url: `${base}/memories`, newTabTimeoutMs: 10_000 });
  const at = `memories at ${width}px`;
  try {
    await setViewport(tab.ws, { width, height: width <= PHONE_MAX ? 844 : 900 });
    await cdp(tab.ws, "Emulation.setTouchEmulationEnabled", { enabled: true });
    const waitFor = async (expression: string, what: string) => {
      const ok = await pollUntil(tab.ws, expression, (v) => v === "true", 8_000);
      if (!ok) throw new Error(`${at}: ${what}`);
    };
    const rows = `[...document.querySelectorAll('[data-testid="memories-row"]')]`;
    await waitFor(`String(${rows}.length === ${MEMORY_NAMES.length})`, "never showed its rows");

    // The sort controls, in header order, and select-all before them.
    const header = `document.querySelector('[aria-label="Select all on page"]').parentElement`;
    const columns = JSON.parse(
      await evaluate(
        tab.ws,
        `JSON.stringify([...${header}.querySelectorAll("button:not([role])")].map((b) => {
          const r = b.getBoundingClientRect();
          return { label: b.textContent.replace(/[^A-Za-z]/g, ""), width: r.width, right: r.right };
        }))`
      )
    ) as { label: string; width: number; right: number }[];
    const labels = columns.map((c) => c.label).join(",");
    if (
      labels !== "ID,Name,Accesses,Created" ||
      columns.some((c) => c.width === 0 || c.right > width)
    ) {
      throw new Error(`${at}: sort controls were ${JSON.stringify(columns)}`);
    }
    if (width === 1440) {
      const right = Number(
        await evaluate(
          tab.ws,
          `String(document.querySelector('[data-col="created"]').getBoundingClientRect().right)`
        )
      );
      if (Math.abs(right - (columns.at(-1)?.right ?? 0)) > 1) {
        throw new Error(`${at}: the Created column is not under its header`);
      }
    }
    for (const [index, method] of [
      [2, "touch"],
      [3, "keyboard"],
    ] as const) {
      const selector = `[aria-label="Select all on page"] ~ button:nth-of-type(${index + 1})`;
      const before = await evaluate(tab.ws, "location.search");
      await activate(tab.ws, selector, method);
      await waitFor(
        `String(location.search !== ${JSON.stringify(before)} && location.search.includes("mem_sort"))`,
        `${method} did not sort`
      );
      await waitFor(`String(${rows}.length === ${MEMORY_NAMES.length})`, "rows did not return");
    }

    const checked = `String(document.querySelectorAll('[data-testid="memories-row"] [role="checkbox"][aria-checked="true"]').length)`;
    await activate(tab.ws, '[aria-label="Select all on page"]', "touch");
    await waitFor(`String(${checked} === "${MEMORY_NAMES.length}")`, "tap did not select all");
    await activate(tab.ws, '[aria-label="Select all on page"]', "touch");
    await waitFor(`String(${checked} === "0")`, "tap did not clear the selection");
    const own = `[aria-label=${JSON.stringify(`Select ${MEMORY_NAMES[0]}`)}]`;
    await activate(tab.ws, own, "touch");
    await waitFor(`String(${checked} === "1")`, "tap did not select one row");
    const bar = await evaluate(
      tab.ws,
      `(() => {
        const clear = [...document.querySelectorAll("main button")].find(
          (b) => b.textContent.trim() === "Clear selection"
        );
        return String(Math.round(clear.getBoundingClientRect().right));
      })()`
    );
    if (Number(bar) > width) throw new Error(`${at}: the selection bar runs off the page`);
    await activate(tab.ws, own, "touch");
    await waitFor(`String(${checked} === "0")`, "tap did not clear the one row");

    await activate(tab.ws, '[aria-label="Select all on page"]', "keyboard", "Space");
    await waitFor(`String(${checked} === "${MEMORY_NAMES.length}")`, "Space did not select all");
    await activate(tab.ws, '[aria-label="Select all on page"]', "keyboard", "Space");
    await waitFor(`String(${checked} === "0")`, "Space did not clear the selection");
    await activate(tab.ws, own, "keyboard", "Space");
    await waitFor(`String(${checked} === "1")`, "Space did not select one row");
    const path = await evaluate(tab.ws, "location.pathname");
    if (path !== "/memories") throw new Error(`${at}: selecting a row opened ${path}`);
    return "sort, select all and one row, each by touch and by keyboard";
  } finally {
    await tab.close();
  }
}

/**
 * The Tags header follows the list's width, so its cells must too. The list is
 * forced wide inside a window narrower than `lg`, where the two would diverge.
 */
async function memoriesTagColumn(cdpUrl: string, base: string): Promise<string> {
  const tab = await openTab({ cdpUrl, url: `${base}/memories`, newTabTimeoutMs: 10_000 });
  try {
    await setViewport(tab.ws, { width: 1000, height: 900 });
    const ready = await pollUntil(
      tab.ws,
      `String(document.querySelectorAll('[data-col="tags"]').length === ${MEMORY_NAMES.length})`,
      (v) => v === "true",
      8_000
    );
    if (!ready) throw new Error("memories tags: never showed its rows");
    const shown = await evaluate(
      tab.ws,
      `(() => {
        const list = document.querySelector('[data-testid="memories-row"]').parentElement;
        list.style.width = "60rem";
        const cells = [...list.querySelectorAll('[data-col="tags"]')];
        const header = [...list.firstElementChild.children].find((e) => e.textContent === "Tags");
        return [header, ...cells].map((e) => (e.getClientRects().length > 0 ? 1 : 0)).join("");
      })()`
    );
    const wanted = "1".repeat(MEMORY_NAMES.length + 1);
    if (shown !== wanted) {
      throw new Error(`memories tags: header and cells shown ${shown}, wanted ${wanted}`);
    }
    return "wide list in a 1000px window shows the Tags header and every cell";
  } finally {
    await tab.close();
  }
}

/** One check's own time limit: the pages poll forever, so nothing else ends a stuck one. */
async function within<T>(what: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what}: no result within ${CHECK_TIMEOUT_MS / 1000}s`)),
      CHECK_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

const chrome = await findChrome();
if (!chrome) {
  process.stdout.write("SKIP: no headless Chrome found (set CHROME_PATH)\n");
  process.exit(0);
}
const dist = resolve(arg("--dist") ?? "src/cockpit/web/dist");
if (!(await Bun.file(join(dist, "index.html")).exists())) {
  process.stdout.write(`SKIP: no built bundle at ${dist} (run bunx vite build)\n`);
  process.exit(0);
}
const shots = arg("--shots");
const server = serve(dist);
const browser = await launchChrome(chrome);
const failures: string[] = [];
try {
  const base = `http://127.0.0.1:${server.port}`;
  for (const page of PAGES) {
    const results = await Promise.all(
      WIDTHS.map((width) =>
        within(`${page.name} at ${width}px`, measure(browser.cdpUrl, base, page, width, shots))
      )
    );
    results.forEach((m, i) => {
      const width = WIDTHS[i] as number;
      const widths = m.titles.map((t) => t.width);
      process.stdout.write(
        `${page.name.padEnd(12)}${String(width).padStart(5)}px  title widths ${Math.min(
          ...widths
        )}-${Math.max(...widths)}px  max lines ${Math.max(...m.titles.map((t) => t.lines))}  ` +
          `clipped ${m.titles.filter((t) => t.clipped).length}/${m.titles.length}\n`
      );
      if (m.header) {
        process.stdout.write(
          `  header: past edge ${m.header.pastEdge}px, page scroll ${m.overflowX}px, ` +
            `${m.header.boxes.map((b) => `[${b.name} ${b.x},${b.y} ${b.width}x${b.height}]`).join(" ")}\n`
        );
      }
      failures.push(...failuresFor(page, width, m));
      // Control bars are outside what this asserts on, so they are reported
      // without failing the run.
      const outside = m.offenders
        .filter((o) => !o.inList)
        .map((o) => o.name)
        .slice(0, 4);
      if (m.overflowX > 1 && outside.length > 0) {
        process.stdout.write(
          `  note: page scrolls sideways by ${m.overflowX}px, outside the list: ${outside.join(", ")}\n`
        );
      }
    });
  }
  for (const page of PAGES.filter((p) => p.headerControls)) {
    for (const width of INTERACTION_WIDTHS) {
      try {
        const reached = await within(
          `${page.name} at ${width}px`,
          reachHeader(browser.cdpUrl, base, page, width)
        );
        process.stdout.write(
          `${page.name.padEnd(12)}${String(width).padStart(5)}px  Tab reached: ${reached.join(", ")}\n`
        );
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
  }
  for (const width of INTERACTION_WIDTHS) {
    try {
      const done = await within(
        `memories at ${width}px`,
        memoriesControls(browser.cdpUrl, base, width)
      );
      process.stdout.write(`${"memories".padEnd(12)}${String(width).padStart(5)}px  ${done}\n`);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  try {
    const done = await within("memories tags", memoriesTagColumn(browser.cdpUrl, base));
    process.stdout.write(`${"memories".padEnd(12)} 1000px  ${done}\n`);
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }
  for (const page of PAGES.filter((p) => CONTROLS[p.name])) {
    const seen: string[] = [];
    for (const width of INTERACTION_WIDTHS) {
      try {
        const { toggles, reached } = await within(
          `${page.name} at ${width}px`,
          interact(browser.cdpUrl, base, page, width)
        );
        seen.push(reached.join(" "));
        process.stdout.write(
          `${page.name.padEnd(12)}${String(width).padStart(5)}px  keyboard and touch: ` +
            `${toggles} disclosure(s) toggled, links led to ${reached.join(" ")}\n`
        );
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (seen.length === INTERACTION_WIDTHS.length && new Set(seen).size > 1) {
      failures.push(`${page.name}: the two layouts link to different places: ${seen.join(" | ")}`);
    }
  }
} finally {
  await browser.stop();
  await server.stop(true);
}

if (mutations.length > 0) failures.push(`the pages sent mutations: ${mutations.join(", ")}`);
process.stdout.write(`non-GET requests: ${mutations.length}\n`);
for (const failure of failures) process.stdout.write(`FAIL ${failure}\n`);
process.stdout.write(failures.length === 0 ? "PASS\n" : `${failures.length} failure(s)\n`);
process.exit(failures.length === 0 || process.argv.includes("--report-only") ? 0 : 1);
