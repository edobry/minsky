#!/usr/bin/env bun
/**
 * The waiting-question notice on a Cockpit run page, measured in a real browser
 * at 320, 390 and 1440px (mt#5808). happy-dom has no layout, so the component
 * tests cannot see a clipped title or a row that runs off the screen.
 *
 * It needs no running Cockpit and touches no real data. It serves a built web
 * bundle itself, answers API requests from the invented fixtures below, and
 * records any non-GET request (there must be none). It launches its own headless
 * Chrome with a throwaway profile and stops only that process.
 *
 * For one question and for several, on a workspace page and on a conversation
 * page that resolves to a workspace, at every width:
 *   1. every question's title is present, unclipped and inside the screen;
 *   2. the notice sits above the tab strip and the page does not scroll sideways;
 *   3. a mouse click, a touch tap and Tab then Enter each open that question.
 * And once: the Agents list marks exactly the runs with an open question, and
 * when a question closes, the mark and the notice both go on the next refresh.
 *
 * The conversation page's Film tab (mt#5888), with zero, one and three waiting
 * questions at 390x844 and 1440x900: where the space below the header holds the
 * film's 28rem minimum, the film and its minimap are on screen and the page does
 * not scroll; where it does not, the film keeps that height and the page scrolls.
 * When a question closes while the tab is open, the film grows with no reload.
 *
 * Usage:
 *   bunx vite build
 *   bun scripts/verify-cockpit-waiting-question.ts [--dist <dir>] [--shots <dir>]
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

const WIDTHS = [320, 390, 1440];
const SHOT_WIDTHS = [390, 1440];
const PHONE_MAX = 767;
const CHECK_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// Invented fixtures
// ---------------------------------------------------------------------------

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

const TITLES = [
  "Should the orchard ledger keep archived harvest records after the season closes, or only the totals?",
  "Which relay region should receive the overnight tide readings first?",
  "Approve rewriting the pruning schedule importer (orchard_block_pruning_schedule_importer_v2) before spring?",
];

/** The run with one question, and the run with several. */
const RUNS = [
  { name: "one", sessionId: "10000000-0000-4000-8000-000000000001", titles: TITLES.slice(0, 1) },
  { name: "several", sessionId: "10000000-0000-4000-8000-000000000002", titles: TITLES },
].map((run, r) => ({
  ...run,
  conversationId: `20000000-0000-4000-8000-00000000000${r + 1}`,
  asks: run.titles.map((title, i) => ({
    id: `00000000-0000-4000-8000-0000000000${r + 1}${i}`,
    shortId: `ask#${9100 + r * 10 + i}`,
    kind: "direction.decide",
    state: "suspended",
    title,
    question: `${title} Either answer changes what the season report shows.`,
    requestor: "minsky.native-subagent:invented-fixture",
    parentSessionId: run.sessionId,
    options: [
      { label: "[a] Yes", value: "a" },
      { label: "[b] No", value: "b" },
    ],
    createdAt: ago(3 + i),
    windowMissedCount: 0,
    metadata: {},
  })),
}));

/** A run whose one question the last check closes while its pages are open. */
const CLOSING = {
  sessionId: "10000000-0000-4000-8000-000000000003",
  asks: RUNS.slice(0, 1).flatMap((run) =>
    run.asks.map((ask) => ({
      ...ask,
      id: "00000000-0000-4000-8000-000000000090",
      shortId: "ask#9190",
      parentSessionId: "10000000-0000-4000-8000-000000000003",
    }))
  ),
};
const QUIET_SESSION = "10000000-0000-4000-8000-000000000004";
const CLOSING_CONVERSATION = "20000000-0000-4000-8000-000000000003";
const QUIET_CONVERSATION = "20000000-0000-4000-8000-000000000004";
let closed = false;

const allAsks = [...RUNS.flatMap((run) => run.asks), ...CLOSING.asks];

const openAsks = () =>
  closed ? allAsks.filter((a) => a.parentSessionId !== CLOSING.sessionId) : allAsks;

/** Agents list rows, one per run, titled so a row can be found by its run. */
const AGENT_ROWS = [...RUNS, CLOSING, { sessionId: QUIET_SESSION }].map((run, i) => ({
  sessionId: run.sessionId,
  kind: "dispatched-agent",
  title: `task/mt-700${i}`,
  liveness: "healthy",
  taskId: `mt#700${i}`,
  taskTitle: `Invented run number ${i}`,
  prNumber: null,
  prStatus: null,
  lastActivityAt: ago(i + 1),
  agentId: null,
  conversationId: null,
  cwd: null,
  subagents: [],
  model: null,
  driven: null,
  attachState: null,
  interfaceBinding: null,
}));

function workspaceFields(sessionId: string) {
  return {
    session: {
      sessionId,
      shortId: "ws#901",
      taskId: "mt#7000",
      taskTitle: "Keep harvest totals correct when two pickers submit the same crate at once",
      status: "ACTIVE",
      liveness: "healthy",
      agentId: null,
      branch: "task/mt-7000",
      repoName: "orchard-ledger",
      repoUrl: null,
      createdAt: ago(20),
      lastActivityAt: ago(1),
      lastCommitHash: null,
      lastCommitMessage: null,
      commitCount: 0,
    },
    commits: [],
    pr: null,
  };
}

/** Runs as the conversation page sees them; the film is conversation-only. */
const CONVERSATIONS = [
  ...RUNS,
  { sessionId: CLOSING.sessionId, conversationId: CLOSING_CONVERSATION },
  { sessionId: QUIET_SESSION, conversationId: QUIET_CONVERSATION },
];

/** Enough film events that the ribbon is far taller than any window. */
const FILM_EVENTS = Array.from({ length: 80 }, (_, i) => ({
  schemaVersion: "v0",
  tStart: new Date(Date.UTC(2026, 0, 5, 9, 0, i)).toISOString(),
  actor: { kind: "agent", agentSessionId: "invented-agent" },
  verb: i % 3 === 0 ? "write" : "read",
  target: { realm: "minsky-substrate", id: `minsky:task:mt#70${10 + (i % 9)}` },
  outcome: "ok",
  weight: 1,
  adapterVersion: "fixture",
}));

// ---------------------------------------------------------------------------
// Fixture server
// ---------------------------------------------------------------------------

const mutations: string[] = [];

function apiResponse(pathname: string): unknown {
  // A local Cockpit has no sign-in gate, and says so here.
  if (pathname === "/api/auth/status") {
    return { gated: false, authenticated: true, enrollmentOpen: false };
  }
  if (pathname === "/api/projects") return { projects: [] };
  if (pathname === "/api/widgets") return [];
  if (pathname === "/api/asks") return { asks: openAsks(), total: openAsks().length };
  if (pathname === "/api/widget/agents/data") {
    return { state: "ok", payload: { agents: AGENT_ROWS, totalCount: AGENT_ROWS.length } };
  }
  const ask = allAsks.find((a) => pathname === `/api/asks/${a.id}`);
  if (ask) return { ask };
  const presence = CONVERSATIONS.find(
    (run) => pathname === `/api/conversation/${run.conversationId}/presence`
  );
  if (presence) {
    return {
      presence: "ENDED",
      needsInputReason: null,
      needsInputTool: null,
      toolName: null,
      toolElapsedMs: null,
      quietForMs: null,
      isQuiet: false,
      basis: "invented",
      conversationId: presence.conversationId,
      ask: null,
    };
  }
  if (pathname === "/api/cockpit/session-film/events") {
    return { events: FILM_EVENTS, ingestedAt: ago(1) };
  }
  for (const run of [...RUNS, CLOSING]) {
    if (pathname === `/api/agents/${run.sessionId}`) {
      return { ...workspaceFields(run.sessionId), conversation: null, conversations: [] };
    }
  }
  for (const run of CONVERSATIONS) {
    if (pathname === `/api/conversation/${run.conversationId}/overview`) {
      return {
        agentSessionId: run.conversationId,
        label: "Keep harvest totals correct when two pickers submit the same crate",
        conversationMeta: {
          cwd: null,
          harness: "claude_code",
          startedAt: ago(5),
          endedAt: ago(4),
          turnCount: 0,
          relatedTaskIds: [],
          relatedPrNumbers: [],
          lastActivityAt: null,
          titleAttemptedAt: null,
        },
        workspace: workspaceFields(run.sessionId),
      };
    }
  }
  return null;
}

function serve(dist: string) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const pathname = decodeURIComponent(new URL(request.url).pathname);
      if (request.method !== "GET" && request.method !== "HEAD") {
        mutations.push(`${request.method} ${pathname}`);
        return new Response("fixtures are read-only", { status: 405 });
      }
      if (pathname.startsWith("/api/")) {
        const body = apiResponse(pathname);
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
  const profile = await mkdtemp(join(tmpdir(), "mt5808-chrome-"));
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
// Checks
// ---------------------------------------------------------------------------

type Run = (typeof RUNS)[number];
type Tab = Awaited<ReturnType<typeof openTab>>;

const NOTICE = 'section[aria-label="Waiting questions"]';
const linkSelector = (askId: string) => `${NOTICE} a[href="/ask/${askId}"]`;

async function waitFor(
  tab: Tab,
  expression: string,
  what: string,
  timeoutMs = 10_000
): Promise<void> {
  const ok = await pollUntil(tab.ws, expression, (v) => v === "true", timeoutMs);
  if (!ok) throw new Error(what);
}

async function withTab<T>(
  cdpUrl: string,
  url: string,
  width: number,
  work: (tab: Tab) => Promise<T>
): Promise<T> {
  const tab = await openTab({ cdpUrl, url, newTabTimeoutMs: 10_000 });
  try {
    await setViewport(tab.ws, { width, height: width <= PHONE_MAX ? 844 : 900 });
    return await work(tab);
  } finally {
    await tab.close();
  }
}

type Layout = {
  titles: { text: string; width: number; lines: number; visible: boolean }[];
  pageScrollX: number;
  aboveTabs: boolean;
  noticeHeight: number;
  noticeScrolls: boolean;
};

async function measure(tab: Tab, width: number): Promise<Layout> {
  return JSON.parse(
    await evaluate(
      tab.ws,
      `(() => {
        const notice = document.querySelector(${JSON.stringify(NOTICE)});
        const main = document.querySelector("main");
        const tabs = document.querySelector('[role="tablist"]');
        const box = notice.getBoundingClientRect();
        const titles = [...notice.querySelectorAll("a > span:first-child")].map((el) => {
          el.scrollIntoView({ block: "nearest" });
          const r = el.getBoundingClientRect();
          const frame = notice.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + 2, r.top + 2);
          return {
            text: el.textContent,
            width: Math.round(r.width),
            lines: Math.round(r.height / (parseFloat(getComputedStyle(el).lineHeight) || 20)),
            visible:
              el.scrollWidth <= el.clientWidth + 1 &&
              r.left >= 0 && r.right <= ${width} &&
              r.top >= frame.top - 1 && r.bottom <= frame.bottom + 1 &&
              el.contains(hit),
          };
        });
        const noticeScrolls = notice.scrollHeight > notice.clientHeight + 1;
        notice.scrollTop = 0;
        return JSON.stringify({
          titles,
          pageScrollX: Math.max(
            main.scrollWidth - main.clientWidth,
            document.documentElement.scrollWidth - ${width}
          ),
          aboveTabs: box.bottom <= tabs.getBoundingClientRect().top + 1,
          noticeHeight: Math.round(box.height),
          noticeScrolls,
        });
      })()`
    )
  ) as Layout;
}

type Method = "mouse" | "touch" | "keyboard";

async function key(ws: WebSocket, name: "Tab" | "Enter", code: number): Promise<void> {
  const base = { key: name, code: name, windowsVirtualKeyCode: code };
  await cdp(ws, "Input.dispatchKeyEvent", {
    type: "keyDown",
    ...base,
    ...(name === "Enter" ? { text: "\r" } : {}),
  });
  await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

async function activate(tab: Tab, selector: string, method: Method): Promise<void> {
  const target = `document.querySelector(${JSON.stringify(selector)})`;
  if (method === "keyboard") {
    await evaluate(tab.ws, "String(document.activeElement?.blur())");
    for (let presses = 0; presses < 200; presses++) {
      await key(tab.ws, "Tab", 9);
      if ((await evaluate(tab.ws, `String(document.activeElement === ${target})`)) === "true") {
        await key(tab.ws, "Enter", 13);
        return;
      }
    }
    throw new Error(`Tab never reached ${selector}`);
  }
  const point = JSON.parse(
    await evaluate(
      tab.ws,
      `(() => {
        const el = ${target};
        el.scrollIntoView({ block: "nearest" });
        const r = el.getBoundingClientRect();
        return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
      })()`
    )
  ) as { x: number; y: number };
  if (method === "mouse") {
    const click = { ...point, button: "left", clickCount: 1 };
    await cdp(tab.ws, "Input.dispatchMouseEvent", { type: "mousePressed", ...click });
    await cdp(tab.ws, "Input.dispatchMouseEvent", { type: "mouseReleased", ...click });
    return;
  }
  await cdp(tab.ws, "Emulation.setTouchEmulationEnabled", { enabled: true });
  await cdp(tab.ws, "Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  await cdp(tab.ws, "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

async function showNotice(tab: Tab, run: Run): Promise<void> {
  await waitFor(
    tab,
    `String(document.querySelectorAll(${JSON.stringify(`${NOTICE} a`)}).length === ${run.asks.length})`,
    `the notice never showed ${run.asks.length} question(s)`
  );
  await sleep(300);
}

/** One check's own time limit: the pages poll forever, so nothing else ends a stuck one. */
async function within<T>(what: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no result within ${CHECK_TIMEOUT_MS / 1000}s`)),
      CHECK_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([work, limit]);
  } catch (error) {
    throw new Error(`${what}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  } finally {
    clearTimeout(timer);
  }
}

function pagesFor(run: Run) {
  const workspace = `/agents/${run.sessionId}`;
  const conversation = `/conversation/${run.conversationId}`;
  return [
    { label: "workspace overview", path: workspace },
    { label: "workspace conversation", path: `${workspace}/conversation` },
    { label: "workspace context", path: `${workspace}/context` },
    { label: "conversation overview", path: `${conversation}/overview` },
  ];
}

async function checkLayout(
  cdpUrl: string,
  base: string,
  run: Run,
  page: { label: string; path: string },
  width: number,
  shots: string | undefined
): Promise<string> {
  const at = `${run.name}, ${page.label}, ${width}px`;
  return withTab(cdpUrl, `${base}${page.path}`, width, async (tab) => {
    await showNotice(tab, run);
    const layout = await measure(tab, width);
    const bad: string[] = [];
    if (layout.titles.map((t) => t.text).join("|") !== run.titles.join("|"))
      bad.push("wrong titles");
    if (layout.titles.some((t) => !t.visible)) bad.push("a title is not fully visible");
    if (layout.pageScrollX > 1) bad.push(`page scrolls sideways by ${layout.pageScrollX}px`);
    if (!layout.aboveTabs) bad.push("notice is not above the tabs");
    if (bad.length > 0) throw new Error(bad.join(", "));
    if (shots && page.label === "workspace overview" && SHOT_WIDTHS.includes(width)) {
      const shot = await cdp(tab.ws, "Page.captureScreenshot", { format: "png" });
      await Bun.write(
        join(shots, `${run.name}-${width}.png`),
        Buffer.from(shot.data ?? "", "base64")
      );
    }
    return (
      `${at}: ${layout.titles.length} title(s) fully visible, max ` +
      `${Math.max(...layout.titles.map((t) => t.lines))} line(s), notice ${layout.noticeHeight}px` +
      `${layout.noticeScrolls ? " (scrolls)" : ""}`
    );
  });
}

/** Open every question by one method and check the page that results names it. */
async function checkOpen(
  cdpUrl: string,
  base: string,
  run: Run,
  method: Method,
  width: number
): Promise<string> {
  const start = `/agents/${run.sessionId}`;
  return withTab(cdpUrl, `${base}${start}`, width, async (tab) => {
    for (const ask of run.asks) {
      await showNotice(tab, run);
      await activate(tab, linkSelector(ask.id), method);
      await waitFor(
        tab,
        `String(location.pathname === "/ask/${ask.id}" &&
          (document.querySelector("main")?.textContent ?? "").includes(${JSON.stringify(ask.title)}))`,
        `${method} did not open ${ask.shortId}`
      );
      await evaluate(tab.ws, "String(history.back())");
      await waitFor(tab, `String(location.pathname === "${start}")`, "no way back");
    }
    return `${run.name}, ${width}px: ${method} opened ${run.asks.length} of ${run.asks.length}`;
  });
}

/** Which runs the Agents list marks, by row number. */
const MARKED = `JSON.stringify([0, 1, 2, 3].filter((i) => {
  const title = [...document.querySelectorAll("main *")].find(
    (e) => e.childElementCount === 0 && e.textContent === "Invented run number " + i
  );
  let row = title;
  while (row && !row.querySelector('a[aria-label^="Open session"]')) row = row.parentElement;
  return row?.textContent.includes("needs you") ?? false;
}))`;

// ---------------------------------------------------------------------------
// Film tab (mt#5888)
// ---------------------------------------------------------------------------

/** 28rem, the film's minimum height. */
const FILM_MIN_PX = 448;
const PAGE_PADDING_PX = 16;
const FILM = '[data-testid="session-film"]';

type Film = {
  notice: number;
  top: number;
  height: number;
  bottom: number;
  minimapBottom: number;
  pageOverflow: number;
  viewport: number;
};

const filmPath = (conversationId: string) => `/conversation/${conversationId}/film`;

async function openFilm(tab: Tab, width: number, height: number, questions: number) {
  await setViewport(tab.ws, { width, height });
  await waitFor(
    tab,
    `String(document.querySelector('[data-testid="session-film-minimap"]') !== null &&
      document.querySelectorAll(${JSON.stringify(`${NOTICE} a`)}).length === ${questions})`,
    `the film never showed beside ${questions} question(s)`
  );
  await sleep(300);
}

async function measureFilm(tab: Tab): Promise<Film> {
  return JSON.parse(
    await evaluate(
      tab.ws,
      `(() => {
        const main = document.querySelector("main");
        main.scrollTop = 0;
        const film = document.querySelector('${FILM}').getBoundingClientRect();
        const minimap = document.querySelector('[data-testid="session-film-minimap"]');
        const notice = document.querySelector(${JSON.stringify(NOTICE)});
        return JSON.stringify({
          notice: notice ? Math.round(notice.getBoundingClientRect().height) : 0,
          top: Math.round(film.top),
          height: Math.round(film.height),
          bottom: Math.round(film.bottom),
          minimapBottom: Math.round(minimap.getBoundingClientRect().bottom),
          pageOverflow: Math.max(
            main.scrollHeight - main.clientHeight,
            document.documentElement.scrollHeight - window.innerHeight
          ),
          viewport: window.innerHeight,
        });
      })()`
    )
  ) as Film;
}

const describeFilm = (at: string, f: Film) =>
  `${at}: notice ${f.notice}px, film ${f.top}-${f.bottom} (${f.height}px), ` +
  `minimap ends ${f.minimapBottom}, page scrolls ${f.pageOverflow}px`;

async function checkFilm(
  cdpUrl: string,
  base: string,
  name: string,
  run: { conversationId: string },
  questions: number,
  size: { width: number; height: number; short?: boolean },
  shots: string | undefined
): Promise<string> {
  const at = `film, ${name}, ${size.width}x${size.height}`;
  return withTab(cdpUrl, `${base}${filmPath(run.conversationId)}`, size.width, async (tab) => {
    await openFilm(tab, size.width, size.height, questions);
    const film = await measureFilm(tab);
    const bad: string[] = [];
    let note = "";
    if (film.height < FILM_MIN_PX - 1) bad.push("film is under its minimum height");
    if (size.short) {
      if (film.height > FILM_MIN_PX + 1) bad.push("film is over its minimum in a short window");
      if (film.pageOverflow < 1) bad.push("a short window does not scroll");
    } else {
      // Scrolling is allowed only when the space left below the film's top,
      // less the page's 16px bottom padding, is under the minimum.
      const room = film.viewport - film.top - PAGE_PADDING_PX;
      if (room >= FILM_MIN_PX) {
        if (film.pageOverflow > 1) bad.push("page scrolls with room to spare");
        if (film.bottom > film.viewport || film.minimapBottom > film.viewport)
          bad.push("film controls are off screen");
      } else {
        if (film.height > FILM_MIN_PX + 1) bad.push("film is over its minimum without room");
        note = ` (only ${room}px of room, under the ${FILM_MIN_PX}px minimum)`;
      }
    }
    if (shots && !size.short) {
      const shot = await cdp(tab.ws, "Page.captureScreenshot", { format: "png" });
      await Bun.write(
        join(shots, `film-${name}-${size.width}.png`),
        Buffer.from(shot.data ?? "", "base64")
      );
    }
    if (bad.length > 0) throw new Error(`${bad.join(", ")} [${describeFilm(at, film)}]`);
    return `${describeFilm(at, film)}${note}`;
  });
}

const FILM_SIZES = [
  { width: 390, height: 844 },
  { width: 1440, height: 900 },
];

/** A question closing while the film is open: the film takes the space back. */
async function checkFilmGrows(
  cdpUrl: string,
  base: string,
  size: { width: number; height: number }
): Promise<string> {
  closed = false;
  const at = `film, question closes, ${size.width}x${size.height}`;
  return withTab(cdpUrl, `${base}${filmPath(CLOSING_CONVERSATION)}`, size.width, async (tab) => {
    await openFilm(tab, size.width, size.height, 1);
    const before = await measureFilm(tab);
    closed = true;
    // The notice goes on the next 10s refresh.
    await waitFor(
      tab,
      `String(document.querySelector('${NOTICE}') === null)`,
      "notice stayed",
      15_000
    );
    await openFilm(tab, size.width, size.height, 0);
    const after = await measureFilm(tab);
    const line = `${describeFilm(`${at}, before`, before)}; ${describeFilm("after", after)}`;
    if (after.height <= before.height) throw new Error(`film did not grow back [${line}]`);
    return line;
  });
}

/** The mark and the notice before and after the question closes, with no reload. */
async function checkAgreement(cdpUrl: string, base: string): Promise<string> {
  return withTab(cdpUrl, `${base}/agents`, 1440, (list) =>
    withTab(cdpUrl, `${base}/agents/${CLOSING.sessionId}`, 390, async (page) => {
      const marked = (rows: number[]) => `String(${MARKED} === "${JSON.stringify(rows)}")`;
      const links = `document.querySelectorAll(${JSON.stringify(`${NOTICE} a`)}).length`;
      await waitFor(list, marked([0, 1, 2]), "the list did not mark the three waiting runs");
      await waitFor(page, `String(${links} === 1)`, "the run page never showed its question");
      closed = true;
      // Longer than the 10s refresh that has to deliver each of these.
      const gone = `String(document.querySelector('${NOTICE}') === null)`;
      await waitFor(page, gone, "notice stayed", 15_000);
      await waitFor(list, marked([0, 1]), "the mark stayed on the list", 15_000);
      return "list marked 3 of 4 runs; after one question closed, its mark and notice both went";
    })
  );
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
  const checks: Promise<string>[] = [];
  for (const run of RUNS) {
    for (const width of WIDTHS) {
      for (const page of pagesFor(run)) {
        const what = `${run.name}, ${page.label}, ${width}px`;
        checks.push(within(what, checkLayout(browser.cdpUrl, base, run, page, width, shots)));
      }
      for (const method of ["mouse", "touch", "keyboard"] as const) {
        const what = `${run.name}, ${width}px, ${method}`;
        checks.push(within(what, checkOpen(browser.cdpUrl, base, run, method, width)));
      }
    }
  }
  const report = async (pending: Promise<string>[]) => {
    for (const result of await Promise.allSettled(pending)) {
      if (result.status === "fulfilled") process.stdout.write(`${result.value}\n`);
      else failures.push(String(result.reason));
    }
  };
  await report(checks);
  const filmRuns = [
    { name: "none", run: { conversationId: QUIET_CONVERSATION }, questions: 0 },
    { name: "one", run: RUNS[0], questions: 1 },
    { name: "three", run: RUNS[1], questions: 3 },
  ];
  const films: Promise<string>[] = [];
  for (const { name, run, questions } of filmRuns) {
    if (!run) continue;
    for (const size of FILM_SIZES) {
      const work = checkFilm(browser.cdpUrl, base, name, run, questions, size, shots);
      films.push(within(`film, ${name}, ${size.width}px`, work));
    }
  }
  const shortSize = { width: 1440, height: 520, short: true };
  const quiet = { conversationId: QUIET_CONVERSATION };
  films.push(
    within("film, short", checkFilm(browser.cdpUrl, base, "none", quiet, 0, shortSize, undefined))
  );
  await report(films);

  // Last and alone: these change what the server answers.
  await report([within("close on refresh", checkAgreement(browser.cdpUrl, base))]);
  for (const size of FILM_SIZES) {
    await report([
      within(`film grows, ${size.width}px`, checkFilmGrows(browser.cdpUrl, base, size)),
    ]);
  }
} finally {
  await browser.stop();
  await server.stop(true);
}

if (mutations.length > 0) failures.push(`the pages sent mutations: ${mutations.join(", ")}`);
process.stdout.write(`non-GET requests: ${mutations.length}\n`);
for (const failure of failures) process.stdout.write(`FAIL ${failure}\n`);
process.stdout.write(failures.length === 0 ? "PASS\n" : `${failures.length} failure(s)\n`);
process.exit(failures.length === 0 ? 0 : 1);
