#!/usr/bin/env bun
/**
 * Choosing an Ask's answer and sending it, checked in a real browser (mt#5804).
 *
 * Counts the requests the Asks page and the Ask detail page make after one
 * tap, after send, after backing out and after a failed send, with a mouse,
 * emulated touch and the keyboard, at 320, 390 and 1440px. Also checks that
 * nothing passes the screen edge with long option labels, and that the
 * question, the chosen option and the send control are on screen together.
 *
 * It needs no running Cockpit and touches no real data. Each check serves a
 * built web bundle itself, answers from the invented asks below and stubs the
 * resolve endpoint. It launches its own headless Chrome with a throwaway
 * profile and stops only that process.
 *
 * ## Usage
 *
 *   bunx vite build
 *   bun scripts/verify-ask-choose-send.ts
 *   bun scripts/verify-ask-choose-send.ts --shots <dir>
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

const SIZES = [
  { width: 320, height: 640 },
  { width: 390, height: 844 },
  { width: 1440, height: 900 },
];
const SHOT_WIDTHS = [390, 1440];
const CHECK_TIMEOUT_MS = 40_000;
/** Long enough for a click's request to reach the server. */
const SETTLE_MS = 400;

// ---------------------------------------------------------------------------
// Invented fixtures
// ---------------------------------------------------------------------------

const ASK_ID = "00000000-0000-4000-8000-000000005804";
const TITLE = "Which orchard ledger records stay after the season closes?";
const LABELS = [
  "Keep every harvest record for a full year, including the crate-level corrections (recommended)",
  "Keep only the season totals and discard orchard_ledger_crate_level_corrections_archive_2026",
  "Ask the growers first",
];

const ASK = {
  id: ASK_ID,
  shortId: "ask#9100",
  kind: "direction.decide",
  state: "suspended",
  title: TITLE,
  question:
    "The season report is due soon and either answer changes what it shows. " +
    "Records that are discarded cannot be rebuilt from the totals.",
  requestor: "minsky.native-subagent:invented-fixture",
  parentTaskId: "mt#7000",
  options: LABELS.map((label, i) => ({
    label,
    value: ["a", "b", "c"][i],
    description: "An invented consequence of this choice.",
  })),
  createdAt: new Date(Date.now() - 30 * 3_600_000).toISOString(),
  windowMissedCount: 0,
  metadata: {},
};

// ---------------------------------------------------------------------------
// Fixture server, one per check so request counts cannot mix
// ---------------------------------------------------------------------------

type Sent = { path: string; body: { payload?: { chosen?: string }; note?: string } };

function serve(dist: string, resolveStatus: number) {
  const sent: Sent[] = [];
  let accepted: Sent["body"] | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (request.method !== "GET" && request.method !== "HEAD") {
        sent.push({ path: pathname, body: (await request.json().catch(() => ({}))) as never });
        // Slow enough that a second tap on send lands while the first is out.
        await sleep(SETTLE_MS * 2);
        if (resolveStatus === 200) accepted = sent.at(-1)?.body;
        return resolveStatus === 200
          ? Response.json({ ok: true })
          : Response.json({ error: "Invented failure: store unavailable" }, { status: 503 });
      }
      if (pathname.startsWith("/api/")) {
        if (pathname === "/api/auth/status") {
          return Response.json({ gated: false, authenticated: true, enrollmentOpen: false });
        }
        if (pathname === "/api/projects") return Response.json({ projects: [] });
        if (pathname === "/api/asks") {
          const asks = accepted ? [] : [ASK];
          return Response.json({ asks, total: asks.length });
        }
        if (pathname === `/api/asks/${ASK_ID}`) {
          const ask = accepted
            ? { ...ASK, state: "closed", response: { responder: "operator", ...accepted } }
            : ASK;
          return Response.json({ ask });
        }
        if (pathname.startsWith("/api/entity-thread/")) {
          return Response.json({
            localId: `entity-thread:ask:${ASK_ID}`,
            entityType: "ask",
            entityId: ASK_ID,
            live: false,
            blocks: [],
          });
        }
        if (pathname === "/api/widgets") return Response.json([]);
        return Response.json({ state: "degraded", reason: "no fixture" });
      }
      const file = Bun.file(join(dist, pathname));
      if (pathname !== "/" && (await file.exists())) return new Response(file);
      return new Response(Bun.file(join(dist, "index.html")));
    },
  });
  return { server, sent };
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
  const profile = await mkdtemp(join(tmpdir(), "mt5804-chrome-"));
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
// Page helpers
// ---------------------------------------------------------------------------

type Method = "mouse" | "touch" | "keyboard";
type Target = "option1" | "option2" | "send" | "cancel" | "addNote";

/** In-page expression for each control. Options are matched on their label text. */
const FIND: Record<Target, string> = {
  option1: `[...document.querySelectorAll('input[type="radio"]')][0]`,
  option2: `[...document.querySelectorAll('input[type="radio"]')][1]`,
  addNote: `[...document.querySelectorAll("main button")].find((b) => b.textContent === "Add note")`,
  send: `[...document.querySelectorAll("main button")].find((b) => b.textContent.startsWith("Send: "))`,
  cancel: `[...document.querySelectorAll("main button")].find((b) => b.textContent === "Cancel")`,
};

const KEY_CODES = { Tab: 9, Enter: 13, Escape: 27, " ": 32, ArrowDown: 40 } as const;

async function key(ws: WebSocket, name: keyof typeof KEY_CODES): Promise<void> {
  const base = {
    key: name,
    code: name === " " ? "Space" : name,
    windowsVirtualKeyCode: KEY_CODES[name],
  };
  const text = name === "Enter" ? "\r" : name === " " ? " " : undefined;
  await cdp(ws, "Input.dispatchKeyEvent", { type: "keyDown", ...base, ...(text ? { text } : {}) });
  await cdp(ws, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

async function tabTo(ws: WebSocket, target: string): Promise<void> {
  for (let presses = 0; presses < 200; presses++) {
    if ((await evaluate(ws, `String(document.activeElement === ${target})`)) === "true") return;
    await key(ws, "Tab");
  }
  throw new Error(`Tab never reached ${target}`);
}

/** Scroll the control into view and return its centre, as a person would aim. */
async function centre(ws: WebSocket, target: Target): Promise<{ x: number; y: number }> {
  return JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const el = ${FIND[target]};
        el.scrollIntoView({ block: "nearest" });
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        if (hit !== el && !el.contains(hit)) throw new Error("covered");
        return JSON.stringify({ x, y });
      })()`
    )
  ) as { x: number; y: number };
}

async function press(ws: WebSocket, target: Target, method: Method): Promise<void> {
  if (method === "keyboard") {
    // Tab enters a radio group at one option and the arrows move within it.
    if (target === "option2") {
      await tabTo(ws, FIND.option1);
      await key(ws, "ArrowDown");
      return;
    }
    await tabTo(ws, FIND[target]);
    await key(ws, target === "option1" ? " " : "Enter");
    return;
  }
  const point = await centre(ws, target);
  if (method === "touch") {
    await cdp(ws, "Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await cdp(ws, "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    return;
  }
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp(ws, "Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  }
}

type State = {
  checked: number[];
  send: string | null;
  error: string | null;
  pastEdge: string[];
  together: boolean;
  /** Top and bottom of each of the three, for a failure message. */
  boxes: string;
};

async function read(ws: WebSocket): Promise<State> {
  return JSON.parse(
    await evaluate(
      ws,
      `(() => {
        const radios = [...document.querySelectorAll('input[type="radio"]')];
        const send = ${FIND.send};
        const main = document.querySelector("main");
        const pastEdge = [...main.querySelectorAll("*")]
          .filter((e) => {
            const r = e.getBoundingClientRect();
            return r.width > 1 && (r.right > innerWidth + 1 || r.left < -1);
          })
          .map((e) => e.tagName.toLowerCase() + " " + (e.textContent || "").slice(0, 30));
        if (main.scrollWidth > main.clientWidth + 1) pastEdge.push("main scrolls sideways");
        let together = false;
        let boxes = "";
        if (send) {
          send.scrollIntoView({ block: "nearest" });
          const question = [...main.querySelectorAll("p")].find((p) =>
            p.textContent.startsWith("Answering: ")
          );
          const chosen = radios.find((r) => r.checked);
          const three = [question, chosen?.closest("label"), send];
          boxes = three
            .map((e) => e && [e.getBoundingClientRect().top, e.getBoundingClientRect().bottom])
            .map((b) => (b ? b.map(Math.round).join("-") : "missing"))
            .join(" ") + " of " + innerHeight;
          together = three.every((e) => {
            if (!e) return false;
            const r = e.getBoundingClientRect();
            return r.top >= -1 && r.bottom <= innerHeight + 1;
          });
        }
        return JSON.stringify({
          checked: radios.flatMap((r, i) => (r.checked ? [i] : [])),
          send: send ? send.textContent : null,
          error: main.querySelector('[role="alert"]')?.textContent ?? null,
          pastEdge: pastEdge.slice(0, 4),
          together,
          boxes,
        });
      })()`
    )
  ) as State;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

type Surface = { name: "asks" | "ask"; path: string };
const SURFACES: Surface[] = [
  { name: "asks", path: "/asks" },
  { name: "ask", path: `/ask/${ASK_ID}` },
];

function expect(ok: boolean, what: string): void {
  if (!ok) throw new Error(what);
}

async function screenshot(ws: WebSocket, path: string): Promise<void> {
  const shot = await cdp(ws, "Page.captureScreenshot", { format: "png" });
  await Bun.write(path, Buffer.from(shot.data ?? "", "base64"));
}

async function withPage(
  cdpUrl: string,
  dist: string,
  surface: Surface,
  size: (typeof SIZES)[number],
  method: Method,
  resolveStatus: number,
  work: (ws: WebSocket, sent: Sent[]) => Promise<void>
): Promise<void> {
  const { server, sent } = serve(dist, resolveStatus);
  const tab = await openTab({
    cdpUrl,
    url: `http://127.0.0.1:${server.port}${surface.path}`,
    newTabTimeoutMs: 10_000,
  });
  try {
    await setViewport(tab.ws, size);
    if (method === "touch") {
      await cdp(tab.ws, "Emulation.setTouchEmulationEnabled", { enabled: true });
    }
    const ready = await pollUntil(
      tab.ws,
      `String(document.querySelectorAll('main input[type="radio"]').length === ${LABELS.length})`,
      (v) => v === "true",
      CHECK_TIMEOUT_MS / 2
    );
    expect(ready, "the options never appeared");
    await sleep(SETTLE_MS);
    await work(tab.ws, sent);
  } finally {
    await tab.close();
    await server.stop(true);
  }
}

async function journey(ws: WebSocket, sent: Sent[], method: Method): Promise<string> {
  const count = (n: number, when: string) =>
    expect(sent.length === n, `${sent.length} requests ${when}, expected ${n}`);
  let state = await read(ws);
  expect(state.send === null && state.checked.length === 0, "something chosen before any tap");
  expect(state.pastEdge.length === 0, `past the edge: ${state.pastEdge.join(", ")}`);

  await press(ws, "option1", method);
  if (method !== "keyboard")
    await press(ws, "option1", method); // a stray double tap
  else await key(ws, "Enter");
  await sleep(SETTLE_MS);
  count(0, "after one tap");
  state = await read(ws);
  expect(state.checked.join() === "0", "the tap did not choose the first option");
  expect(state.send !== null, "no send control");
  expect(state.together, `not on screen together: question, choice, send at ${state.boxes}`);
  expect(state.pastEdge.length === 0, `past the edge: ${state.pastEdge.join(", ")}`);

  await press(ws, "cancel", method);
  await sleep(SETTLE_MS);
  expect((await read(ws)).send === null, "Cancel left the send control");
  count(0, "after backing out");
  if (method === "keyboard") {
    await key(ws, " ");
    expect((await read(ws)).send !== null, "Space did not choose again");
    await key(ws, "Escape");
    await sleep(SETTLE_MS);
    expect((await read(ws)).send === null, "Escape left the send control");
    count(0, "after Escape");
  }

  await press(ws, "option2", method);
  state = await read(ws);
  expect(state.checked.join() === "1", `choice did not move: ${state.checked.join()}`);
  expect(state.send?.includes(LABELS[1] as string) ?? false, "send does not name the choice");
  count(0, "after changing the choice");
  await press(ws, "send", method);
  if (method !== "keyboard") await press(ws, "send", method).catch(() => undefined);
  else await key(ws, "Enter");
  await sleep(SETTLE_MS);
  count(1, "after send");
  expect(sent[0]?.path === `/api/asks/${ASK_ID}/resolve`, `sent to ${sent[0]?.path}`);
  expect(sent[0]?.body.payload?.chosen === "b", `sent ${JSON.stringify(sent[0]?.body)}`);
  return "0 after a tap, 0 after backing out, 1 after send (option b)";
}

const NOTE_LINES = ["Keep a backup for the audit.", "Confirm with the growers first."];
const NOTE = NOTE_LINES.join("\n");

async function addNote(ws: WebSocket, method: Method): Promise<void> {
  await press(ws, "addNote", method);
  expect(
    (await evaluate(ws, "document.activeElement?.tagName")) === "TEXTAREA",
    "note lacks focus"
  );
  await cdp(ws, "Input.insertText", { text: NOTE_LINES[0] });
  await key(ws, "Enter");
  await cdp(ws, "Input.insertText", { text: NOTE_LINES[1] });
  expect((await evaluate(ws, "document.activeElement.value")) === NOTE, "multiline note lost");
  expect((await read(ws)).pastEdge.length === 0, "note pushed content off screen");
}

async function noteJourney(ws: WebSocket, sent: Sent[], method: Method): Promise<string> {
  await press(ws, "option2", method);
  await addNote(ws, method);
  expect(sent.length === 0, "typed note sent an answer");
  await press(ws, "send", method);
  const completed = await pollUntil(
    ws,
    "String(document.querySelector('main input[type=\"radio\"]') === null)",
    (v) => v === "true",
    10_000
  );
  expect(completed && sent.length === 1, "note and choice did not settle together");
  const answer = sent[0]?.body;
  expect(
    answer?.payload?.chosen === "b" && answer.note === NOTE,
    "note replaced or lost the choice"
  );
  await cdp(ws, "Page.navigate", {
    url: `${await evaluate(ws, "location.origin")}/ask/${ASK_ID}`,
  });
  const restored = await pollUntil(
    ws,
    `String([...document.querySelectorAll('main p')].some((p) => p.textContent === ${JSON.stringify(NOTE)}))`,
    (v) => v === "true",
    10_000
  );
  expect(restored, "recorded note missing after reopening");
  expect(
    (await evaluate(
      ws,
      `String(sessionStorage.getItem('minsky:ask-answer-note:${ASK_ID}') === null)`
    )) === "true",
    "sent draft remains"
  );
  return "one choice and its note, both sent once and reopened";
}

async function failure(ws: WebSocket, sent: Sent[], method: Method): Promise<string> {
  await press(ws, "option2", method);
  await press(ws, "send", method);
  const failed = await pollUntil(
    ws,
    `String(document.querySelector('main [role="alert"]') !== null)`,
    (v) => v === "true",
    10_000
  );
  expect(failed, "no failure message");
  const state = await read(ws);
  expect(state.checked.join() === "1", "the choice was not kept");
  expect(state.send !== null, "nothing to try again with");
  expect(state.pastEdge.length === 0, `past the edge: ${state.pastEdge.join(", ")}`);
  expect(sent.length === 1, `${sent.length} requests after a failed send`);
  return "1 request, failure shown, choice kept";
}

async function shoot(ws: WebSocket, dir: string, prefix: string): Promise<void> {
  await screenshot(ws, join(dir, `${prefix}-nothing-chosen.png`));
  await press(ws, "option2", "mouse");
  await evaluate(ws, `String(${FIND.cancel}.scrollIntoView({ block: "nearest" }))`);
  await evaluate(ws, `String(document.activeElement?.blur())`);
  await sleep(SETTLE_MS);
  await screenshot(ws, join(dir, `${prefix}-one-chosen.png`));
  await addNote(ws, "mouse");
  await evaluate(ws, `String(${FIND.cancel}.scrollIntoView({ block: "nearest" }))`);
  await sleep(SETTLE_MS);
  await screenshot(ws, join(dir, `${prefix}-with-note.png`));
  await press(ws, "send", "mouse");
  await pollUntil(
    ws,
    `String(document.querySelector('main [role="alert"]') !== null)`,
    (v) => v === "true",
    10_000
  );
  await evaluate(
    ws,
    `String(document.querySelector('main [role="alert"]').scrollIntoView({ block: "nearest" }))`
  );
  await evaluate(ws, `String(document.activeElement?.blur())`);
  await sleep(SETTLE_MS);
  await screenshot(ws, join(dir, `${prefix}-failed-send.png`));
}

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
const browser = await launchChrome(chrome);
let failures = 0;
try {
  const checks: { name: string; run: () => Promise<string> }[] = [];
  for (const surface of SURFACES) {
    for (const size of SIZES) {
      for (const method of ["mouse", "touch", "keyboard"] as const) {
        for (const [kind, status, work] of [
          ["send", 200, journey],
          ["note", 200, noteJourney],
          ["failure", 503, failure],
        ] as const) {
          checks.push({
            name: `${surface.name.padEnd(5)}${String(size.width).padStart(5)}px ${method.padEnd(9)}${kind.padEnd(8)}`,
            run: async () => {
              let detail = "";
              await withPage(
                browser.cdpUrl,
                dist,
                surface,
                size,
                method,
                status,
                async (ws, sent) => {
                  detail = await work(ws, sent, method);
                }
              );
              return detail;
            },
          });
        }
      }
      if (shots && SHOT_WIDTHS.includes(size.width)) {
        checks.push({
          name: `${surface.name.padEnd(5)}${String(size.width).padStart(5)}px pictures`,
          run: async () => {
            await withPage(browser.cdpUrl, dist, surface, size, "mouse", 503, (ws) =>
              shoot(ws, shots, `${surface.name}-${size.width}`)
            );
            return "written";
          },
        });
      }
    }
  }
  // A few tabs at a time: all at once starves them of CPU and they time out.
  const PARALLEL = 6;
  for (let i = 0; i < checks.length; i += PARALLEL) {
    const lines = await Promise.all(
      checks.slice(i, i + PARALLEL).map(async (check) => {
        try {
          return `ok   ${check.name} ${await within(check.name, check.run())}`;
        } catch (error) {
          failures += 1;
          return `FAIL ${check.name} ${error instanceof Error ? error.message : String(error)}`;
        }
      })
    );
    process.stdout.write(`${lines.join("\n")}\n`);
  }
} finally {
  await browser.stop();
}
process.stdout.write(failures === 0 ? "PASS\n" : `${failures} failure(s)\n`);
process.exit(failures === 0 ? 0 : 1);
