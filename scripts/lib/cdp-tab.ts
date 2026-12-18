/**
 * Chrome DevTools Protocol plumbing shared by the browser-driving
 * `scripts/verify-*.ts` and `scripts/measure-*.ts` scripts.
 *
 * Each of those scripts used to carry a private copy of this code, written by
 * copying the last sibling. A copied helper carries its defects forward and
 * does not receive later fixes: the focus-emulation call in {@link openTab},
 * which took one script's failure rate from ~40% to 0/20, had to be pasted
 * into three files by hand and was missing from the next script written.
 * Putting the tab setup here means a new script gets it by calling
 * `openTab`, not by remembering to copy it.
 *
 * Every browser-driving script in `scripts/` now goes through this module
 * (mt#5354). A few keep a thin local wrapper where they need different
 * behavior: `verify-cockpit-navigation-latency.ts` keeps its 45s per-command
 * timeout, and `verify-protection-surface.ts` and `capture-memories-render.ts`
 * keep an `evaluate` that returns non-string values. Each wrapper still sends
 * through `cdp` here, so a fix to the socket or the tab setup reaches them.
 *
 * Reachability (is a cockpit / CDP endpoint there at all?) is a separate
 * concern, owned by `./verify-preflight`. Call `preflightCockpit` first, then
 * `openTab`.
 */

/** The subset of a WebSocket the protocol helpers use, so they can be tested with a stand-in. */
export type CdpSocket = Pick<WebSocket, "send" | "addEventListener" | "removeEventListener">;

/**
 * The result fields the scripts read: `Runtime.evaluate`'s `result` and
 * `exceptionDetails`, and `Page.captureScreenshot`'s base64 `data`.
 */
export type CdpResult = {
  result?: { value?: string };
  exceptionDetails?: unknown;
  data?: string;
};

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_SOCKET_OPEN_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 200;

// One counter for every command this process sends, awaited or not. `cdp` and
// `cdpSend` must draw from the same sequence: a fire-and-forget command that
// reused an id an awaited command is waiting on would resolve the wrong call.
let msgId = 0;

/** Send a CDP command and resolve with its result, or reject on a protocol error or timeout. */
export function cdp(
  ws: CdpSocket,
  method: string,
  params: Record<string, unknown> = {},
  options: { timeoutMs?: number } = {}
): Promise<CdpResult> {
  const id = ++msgId;
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      ws.removeEventListener("message", onMsg);
      reject(new Error(`CDP ${method} timed out`));
    }, timeoutMs);
    function onMsg(ev: MessageEvent) {
      const m = JSON.parse(String(ev.data));
      if (m.id !== id || settled) return;
      settled = true;
      clearTimeout(timer);
      ws.removeEventListener("message", onMsg);
      if (m.error) reject(new Error(JSON.stringify(m.error)));
      else resolve(m.result);
    }
    ws.addEventListener("message", onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

/**
 * Send a CDP command WITHOUT awaiting its acknowledgement.
 *
 * For input streams that must reach a realistic rate, where waiting for each
 * ack would cap the rate at one round-trip per event. Order is preserved
 * because a WebSocket delivers in order; per-command error reporting is given
 * up, so use it only for commands whose failure shows up some other way.
 */
export function cdpSend(ws: CdpSocket, method: string, params: Record<string, unknown>): void {
  ws.send(JSON.stringify({ id: ++msgId, method, params }));
}

/** Evaluate an expression in the page and return its value as a string. Throws on a page exception. */
export async function evaluate(ws: CdpSocket, expression: string): Promise<string> {
  const r = await cdp(ws, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
  return r.result?.value ?? "";
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll an in-page condition from OUTSIDE the page, one `Runtime.evaluate` per
 * attempt, until `predicate` accepts the value or `timeoutMs` passes.
 *
 * Deliberately not an in-page loop: an in-page loop stays bound to the
 * document that existed when it started, which for a freshly opened tab is
 * still the pre-navigation one (mem#1097). An evaluation that throws counts as
 * "not yet", because that is what it means while the document is being
 * replaced.
 */
export async function pollUntil(
  ws: CdpSocket,
  expression: string,
  predicate: (value: string) => boolean,
  timeoutMs: number,
  options: { intervalMs?: number } = {}
): Promise<boolean> {
  const intervalMs = options.intervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await evaluate(ws, expression).catch(() => "");
    if (predicate(value)) return true;
    await sleep(intervalMs);
  }
  return false;
}

/** Set the page's layout viewport, at scale factor 1 and desktop (non-mobile) emulation. */
export async function setViewport(
  ws: CdpSocket,
  viewport: { width: number; height: number }
): Promise<void> {
  await cdp(ws, "Emulation.setDeviceMetricsOverride", {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
    mobile: false,
  });
}

export type CdpTab = {
  ws: WebSocket;
  targetId: string;
  /** Close the socket and the browser tab. Best-effort, and safe to call more than once. */
  close: () => Promise<void>;
};

/**
 * Open a new tab at `url` in the browser behind `cdpUrl`, connect to it, and
 * prepare it the way every script in the family needs:
 *
 * - `Runtime.enable`.
 * - `Emulation.setFocusEmulationEnabled` (mt#4349). A tab opened with
 *   `PUT /json/new` is not the foreground tab, and Chrome throttles a
 *   background page: timers are clamped, requestAnimationFrame slows, and work
 *   the app defers past first paint can stall indefinitely. Measured on
 *   verify-peek-resize.ts, ~40% of runs failed with the shell painted and the
 *   data never arriving; with this call it was 0/20. Focus emulation makes the
 *   page behave as focused without raising the tab, which would take over the
 *   operator's browser. Older protocol builds may not support it, so its
 *   failure is ignored.
 *
 * The URL is navigated by `PUT /json/new` itself; do not issue a second
 * `Page.navigate` to the same URL, which restarts the load. The first
 * evaluation may still land on the pre-navigation document, so wait for the
 * app with {@link pollUntil} before reading or writing page state.
 *
 * Once the browser has created the tab, any later failure — constructing or
 * opening the socket, or the setup commands — closes the tab before the error
 * is thrown. The one window this cannot cover is an unreadable `/json/new`
 * response body, which leaves no target id to close.
 *
 * Timeouts: `socketOpenTimeoutMs` bounds the socket opening (default 15s).
 * `commandTimeoutMs` bounds each setup command, as {@link cdp}'s `timeoutMs`
 * does (default 30s), so a script that runs every command with a longer
 * timeout can give its setup the same one. `newTabTimeoutMs` bounds the
 * `PUT /json/new` request itself. By default that request has no deadline.
 */
export async function openTab(options: {
  cdpUrl: string;
  url: string;
  socketOpenTimeoutMs?: number;
  commandTimeoutMs?: number;
  newTabTimeoutMs?: number;
}): Promise<CdpTab> {
  const { cdpUrl, url, commandTimeoutMs, newTabTimeoutMs } = options;
  const openTimeoutMs = options.socketOpenTimeoutMs ?? DEFAULT_SOCKET_OPEN_TIMEOUT_MS;

  // PUT, not GET. Chrome refuses GET on `/json/new` (a DNS-rebinding guard):
  // it answers `405 Using unsafe HTTP verb GET to invoke /json/new. This action
  // supports only PUT verb.` Review has read the PUT as a bug more than once
  // (PRs #2637, #2692, #2961, #3078); each time the GET form was measured and
  // got 405.
  const newTabEndpoint = `${cdpUrl}/json/new`;
  const res = await fetch(`${newTabEndpoint}?${encodeURIComponent(url)}`, {
    method: "PUT",
    ...(newTabTimeoutMs === undefined ? {} : { signal: AbortSignal.timeout(newTabTimeoutMs) }),
  });
  if (!res.ok) {
    throw new Error(`CDP could not open a tab: PUT ${newTabEndpoint} answered HTTP ${res.status}`);
  }
  const target = (await res.json()) as { id: string; webSocketDebuggerUrl: string };

  // From here on the browser tab exists, so every failure path must close it —
  // including the WebSocket constructor itself, which throws on a malformed
  // debugger URL. `close` is therefore defined before the socket is.
  let ws: WebSocket | undefined;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      ws?.close();
    } catch {
      // intentional-swallow: the socket may already be closed or never have opened.
    }
    await fetch(`${cdpUrl}/json/close/${target.id}`).catch(() => {
      // intentional-swallow: a leaked tab is not worth failing a run over.
    });
  };

  try {
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    ws = socket;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`CDP socket did not open within ${openTimeoutMs / 1000}s`)),
        openTimeoutMs
      );
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("CDP socket failed"));
      });
    });
    await cdp(socket, "Runtime.enable", {}, { timeoutMs: commandTimeoutMs });
    await cdp(
      socket,
      "Emulation.setFocusEmulationEnabled",
      { enabled: true },
      { timeoutMs: commandTimeoutMs }
    ).catch(() => {
      // intentional-swallow: unsupported on older protocol builds; the run is
      // still valid, only exposed to the throttling this works around.
    });
    return { ws: socket, targetId: target.id, close };
  } catch (err) {
    await close();
    throw err;
  }
}
