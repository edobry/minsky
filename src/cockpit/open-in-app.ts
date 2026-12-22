/**
 * Opens an item in the Cockpit app when its page is loaded in the Claude desktop
 * app on this Mac (mt#5963).
 *
 * The Claude app opens a web link in its own browser pane, and that pane blocks
 * the scripts of a page whose public-looking name leads to a private address.
 * The Cockpit is drawn by scripts, so the pane stayed white. This server runs on
 * the same Mac, so it can hand `minsky://<type>/<id>` to macOS itself and answer
 * with a short page that needs no scripts.
 *
 * ## How the pane is recognised
 *
 * It does not name itself. Its bundle (Claude desktop 19.39161.7) removes every
 * product name except Mozilla, AppleWebKit, Chrome and Safari before a request
 * reaches an ordinary site. What is left is a Chromium that names no brand in
 * `Sec-CH-UA`, loading a page through Tailscale Serve from this Mac's own
 * Tailscale address. Chrome, Edge and Brave name themselves, and Safari and
 * Firefox do not claim to be Chrome.
 *
 * Another unnamed Chromium on this Mac that uses the Tailscale address opens the
 * app too. One that uses `127.0.0.1`, as the Cockpit app does, never carries a
 * forwarded address and is not affected.
 *
 * Every other request goes on to the normal page untouched, and so does one that
 * cannot be judged.
 *
 * ## Why the short page has an address of its own
 *
 * The Claude app keeps its tabs and loads them again later. If the short page
 * were the answer at the item's own address, coming back to a chat would open the
 * app again. Loading `/opened-in-app/<type>/<id>` again opens nothing.
 */
import { execFile } from "child_process";
import type { IncomingHttpHeaders } from "http";
import { BlockList } from "net";
import os from "os";
import { promisify } from "util";
import type express from "express";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { escapeHtmlText, escapeHtmlAttribute } from "@minsky/domain/html/escape";
import { KNOWN_TASK_ID_PREFIXES } from "@minsky/domain/session/task-correspondence";
import { isChangesetId } from "@minsky/shared/changeset-id";
import { UUID_RE } from "@minsky/shared/constants";
import { log } from "@minsky/shared/logger";
import { isLoopbackPeer } from "./auth";
import { entityToMinskyUri, entityToPath } from "./web/lib/entity-codec";

// ---------------------------------------------------------------------------
// Which item a page shows
// ---------------------------------------------------------------------------

const TASK_ID = new RegExp(`^(?:${KNOWN_TASK_ID_PREFIXES.join("|")})#\\d+$`);
const isUuid = (id: string): boolean => UUID_RE.test(id);

/**
 * The five item types a chat link can name, with the shape of each one's id.
 * Stricter than the link codec, which accepts any text as a task or ask id:
 * here a match opens a window.
 */
const ITEM_TYPES = {
  task: { label: "Task", isId: (id: string) => TASK_ID.test(id) },
  ask: { label: "Ask", isId: isUuid },
  memory: { label: "Memory", isId: isUuid },
  session: { label: "Workspace", isId: isUuid },
  changeset: { label: "Pull request", isId: isChangesetId },
} as const;

type ItemType = keyof typeof ITEM_TYPES;

// ---------------------------------------------------------------------------
// Where a request came from
// ---------------------------------------------------------------------------

/** The address ranges Tailscale gives to devices (CGNAT IPv4 and its own IPv6 prefix). */
const TAILSCALE_ADDRESSES = new BlockList();
TAILSCALE_ADDRESSES.addSubnet("100.64.0.0", 10, "ipv4");
TAILSCALE_ADDRESSES.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

/** This Mac's own Tailscale addresses, read each time because they can change. */
function readOwnTailscaleAddresses(): string[] {
  return Object.values(os.networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .filter(({ address, family }) =>
      TAILSCALE_ADDRESSES.check(address, family === "IPv6" ? "ipv6" : "ipv4")
    )
    .map(({ address }) => address);
}

/** The parts of a request the decision reads. */
export interface PageRequest {
  method: string;
  headers: IncomingHttpHeaders;
  socket: { remoteAddress?: string };
}

/**
 * True when Tailscale Serve passed this request on for this Mac itself. Serve
 * replaces any `X-Forwarded-For` the client sent with the client's Tailscale
 * address, and it connects from loopback, so the header counts only from there.
 */
export function isFromThisMac(
  req: PageRequest,
  readOwnAddresses: () => readonly string[]
): boolean {
  const peer = req.socket.remoteAddress;
  const forwardedFor = req.headers["x-forwarded-for"];
  return (
    peer !== undefined &&
    isLoopbackPeer(peer) &&
    typeof forwardedFor === "string" &&
    readOwnAddresses().includes(forwardedFor)
  );
}

/** True for a page opened in a tab of its own, not a prefetch or part of another page. */
function isPageLoad({ method, headers }: PageRequest): boolean {
  // `Sec-Purpose` is the standard header, e.g. `prefetch;prerender`. The others are older.
  const isPrefetch = [headers["sec-purpose"], headers["purpose"], headers["x-moz"]].some(
    (value) => typeof value === "string" && /^prefetch(;|$)/i.test(value)
  );
  return method === "GET" && headers["sec-fetch-dest"] === "document" && !isPrefetch;
}

/** The names in a `Sec-CH-UA` header, e.g. `"Chromium";v="1", "Google Chrome";v="1"`. */
function readBrands(headers: IncomingHttpHeaders): string[] {
  const header = headers["sec-ch-ua"];
  if (typeof header !== "string") return [];
  return [...header.matchAll(/"([^"]*)"\s*;\s*v=/g)].map((match) => match[1] ?? "");
}

/**
 * True for a Chromium that names no brand of its own: only `Chromium`, and the
 * made-up `Not A Brand` entry that every Chromium adds.
 */
function isUnnamedChromium(headers: IncomingHttpHeaders): boolean {
  return (
    /\bChrome\//.test(headers["user-agent"] ?? "") &&
    readBrands(headers).every(
      (brand) => brand === "Chromium" || /^\W*Not\W?A\W?Brand$/i.test(brand)
    )
  );
}

// ---------------------------------------------------------------------------
// The short page
// ---------------------------------------------------------------------------

/** Added to an item's address, this shows the normal page and never opens the app. */
const STAY_IN_BROWSER = { name: "view", value: "web" } as const;

/** Colors are the Cockpit's own dark theme values (`web/index.css`). */
function renderPage(heading: string, type: ItemType, id: string): string {
  const title = escapeHtmlText(heading);
  const item = escapeHtmlText(`${ITEM_TYPES[type].label} ${id}`);
  const webPage = escapeHtmlAttribute(
    `${entityToPath(type, id)}?${STAY_IN_BROWSER.name}=${STAY_IN_BROWSER.value}`
  );
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; padding: 2rem 1.5rem; background: oklch(0.078 0 0); color: oklch(0.946 0 0);
         font: 1rem/1.5 system-ui, sans-serif; overflow-wrap: anywhere; }
  main { max-width: 34rem; margin: 0 auto; }
  h1 { margin: 0 0 0.5rem; font-size: 1.25rem; line-height: 1.3; }
  p { margin: 0 0 1rem; }
  p.more { color: oklch(0.717 0 0); }
  a { color: oklch(0.745 0.124 215); }
</style>
</head>
<body>
<main>
<h1>${title}</h1>
<p>${item}</p>
<p class="more">In an ordinary browser you can <a href="${webPage}">open the web page</a> instead.</p>
</main>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** Hands a `minsky://` address to the operating system. Rejects when that fails. */
export type OpenUri = (uri: string) => Promise<void>;

/** `open` returns once macOS has accepted the link. This only bounds a hang. */
const OPEN_TIMEOUT_MS = 10_000;

/** The address is one argument of the program, never text a shell reads. */
const openWithMacOs: OpenUri = async (uri) => {
  await promisify(execFile)("/usr/bin/open", [uri], { timeout: OPEN_TIMEOUT_MS });
};

export interface OpenInAppOptions {
  openUri: OpenUri;
  readOwnAddresses: () => readonly string[];
}

const MAC_OPTIONS: OpenInAppOptions = {
  openUri: openWithMacOs,
  readOwnAddresses: readOwnTailscaleAddresses,
};

/**
 * Put the check in front of the five item pages. Must be mounted before the
 * handler that serves the normal pages. Does nothing on another system than
 * macOS, unless the caller brings its own options.
 */
export function mountOpenInApp(
  app: express.Express,
  options: OpenInAppOptions | undefined = process.platform === "darwin" ? MAC_OPTIONS : undefined
): void {
  if (!options) return;

  /**
   * One line for each different browser that loads these pages from this Mac, so
   * that the first real click shows what the pane sends and that it went on to
   * the short page. Both could only be read from the app's code. No ids.
   */
  const logged = new Set<string>();
  const logOnce = (page: "item" | "short", opensApp: boolean, req: express.Request): void => {
    const entry = {
      page,
      opensApp,
      userAgent: req.headers["user-agent"],
      brands: readBrands(req.headers),
    };
    const key = JSON.stringify(entry);
    if (logged.has(key)) return;
    logged.add(key);
    log.info("[cockpit] item page loaded from this Mac", entry);
  };

  /** False for every request that must get the normal page, and when that is unclear. */
  const isForApp = (page: "item" | "short", type: ItemType, req: express.Request): boolean => {
    try {
      if (!ITEM_TYPES[type].isId(req.params["id"] ?? "") || !isPageLoad(req)) return false;
      if (!isFromThisMac(req, options.readOwnAddresses)) return false;
      const opensApp = isUnnamedChromium(req.headers);
      logOnce(page, opensApp, req);
      return opensApp;
    } catch (err) {
      log.warn("[cockpit] could not tell where an item page was loaded; showing the normal page", {
        error: getLoggableErrorSummary(err),
      });
      return false;
    }
  };

  const openItem = async (
    type: ItemType,
    req: express.Request,
    res: express.Response
  ): Promise<void> => {
    const id = req.params["id"] ?? "";
    // The answer depends on who asks, so no cache may reuse it.
    res.setHeader("Cache-Control", "no-store");
    try {
      await options.openUri(entityToMinskyUri(type, id));
    } catch (err) {
      log.warn("[cockpit] could not open an item in the Cockpit app", {
        error: getLoggableErrorSummary(err),
      });
      res
        .status(500)
        .type("html")
        .send(renderPage("The Cockpit app did not open", type, id));
      return;
    }
    res.redirect(303, `/opened-in-app/${type}/${encodeURIComponent(id)}`);
  };

  for (const type of Object.keys(ITEM_TYPES) as ItemType[]) {
    app.get(`${entityToPath(type, "")}:id`, (req, res, next) => {
      const staysInBrowser = req.query[STAY_IN_BROWSER.name] === STAY_IN_BROWSER.value;
      if (staysInBrowser || !isForApp("item", type, req)) {
        next();
        return;
      }
      openItem(type, req, res).catch(next);
    });

    app.get(`/opened-in-app/${type}/:id`, (req, res, next) => {
      const id = req.params["id"] ?? "";
      if (!ITEM_TYPES[type].isId(id)) {
        next();
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      if (isForApp("short", type, req)) {
        res.type("html").send(renderPage("Opened in the Cockpit app", type, id));
      } else {
        res.redirect(302, entityToPath(type, id));
      }
    });
  }
}
