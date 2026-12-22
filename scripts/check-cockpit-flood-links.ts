#!/usr/bin/env bun
/**
 * Home's grouped Ask counts, followed in a real browser at phone and desktop
 * widths (mt#5806).
 *
 * It needs no running Cockpit and touches no real data. It serves a built web
 * bundle itself, answers every API request from the invented fixtures below,
 * and records any non-GET request (there must be none). It launches its own
 * headless Chrome with a throwaway profile and stops only that process.
 *
 * For every grouped count, at 390 and 1440px, by mouse, touch and keyboard,
 * with all projects and with one selected:
 *   1. Following it lands on `/asks` filtered to that kind, with as many rows
 *      as Home counted, the filter showing the kind.
 *   2. Back returns to Home.
 *   3. Following it again, "Clear" shows the whole queue at plain `/asks`, and
 *      one Back still returns to Home.
 * The "N pending" total is followed once per width and scope.
 *
 * ## Usage
 *
 *   bunx vite build
 *   bun scripts/check-cockpit-flood-links.ts [--shots <dir>]
 *
 * `CHROME_PATH` overrides the browser. Without one, Playwright's
 * `chrome-headless-shell` is used; with neither the script prints `SKIP:` and
 * exits 0.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cdp, evaluate, openTab, pollUntil, setViewport, sleep } from "./lib/cdp-tab";

const WIDTHS = [390, 1440];
const METHODS = ["mouse", "touch", "keyboard"] as const;
type Method = (typeof METHODS)[number];
const CHECK_TIMEOUT_MS = 40_000;
const WAIT_MS = 10_000;

// ---------------------------------------------------------------------------
// Invented fixtures
// ---------------------------------------------------------------------------

const PROJECTS = [
  { id: "p-orchard", slug: "orchard-ledger", displayName: "Orchard Ledger" },
  { id: "p-tide", slug: "tidepool-relay", displayName: "Tidepool Relay" },
];

const KINDS = [
  { kind: "direction.decide", title: "Pick the harvest report layout for block", all: 35, one: 9 },
  { kind: "quality.review", title: "Review the tide reading import for station", all: 6, one: 2 },
  { kind: "authorization.approve", title: "Approve the pruning rota for row", all: 4, one: 1 },
];

type Scope = { name: string; slug: string | null; counts: Map<string, number> };

const SCOPES: Scope[] = [
  { name: "all projects", slug: null, counts: new Map(KINDS.map((k) => [k.kind, k.all])) },
  {
    name: "one project",
    slug: "orchard-ledger",
    counts: new Map(KINDS.map((k) => [k.kind, k.one])),
  },
];

/** The project's own asks are the first `one` of each kind; the rest belong to the other. */
const ASKS = KINDS.flatMap((k, group) =>
  Array.from({ length: k.all }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(group * 100 + i).padStart(12, "0")}`,
    kind: k.kind,
    state: "suspended",
    projectId: PROJECTS[i < k.one ? 0 : 1]?.id,
    title: `${k.title} ${i + 1}`,
    question: "Either answer changes what the season report shows.",
    requestor: "minsky.native-subagent:invented-fixture",
    parentTaskId: `mt#${7000 + group * 100 + i}`,
    createdAt: new Date(Date.now() - (30 + i) * 3_600_000).toISOString(),
    windowMissedCount: 0,
    metadata: {},
  }))
);

// ---------------------------------------------------------------------------
// Fixture server: one per scope, so each has its own origin and `localStorage`
// ---------------------------------------------------------------------------

const mutations: string[] = [];
const unanswered = new Set<string>();

function apiResponse(url: URL): unknown {
  const slug = url.searchParams.get("project");
  const projectId = PROJECTS.find((p) => p.slug === slug)?.id;
  const asks = projectId ? ASKS.filter((a) => a.projectId === projectId) : ASKS;
  if (url.pathname === "/api/auth/status") {
    return { gated: false, authenticated: true, enrollmentOpen: false };
  }
  if (url.pathname === "/api/projects") return { projects: PROJECTS };
  if (url.pathname === "/api/asks") return { asks, total: asks.length };
  if (url.pathname === "/api/widgets") return [];
  // The rest of Home: an idle fleet, so the pictures show no failed panels.
  if (url.pathname === "/api/widget/agents/data") {
    return { state: "ok", payload: { agents: [], totalCount: 0 } };
  }
  if (url.pathname === "/api/widget/attention/data") {
    return { state: "ok", payload: { totalPending: asks.length } };
  }
  return null;
}

function serve(dist: string) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "GET" && request.method !== "HEAD") {
        mutations.push(`${request.method} ${url.pathname}`);
        return new Response("fixtures are read-only", { status: 405 });
      }
      if (url.pathname.startsWith("/api/")) {
        const body = apiResponse(url);
        if (body === null) unanswered.add(url.pathname);
        return body === null
          ? new Response("no fixture", { status: 404 })
          : Response.json(body as Record<string, unknown>);
      }
      const file = Bun.file(join(dist, url.pathname));
      if (url.pathname !== "/" && (await file.exists())) return new Response(file);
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
  const profile = await mkdtemp(join(tmpdir(), "mt5806-chrome-"));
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
    const ok = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(1_000) }).then(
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

async function openPage(cdpUrl: string, url: string, width: number) {
  const tab = await openTab({ cdpUrl, url, newTabTimeoutMs: 10_000 });
  await setViewport(tab.ws, { width, height: width < 768 ? 844 : 900 });
  await cdp(tab.ws, "Emulation.setTouchEmulationEnabled", { enabled: true });
  return tab;
}

async function waitFor(ws: WebSocket, expression: string, what: string): Promise<void> {
  if (await pollUntil(ws, `String(${expression})`, (v) => v === "true", WAIT_MS)) return;
  const seen = await evaluate(
    ws,
    `location.pathname + location.search + " | " + document.querySelector("main")?.innerText.slice(0, 200)`
  );
  throw new Error(`${what} (page: ${seen})`);
}

async function key(ws: WebSocket, name: "Tab" | "Enter", code: number): Promise<void> {
  const base = { key: name, code: name, windowsVirtualKeyCode: code };
  await cdp(ws, "Input.dispatchKeyEvent", {
    type: "keyDown",
    ...base,
    ...(name === "Enter" ? { text: "\r" } : {}),
  });
  await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

/** An in-page expression for the first `selector` element in `main` whose text holds this. */
function element(selector: string, text: string): string {
  return `[...document.querySelectorAll(${JSON.stringify(`main ${selector}`)})].find(
    (e) => e.textContent.includes(${JSON.stringify(text)}))`;
}

/** Activate the control as a person would: click it, tap it, or Tab to it and press Enter. */
async function activate(ws: WebSocket, target: string, method: Method): Promise<void> {
  await waitFor(ws, `Boolean(${target})`, `no control ${target}`);
  if (method === "keyboard") {
    await evaluate(ws, `String(document.activeElement?.blur())`);
    for (let presses = 0; presses < 200; presses++) {
      await key(ws, "Tab", 9);
      if ((await evaluate(ws, `String(document.activeElement === ${target})`)) === "true") {
        await key(ws, "Enter", 13);
        return;
      }
    }
    throw new Error(`Tab never reached ${target}`);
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
  if (method === "touch") {
    await cdp(ws, "Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await cdp(ws, "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    return;
  }
  const click = { ...point, button: "left", clickCount: 1 };
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mousePressed", ...click });
  await cdp(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", ...click });
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

const total = (scope: Scope) => [...scope.counts.values()].reduce((a, b) => a + b, 0);
const onHome = (scope: Scope) =>
  `location.pathname === "/" && Boolean(${element("a", `${total(scope)} pending`)})`;
const ROWS = `document.querySelectorAll('main button[aria-label^="Open ask"]').length`;
const FILTER = `document.querySelector('main [aria-label="Filter by kind"]')`;
const heading = (count: number) =>
  `document.querySelector("main h1")?.textContent.includes("${count} pending ·")`;

async function followGroup(
  cdpUrl: string,
  base: string,
  scope: Scope,
  kind: string,
  width: number,
  method: Method
): Promise<string> {
  const count = scope.counts.get(kind) ?? 0;
  const at = `${scope.name}, ${width}px, ${method}, ${kind}`;
  const tab = await openPage(cdpUrl, `${base}/`, width);
  const row = element("a", `${count} × ${kind}`);
  const follow = async () => {
    await activate(tab.ws, row, method);
    await waitFor(
      tab.ws,
      `location.pathname + location.search === "/asks?asks_f_kind=${kind}" && ` +
        `${heading(count)} && ${ROWS} === ${count} && ${FILTER}?.textContent === "${kind}"`,
      `${at}: the list was not the ${count} counted`
    );
  };
  const back = async () => {
    await evaluate(tab.ws, "String(history.back())");
    await waitFor(tab.ws, onHome(scope), `${at}: Back did not return to Home`);
  };
  try {
    await follow();
    await back();
    await follow();
    await activate(tab.ws, element("button", "Clear"), method);
    await waitFor(
      tab.ws,
      `location.pathname + location.search === "/asks" && ${heading(total(scope))} && ` +
        `${ROWS} === ${total(scope)}`,
      `${at}: Clear did not show the whole queue`
    );
    await back();
    return `${at}: Home ${count}, filtered ${count}, cleared ${total(scope)}, Back ok`;
  } finally {
    await tab.close();
  }
}

async function followTotal(cdpUrl: string, base: string, scope: Scope, width: number) {
  const at = `${scope.name}, ${width}px, total`;
  const tab = await openPage(cdpUrl, `${base}/`, width);
  try {
    await activate(tab.ws, element("a", `${total(scope)} pending`), "mouse");
    await waitFor(
      tab.ws,
      `location.pathname + location.search === "/asks" && ${heading(total(scope))}`,
      `${at}: the total did not open the whole list`
    );
    return `${at}: plain /asks with ${total(scope)}`;
  } finally {
    await tab.close();
  }
}

async function screenshots(cdpUrl: string, base: string, dir: string): Promise<void> {
  const tab = await openPage(cdpUrl, `${base}/`, 390);
  const save = async (name: string) => {
    await sleep(500);
    const shot = await cdp(tab.ws, "Page.captureScreenshot", { format: "png" });
    await Bun.write(join(dir, name), Buffer.from(shot.data ?? "", "base64"));
  };
  try {
    const row = element("a", "35 × direction.decide");
    await waitFor(tab.ws, `Boolean(${row})`, "no grouped count to photograph");
    await save("home-390.png");
    await activate(tab.ws, row, "touch");
    await waitFor(tab.ws, `${ROWS} === 35`, "no filtered list to photograph");
    await save("asks-filtered-390.png");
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
const dist = resolve("src/cockpit/web/dist");
if (!(await Bun.file(join(dist, "index.html")).exists())) {
  process.stdout.write(`SKIP: no built bundle at ${dist} (run bunx vite build)\n`);
  process.exit(0);
}
const shotsAt = process.argv.indexOf("--shots");
const shots = shotsAt === -1 ? undefined : process.argv[shotsAt + 1];
const servers = SCOPES.map(() => serve(dist));
const browser = await launchChrome(chrome);
const failures: string[] = [];
let passed = 0;
try {
  const runs: Promise<void>[] = [];
  for (const [i, scope] of SCOPES.entries()) {
    const base = `http://127.0.0.1:${servers[i]?.port}`;
    if (scope.slug) {
      const tab = await openPage(browser.cdpUrl, `${base}/`, 390);
      await waitFor(tab.ws, `location.origin === "${base}"`, "the app never loaded");
      await evaluate(tab.ws, `String(localStorage.setItem("cockpit.project.v1", "${scope.slug}"))`);
      await tab.close();
    }
    const checks: [string, () => Promise<string>][] = [];
    for (const width of WIDTHS) {
      checks.push([`total ${width}`, () => followTotal(browser.cdpUrl, base, scope, width)]);
      for (const method of METHODS) {
        for (const { kind } of KINDS) {
          checks.push([
            `${scope.name} ${width} ${method} ${kind}`,
            () => followGroup(browser.cdpUrl, base, scope, kind, width, method),
          ]);
        }
      }
    }
    // Six tabs at a time: enough to be quick without starving a busy machine.
    const lane = async () => {
      for (let next = checks.shift(); next; next = checks.shift()) {
        const [name, check] = next;
        try {
          const line = await within(name, check());
          process.stdout.write(`ok   ${line}\n`);
          passed++;
        } catch (err) {
          failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };
    runs.push(...Array.from({ length: 3 }, lane));
  }
  await Promise.all(runs);
  if (shots)
    await within(
      "screenshots",
      screenshots(browser.cdpUrl, `http://127.0.0.1:${servers[0]?.port}`, shots)
    );
} finally {
  await browser.stop();
  await Promise.all(servers.map((s) => s.stop(true)));
}
if (unanswered.size > 0) process.stdout.write(`no fixture for: ${[...unanswered].join(", ")}\n`);
if (mutations.length > 0) failures.push(`non-GET requests: ${mutations.join(", ")}`);
for (const failure of failures) process.stdout.write(`FAIL ${failure}\n`);
process.stdout.write(`${passed} passed, ${failures.length} failed\n`);
process.exit(failures.length > 0 ? 1 : 0);
