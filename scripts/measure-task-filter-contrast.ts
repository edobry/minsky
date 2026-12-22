#!/usr/bin/env bun
/**
 * Measure the /tasks status filter pills in a real browser (mt#5660).
 *
 * happy-dom does not resolve the theme's colors, so contrast has to be read
 * from a browser. This serves a BUILT web bundle with invented task data on a
 * spare port, starts its own headless Chrome on a throwaway profile, and
 * reports each pill's WCAG contrast ratio with alpha and ancestor opacity
 * composited. It never talks to a running cockpit, so no real task data is
 * read or pictured.
 *
 * Usage:
 *   bun run cockpit:build --outDir <dir> --emptyOutDir
 *   CHROME_PATH=<chrome-headless-shell> \
 *     bun scripts/measure-task-filter-contrast.ts <dir> [picture-dir] [label]
 *
 * Exits 0 when every measured label reaches 4.5:1, the selection invariants
 * hold and the keyboard and zero-results checks pass, 1 otherwise, and 0 with a SKIP line when
 * CHROME_PATH is unset.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join, normalize } from "path";
import { cdp, evaluate, openTab, pollUntil, setViewport, sleep } from "./lib/cdp-tab";

const STATUSES = [
  "TODO",
  "PLANNING",
  "READY",
  "IN-PROGRESS",
  "IN-REVIEW",
  "DONE",
  "BLOCKED",
  "CLOSED",
];
const WIDTHS = [390, 1440];
const MINIMUM_RATIO = 4.5;
const CHECK_TIMEOUT_MS = 60_000;
/** Time for a toggle's re-render (and any color transition) to finish. */
const SETTLE_MS = 350;

/** Invented rows. No BLOCKED task, so selecting BLOCKED gives zero results. */
const TASKS = STATUSES.filter((s) => s !== "BLOCKED").map((status, i) => ({
  id: `mt#${101 + i}`,
  title: `Sample task ${i + 1}: invented fixture`,
  status,
  kind: "implementation",
  tags: [],
  parentId: null,
  project: null,
}));

const [distDir, pictureDir, label = "run"] = process.argv.slice(2);
const chromePath = process.env.CHROME_PATH;

interface Pill {
  status: string;
  pressed: boolean;
  ratio: number;
  fontSize: string;
  hasCheck: boolean;
  width: number;
  transition: string;
}

function serveBundle(dir: string) {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/api/widget/task-list/data") {
        return Response.json({ state: "ok", payload: { tasks: TASKS } });
      }
      if (pathname === "/api/projects") return Response.json({ projects: [] });
      if (pathname === "/api/auth/status") return Response.json({ gated: false });
      if (pathname.startsWith("/api/")) return new Response("not stubbed", { status: 404 });
      const file = join(dir, normalize(pathname));
      const isAsset = pathname !== "/" && existsSync(file);
      return new Response(Bun.file(isAsset ? file : join(dir, "index.html")));
    },
  });
}

async function startChrome(executable: string) {
  const profile = mkdtempSync(join(tmpdir(), "mt5660-chrome-"));
  const chrome = Bun.spawn(
    [executable, "--headless", "--remote-debugging-port=0", `--user-data-dir=${profile}`],
    { stdout: "ignore", stderr: "ignore" }
  );
  const stop = async () => {
    chrome.kill();
    await chrome.exited;
    rmSync(profile, { recursive: true, force: true });
  };
  const portFile = join(profile, "DevToolsActivePort");
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (existsSync(portFile)) {
      const port = String(readFileSync(portFile, "utf-8")).split("\n")[0];
      if (port) return { cdpUrl: `http://127.0.0.1:${port}`, stop };
    }
    await sleep(100);
  }
  await stop();
  throw new Error("Chrome did not report a debugging port within 20s");
}

/**
 * In-page measurement. Every color is painted on a 1px canvas over black and
 * over white, which recovers its sRGB value and alpha from any CSS color
 * syntax (the theme computes to oklch). Opacity is applied as the group
 * opacity it is: the element's finished pixels are mixed with what is behind it.
 */
const MEASURE = `(() => {
  const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 })
    .getContext("2d", { willReadFrequently: true });
  const paint = (under, color) => {
    ctx.fillStyle = under; ctx.fillRect(0, 0, 1, 1);
    ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
  };
  const rgba = (color) => {
    const k = paint("#000", color), w = paint("#fff", color);
    const a = 1 - (w[0] - k[0]) / 255;
    return { c: k.map((v) => (a > 0 ? v / a : 0)), a };
  };
  const over = (top, under) => under.map((u, i) => top.c[i] * top.a + u * (1 - top.a));
  const lum = (rgb) => {
    const [r, g, b] = rgb.map((v) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  return JSON.stringify([...document.querySelectorAll('button[aria-label^="Filter by "]')].map((el) => {
    const chain = [];
    for (let n = el; n; n = n.parentElement) chain.unshift(n);
    const render = (i, backdrop, withText) => {
      const style = getComputedStyle(chain[i]);
      let px = over(rgba(style.backgroundColor), backdrop);
      if (i < chain.length - 1) px = render(i + 1, px, withText);
      else if (withText) px = over(rgba(style.color), px);
      const o = Number(style.opacity);
      return px.map((v, j) => v * o + backdrop[j] * (1 - o));
    };
    const canvasColor = [255, 255, 255];
    const a = lum(render(0, canvasColor, true)), b = lum(render(0, canvasColor, false));
    return {
      status: el.getAttribute("aria-label").replace("Filter by ", ""),
      pressed: el.getAttribute("aria-pressed") === "true",
      ratio: Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100,
      fontSize: getComputedStyle(el).fontSize,
      hasCheck: el.querySelector("svg") !== null,
      width: Math.round(el.getBoundingClientRect().width * 10) / 10,
      transition: getComputedStyle(el).transitionDuration,
    };
  }));
})()`;

type Tab = Awaited<ReturnType<typeof openTab>>;

const pillSelector = (status: string) => `button[aria-label="Filter by ${status}"]`;

/** Wait until all pills are present; a first DONE/CLOSED selection refetches and remounts them. */
async function ready(tab: Tab) {
  const ok = await pollUntil(
    tab.ws,
    `String(document.querySelectorAll('button[aria-label^="Filter by "]').length)`,
    (v) => v === String(STATUSES.length),
    15_000
  );
  if (!ok) {
    const text = await evaluate(
      tab.ws,
      'location.pathname + " | " + document.body.innerText.slice(0, 600)'
    );
    throw new Error(`status pills did not render: ${text}`);
  }
  await sleep(SETTLE_MS);
}

async function measure(tab: Tab): Promise<Pill[]> {
  return JSON.parse(await evaluate(tab.ws, MEASURE));
}

async function center(tab: Tab, selector: string) {
  return JSON.parse(
    await evaluate(
      tab.ws,
      `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()`
    )
  ) as { x: number; y: number };
}

/** A real mouse click, then the pointer is parked so no pill is measured hovered. */
async function click(tab: Tab, selector: string) {
  const { x, y } = await center(tab, selector);
  const base = { x, y, button: "left", clickCount: 1 };
  await cdp(tab.ws, "Input.dispatchMouseEvent", { type: "mousePressed", ...base });
  await cdp(tab.ws, "Input.dispatchMouseEvent", { type: "mouseReleased", ...base });
  await cdp(tab.ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  await ready(tab);
}

async function press(tab: Tab, key: "Tab" | "Enter" | " ") {
  const info = {
    Tab: { code: "Tab", windowsVirtualKeyCode: 9 },
    Enter: { code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
    " ": { code: "Space", windowsVirtualKeyCode: 32, text: " " },
  }[key];
  await cdp(tab.ws, "Input.dispatchKeyEvent", { type: "keyDown", key, ...info });
  await cdp(tab.ws, "Input.dispatchKeyEvent", { type: "keyUp", key, ...info });
}

async function picture(tab: Tab, name: string) {
  if (!pictureDir) return;
  const shot = await cdp(tab.ws, "Page.captureScreenshot", { format: "png" });
  writeFileSync(join(pictureDir, `${label}-${name}.png`), Buffer.from(shot.data ?? "", "base64"));
}

/** Tab to a pill, toggle it with Space and Enter, and read the focus outline and results. */
async function keyboardCheck(tab: Tab, width: number) {
  const focusedPill = `document.activeElement?.getAttribute("aria-label") ?? ""`;
  let focused = "";
  for (let i = 0; i < 80 && focused !== "Filter by BLOCKED"; i++) {
    await press(tab, "Tab");
    focused = await evaluate(tab.ws, focusedPill);
  }
  const state = () =>
    evaluate(
      tab.ws,
      `(() => { const el = document.activeElement, s = getComputedStyle(el);
        return JSON.stringify({
          focused: el.getAttribute("aria-label"),
          pressed: el.getAttribute("aria-pressed"),
          focusVisible: el.matches(":focus-visible"),
          outline: s.outlineStyle + " " + s.outlineWidth,
          zeroResults: document.body.innerText.includes("No tasks match these filters"),
        }); })()`
    ).then((v) => JSON.parse(v));
  const before = await state();
  await press(tab, " ");
  await sleep(SETTLE_MS);
  const afterSpace = await state();
  await picture(tab, `${width}-keyboard-focus-zero-results`);
  await press(tab, "Enter");
  await sleep(SETTLE_MS);
  const afterEnter = await state();
  const pass =
    before.focused === "Filter by BLOCKED" &&
    before.focusVisible &&
    !before.outline.startsWith("none") &&
    afterSpace.pressed === "true" &&
    afterSpace.zeroResults &&
    afterEnter.pressed === "false" &&
    !afterEnter.zeroResults;
  return { pass, before, afterSpace, afterEnter };
}

async function checkWidth(cdpUrl: string, url: string, width: number) {
  const tab = await openTab({ cdpUrl, url, newTabTimeoutMs: 10_000 });
  try {
    await setViewport(tab.ws, { width, height: 620 });
    await ready(tab);
    const states: Record<string, Pill[]> = {};

    states["none"] = await measure(tab);
    await picture(tab, `${width}-none`);

    for (const status of STATUSES) {
      await click(tab, pillSelector(status));
      states[`one:${status}`] = await measure(tab);
      if (status === "IN-REVIEW") await picture(tab, `${width}-one`);
      await click(tab, pillSelector(status));
    }

    for (const status of ["TODO", "IN-PROGRESS", "CLOSED"]) await click(tab, pillSelector(status));
    states["several"] = await measure(tab);
    await picture(tab, `${width}-several`);

    for (const status of STATUSES.filter((s) => !["TODO", "IN-PROGRESS", "CLOSED"].includes(s))) {
      await click(tab, pillSelector(status));
    }
    states["all eight"] = await measure(tab);

    await evaluate(
      tab.ws,
      `[...document.querySelectorAll("button")].find((b) => b.textContent === "Clear filters").click()`
    );
    await ready(tab);
    states["cleared"] = await measure(tab);

    return { width, states, keyboard: await keyboardCheck(tab, width) };
  } finally {
    await tab.close();
  }
}

function withTimeLimit<T>(name: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${name} exceeded its time limit`)),
      CHECK_TIMEOUT_MS
    );
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** Lowest ratio per status, split by whether the pill itself was pressed. */
function summarize(states: Record<string, Pill[]>) {
  const groups: Record<string, (name: string, pill: Pill) => boolean> = {
    "nothing selected": (name) => name === "none",
    "another selected": (name, p) => name !== "none" && name !== "cleared" && !p.pressed,
    selected: (_, p) => p.pressed,
    "after clearing": (name) => name === "cleared",
  };
  return STATUSES.map((status) => {
    const row: Record<string, string | number> = { status };
    for (const [group, matches] of Object.entries(groups)) {
      const ratios = Object.entries(states).flatMap(([name, pills]) =>
        pills.filter((p) => p.status === status && matches(name, p)).map((p) => p.ratio)
      );
      row[group] = ratios.length ? Math.min(...ratios) : "n/a";
    }
    return row;
  });
}

async function main(dir: string, executable: string): Promise<number> {
  if (pictureDir) mkdirSync(pictureDir, { recursive: true });
  const server = serveBundle(dir);
  let chrome: Awaited<ReturnType<typeof startChrome>> | undefined;
  try {
    chrome = await startChrome(executable);
    const url = `http://127.0.0.1:${server.port}/tasks`;
    const { cdpUrl } = chrome;
    const results = await Promise.all(
      WIDTHS.map((w) => withTimeLimit(`width ${w}`, checkWidth(cdpUrl, url, w)))
    );

    let failed = false;
    for (const { width, states, keyboard } of results) {
      const all = Object.values(states).flat();
      const low = all.filter((p) => p.ratio < MINIMUM_RATIO);
      console.log(`\n## ${label}, ${width}px: lowest contrast ratio per status`);
      console.table(summarize(states));
      console.log(`labels measured: ${all.length}, below ${MINIMUM_RATIO}:1: ${low.length}`);
      const widthsByStatus = STATUSES.map(
        (s) => new Set(all.filter((p) => p.status === s).map((p) => p.width))
      );
      const invariants = {
        "labels are 12px": all.every((p) => p.fontSize === "12px"),
        "check mark matches pressed on every pill": all.every((p) => p.hasCheck === p.pressed),
        "pill widths unchanged by selection": widthsByStatus.every((set) => set.size === 1),
        "no color transition": all.every((p) => p.transition === "0s"),
      };
      for (const [name, held] of Object.entries(invariants)) console.log(`${name}: ${held}`);
      console.log(`keyboard and zero results: ${JSON.stringify(keyboard)}`);
      if (low.length > 0 || !keyboard.pass || Object.values(invariants).includes(false)) {
        failed = true;
      }
    }
    console.log(`\n${failed ? "FAIL" : "PASS"}`);
    return failed ? 1 : 0;
  } finally {
    await chrome?.stop();
    server.stop(true);
  }
}

if (!chromePath || !distDir) {
  console.log("SKIP: set CHROME_PATH and pass a built web bundle directory");
  process.exit(0);
}
process.exit(await main(distDir, chromePath));
