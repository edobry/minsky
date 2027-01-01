#!/usr/bin/env bun
/**
 * Run bun run cockpit:build, then bun scripts/verify-home-overview.ts.
 * Each run prints a fresh private directory with one full PNG per scene and width.
 * Set CHROME_PATH to a Chromium binary if no cached headless shell is available.
 * A private profile and CDP interception keep this off the operator's Cockpit.
 * Only the built web files and invented reads are served. No listener for app traffic.
 */
import { captureHome } from "./lib/home-overview-screens";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { cdp, cdpSend, openTab, evaluate, sleep } from "./lib/cdp-tab";
import {
  askId,
  cases,
  fixture,
  now,
  project,
  reviewTitle,
  staleId,
  staleTitle,
  type Scenario,
} from "./lib/home-overview-fixture";

const dist = join(import.meta.dir, "../src/cockpit/web/dist");
const origin = "https://home-check.invalid";
const storageKey = "cockpit.project.v1";
const sizes = [
  [390, 844],
  [1440, 900],
] as const;
const check = (condition: unknown, reason: string) => {
  if (!condition) throw new Error(reason);
};
async function browserPath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const root = join(homedir(), "Library/Caches/ms-playwright");
  const glob = new Bun.Glob("chromium_headless_shell-*/*/chrome-headless-shell");
  const binaries: string[] = [];
  for await (const path of glob.scan({ cwd: root })) binaries.push(join(root, path));
  const binary = binaries.sort().at(-1);
  if (!binary) throw new Error("Set CHROME_PATH to a local Chromium binary");
  return binary;
}

type RequestInfo = { url: string; method: string };
async function reply(scene: Scenario, request: RequestInfo) {
  const url = new URL(request.url),
    path = url.pathname;
  check(url.origin === origin && request.method === "GET", "outside request or mutation");
  if (path.startsWith("/api/")) {
    const res = fixture(scene, url);
    if (!res) throw new Error("unmatched fixture path");
    return res;
  }
  check(
    path === "/" || /^\/(assets|fonts)\/[a-zA-Z0-9_./-]+$/.test(path) || path === "/favicon.svg",
    "unexpected resource"
  );
  const file = Bun.file(join(dist, path === "/" ? "/index.html" : path));
  if (!(await file.exists())) throw new Error("missing local asset");
  return new Response(file, {
    headers: {
      "Content-Type": file.type,
      "Content-Security-Policy":
        "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; form-action 'none'; object-src 'none'; base-uri 'none'",
    },
  });
}

function intercept(ws: WebSocket, scene: Scenario) {
  const errors: string[] = [];
  const pending = new Set<Promise<void>>();
  async function fulfill(requestId: string, request: RequestInfo) {
    try {
      const response = await reply(scene, request);
      const body = Buffer.from(await response.arrayBuffer()).toString("base64");
      const responseHeaders = Array.from(response.headers, ([name, value]) => ({ name, value }));
      cdpSend(ws, "Fetch.fulfillRequest", {
        requestId,
        responseCode: response.status,
        body,
        responseHeaders,
      });
    } catch (error) {
      errors.push(error instanceof Error ? error.message : "fixture failed");
      if (ws.readyState === WebSocket.OPEN)
        cdpSend(ws, "Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    }
  }
  function handle(event: MessageEvent) {
    const message = JSON.parse(String(event.data));
    if (message.method !== "Fetch.requestPaused") return;
    const job = fulfill(message.params.requestId, message.params.request);
    pending.add(job);
    void job.finally(() => pending.delete(job));
  }
  ws.addEventListener("message", handle);
  return async () => {
    ws.removeEventListener("message", handle);
    await Promise.all(pending);
    check(!errors.length, errors.join(", "));
  };
}

async function read<T>(ws: WebSocket, expr: string): Promise<T> {
  return JSON.parse(await evaluate(ws, `JSON.stringify(${expr})`)) as T;
}
async function until(ws: WebSocket, expr: string, label: string) {
  for (let i = 0; i < 140; i++) {
    if (await read<boolean>(ws, expr)) return;
    await sleep(50);
  }
  throw new Error(`Did not observe ${label}`);
}
const settled = async (ws: WebSocket) =>
  evaluate(
    ws,
    "document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r('ok')))))"
  );
const ready = `(()=>{const root=document.querySelector("main");
 return !!root && ["Needs you","Fleet","Main goals","Substrate health"].every(name=>root.querySelector('[aria-label="'+name+'"]')) &&
 !!root.querySelector('[data-testid^="calm-link-"]') && !/Loading|Checking…|Fetching/.test(root.innerText);
})()`;
interface Geometry {
  overflow: number;
  clipped: string[];
  overlaps: string[][];
  left: [number, number, number, number];
  right: [number, number, number, number];
  rows: { to: string; height: number }[];
  decisions: { to: string; height: number }[];
  agents: string;
  asks: string;
  marks: number;
  health: string;
  alternatives: string[];
}
const measure = `(() => {
 const page=document.querySelector('main')
 const band=n=>page.querySelector('[aria-label="'+n+'"]')
 const left=band('Needs you'),right=band('Fleet')
 const texts=[]
 const clipped=[],overlaps=[]
 const walk=document.createTreeWalker(page,NodeFilter.SHOW_TEXT)
 for(let t=walk.nextNode();t;t=walk.nextNode()){
  const p=t.parentElement
  if(!p||!t.textContent.trim()||p.closest('svg,script,style,.sr-only,[hidden]')||getComputedStyle(p).visibility!=='visible')continue
  const r=new Range()
  r.selectNodeContents(t)
  for(const a of r.getClientRects()){
   if(a.width<=1||a.height<=1)continue
   const label=t.textContent.trim().slice(0,50)
   if(a.left<-1||a.right>innerWidth+1)clipped.push(label)
   for(let n=p;n&&n!==page;n=n.parentElement){
    const s=getComputedStyle(n),b=n.getBoundingClientRect()
    if(/hidden|clip/.test(s.overflowX)&&(a.left+1<b.left||a.right>b.right+1)||/hidden|clip/.test(s.overflowY)&&(a.top+2<b.top||a.bottom>b.bottom+2)){clipped.push(label);break}
   }
   for(const b of texts)if(Math.min(a.right,b.r.right)-Math.max(a.left,b.r.left)>1.5&&Math.min(a.bottom,b.r.bottom)-Math.max(a.top,b.r.top)>2)overlaps.push([b.label,label])
   texts.push({r:a,label})
  }
 }
 const links=e=>[...e.querySelectorAll('a')].map(l=>({to:l.getAttribute('href'),name:l.innerText.replace(/\\s+/g,' ').trim(),height:l.getBoundingClientRect().height}))
 const rect=e=>{const b=e.getBoundingClientRect();return [b.left,b.top,b.right,b.bottom]}
 return {overflow:document.documentElement.scrollWidth-innerWidth,clipped,overlaps,decisions:links(left),rows:links(right),left:rect(left),right:rect(right),agents:right.innerText,asks:left.innerText,health:band("Substrate health").innerText,marks:right.querySelectorAll('svg[role=img] line').length,alternatives:[...right.querySelectorAll('[role=img]')].map(x=>x.getAttribute("aria-label"))}
})()`;
function validate(view: Geometry, scene: Scenario, mobile: boolean) {
  const {
    left,
    right,
    clipped,
    overlaps,
    overflow,
    rows,
    decisions,
    agents,
    asks,
    marks,
    alternatives,
  } = view;
  check(
    !clipped.length && !overlaps.length && overflow <= 0,
    `clipping, overlap or overflow: ${JSON.stringify({ clipped, overlaps, overflow })}`
  );
  check(
    mobile ? left[3] <= right[1] + 1 : left[2] <= right[0] && Math.abs(left[1] - right[1]) <= 1,
    "unexpected column order"
  );
  check(
    [...rows, ...decisions].every(
      (link) => !/^\/(ask\/|asks\?|agents\/)/.test(link.to) || link.height >= 44
    ),
    "short touch target"
  );
  if (scene === "busy") {
    check(
      decisions.filter((x) => x.to.startsWith("/ask/")).length === 3 &&
        asks.includes("overdue") &&
        asks.includes("left"),
      "decision details"
    );
    check(
      agents.includes("Workspaces") &&
        agents.includes("2 events · 4m ago") &&
        marks === 3 &&
        alternatives.some((x) => x.includes("45 minutes ago") && x.includes("4 minutes ago")),
      "event timing"
    );
  }
  if (scene === "stale") {
    check(
      agents.includes(staleTitle) &&
        !agents.includes("Old stock") &&
        asks.includes("No pending Asks"),
      "stale window"
    );
  }
  if (scene === "project") {
    check(asks.includes("1 pending in other projects"), "scope");
    check(
      marks === 0 &&
        agents.includes("Partial history") &&
        alternatives.some((x) => /partial.*no matching events/i.test(x)),
      "incomplete project history"
    );
  }
  if (scene === "missing")
    check(
      agents.includes("unavailable") &&
        !asks.includes("No pending Asks") &&
        view.health.includes("Unavailable"),
      "missing data"
    );
  if (scene === "no-history")
    check(
      agents.includes("Activity unavailable") && marks === 0 && agents.includes("Time unknown"),
      "missing history"
    );
  if (scene === "empty") check(agents.includes("No recent workspace activity"), "empty fleet");
  if (scene === "grouped")
    check(
      decisions.filter((x) => x.to.startsWith("/asks?")).length === 3 && asks.includes("4 overdue"),
      "grouping"
    );
}

const destinations: Partial<Record<Scenario, { to: string; title?: string }>> = {
  busy: { to: `/ask/${askId}`, title: reviewTitle },
  long: { to: `/agents/${staleId}`, title: staleTitle },
  stale: { to: `/agents/${staleId}`, title: staleTitle },
  grouped: { to: "/asks?asks_f_kind=stuck.unblock" },
  project: { to: "/asks" },
  quiet: { to: "/agents" },
};

async function activate(ws: WebSocket, scene: Scenario, mobile: boolean) {
  const dest = destinations[scene];
  if (!dest) return;
  const selector =
    scene === "project"
      ? 'main [data-testid="needs-you-elsewhere"]'
      : scene === "long"
        ? `main [aria-label="Needs you"] a[href="${dest.to}"]`
        : `main a[href="${dest.to}"]`;
  const element = `document.querySelector(${JSON.stringify(selector)})`;
  check(
    await read(ws, `${element}?.getAttribute('href')===${JSON.stringify(dest.to)}`),
    "missing route"
  );
  if (mobile) {
    const [x, y] = await read<[number, number]>(
      ws,
      `(()=>{
   const a=${element};a.scrollIntoView({block:'center',behavior:'instant'});
   const r=a.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`
    );
    await settled(ws);
    await cdp(ws, "Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await cdp(ws, "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } else {
    async function key(name: string, code: number) {
      for (const type of ["keyDown", "keyUp"])
        await cdp(ws, "Input.dispatchKeyEvent", {
          type,
          key: name,
          code: name,
          windowsVirtualKeyCode: code,
          nativeVirtualKeyCode: code,
        });
    }
    let found = false;
    for (let i = 0; i < 110 && !found; i++) {
      await key("Tab", 9);
      found = await read<boolean>(ws, `document.activeElement===${element}`);
    }
    check(found, "tab order");
    await key("Enter", 13);
  }
  await until(ws, `location.pathname+location.search===${JSON.stringify(dest.to)}`, "destination");
  if (dest.title)
    await until(
      ws,
      `!!document.querySelector('main')?.innerText.includes(${JSON.stringify(dest.title)})`,
      "detail title"
    );
  if (scene === "project")
    await until(
      ws,
      `localStorage.getItem(${JSON.stringify(storageKey)})===null`,
      "cleared project"
    );
}

async function inspect(
  cdpUrl: string,
  scene: Scenario,
  width: number,
  height: number,
  folder: string
) {
  const tab = await openTab({ cdpUrl, url: "about:blank" });
  const ws = tab.ws,
    mobile = width < 700;
  const finish = intercept(ws, scene);
  try {
    await cdp(ws, "Page.enable");
    await cdp(ws, "Network.enable");
    await cdp(ws, "Network.setCacheDisabled", { cacheDisabled: true });
    await cdp(ws, "Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    await cdp(ws, "Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile,
    });
    await cdp(ws, "Emulation.setTouchEmulationEnabled", { enabled: mobile });
    await cdp(ws, "Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "dark" },
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    });
    // A newly created profile, a reserved invalid origin and no live app state.
    const source = `if(location.origin===${JSON.stringify(origin)}){
    Date.now=()=>${now};localStorage.clear();
    if(${scene === "project"})localStorage.setItem("${storageKey}","${project}");
  }`;
    await cdp(ws, "Page.addScriptToEvaluateOnNewDocument", { source });
    await cdp(ws, "Page.navigate", { url: `${origin}/` });
    await until(ws, ready, "complete Home");
    await settled(ws);
    if (scene === "long") {
      const disclosure = "document.querySelector(\"main [aria-label='Needs you'] details\")";
      check(
        await read<boolean>(ws, `${disclosure}.querySelector("p").getClientRects().length === 0`),
        "collapsed instructions occupy no space"
      );
      check(
        await read<boolean>(
          ws,
          `(${disclosure}.querySelector("summary").click(), ${disclosure}.open)`
        ),
        "instructions open"
      );
      await settled(ws);
      const open = await read<Geometry>(ws, measure);
      check(
        open.asks.includes("Compare the quantities in the parent workspace before replying."),
        "complete final instruction"
      );
      validate(open, scene, mobile);
      check(
        !(await read<boolean>(
          ws,
          `(${disclosure}.querySelector("summary").click(), ${disclosure}.open)`
        )),
        "instructions close"
      );
      await settled(ws);
    }
    validate(await read<Geometry>(ws, measure), scene, mobile);
    await captureHome(ws, folder, scene, width, height, settled);
    await activate(ws, scene, mobile);
  } finally {
    try {
      await tab.close();
    } finally {
      await finish();
    }
  }
}

async function verify() {
  const binary = await browserPath();
  check(await Bun.file(join(dist, "index.html")).exists(), "Run bun run cockpit:build first");
  const folder = await mkdtemp(join(tmpdir(), "home-screens-"));
  console.log("Full screens", folder);
  const profile = await mkdtemp(join(tmpdir(), "verify-home-"));
  try {
    const browser = Bun.spawn(
      [
        binary,
        `--user-data-dir=${profile}`,
        "--remote-debugging-port=0",
        "--disable-background-networking",
        "--disable-sync",
        "--disable-extensions",
        "--no-first-run",
        "--host-resolver-rules=MAP * ~NOTFOUND",
        "--hide-scrollbars",
        "--headless",
        "about:blank",
      ],
      { stderr: "inherit" }
    );
    const guard = setTimeout(() => browser.kill(), 180_000);
    try {
      const file = Bun.file(join(profile, "DevToolsActivePort"));
      for (let i = 0; i < 200 && !(await file.exists()) && browser.exitCode === null; i++)
        await sleep(50);
      const port = Number((await file.text()).split("\n")[0]);
      check(Number.isInteger(port) && port > 0 && port <= 65535, "invalid local debugging port");
      for (const scene of cases)
        for (const [width, height] of sizes) {
          console.log("Checking", scene, width, height);
          await inspect(`http://127.0.0.1:${port}`, scene, width, height, folder);
        }
    } finally {
      clearTimeout(guard);
      if (browser.exitCode === null) browser.kill();
      await browser.exited;
    }
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
  console.log("Verified", cases.length * sizes.length, "Home views");
}

await verify();
