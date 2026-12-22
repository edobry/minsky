/**
 * `GET /r/<type>/<id>`: one web link per item that opens the Cockpit app when
 * it is clicked in the Claude desktop app on this Mac, and the normal Cockpit
 * page everywhere else (mt#5963).
 *
 * The Claude app opens a web link in its own browser pane, and that pane blocks
 * the scripts of a page whose public-looking name leads to a private address.
 * The Cockpit is drawn by scripts, so the pane stayed white. This server runs on
 * the same Mac, so it can hand `minsky://<type>/<id>` to macOS itself and answer
 * with a page that needs no scripts.
 *
 * ## Why a separate path
 *
 * Nothing in the pane's requests names the Claude app. Its bundle (Claude
 * desktop 19.39161.7) removes every product name except Mozilla, AppleWebKit,
 * Chrome and Safari before a request reaches an ordinary site. A normal page
 * address therefore cannot tell the pane from a browser with certainty, and
 * opening a window on a guess is wrong there. An address that means "open this
 * item" can take the guess: the app opens unless the request is recognised as
 * coming from somewhere else.
 *
 * ## Who gets what
 *
 *  - Another device: a redirect to the normal page.
 *  - A browser on this Mac that says which browser it is: the same redirect.
 *  - Anything that is not a person opening a page (a prefetch, a frame, an
 *    image, a script, a plain HTTP client): the same redirect.
 *  - Any other page load from this Mac: the app opens.
 *
 * After opening, the browser is sent on to `/r/<type>/<id>/opened`, which only
 * shows the short page. The Claude app keeps its tabs and loads them again
 * later; without this step, coming back to a chat would open the app again.
 *
 * The path is the one `mcp.entityLinks.bridgeUrl` links already use
 * (`src/adapters/shared/entity-links.ts`), so that setting can point at this
 * server without a change to how links are built.
 */
import { execFile } from "child_process";
import type { IncomingHttpHeaders } from "http";
import { BlockList } from "net";
import os from "os";
import { promisify } from "util";
import type express from "express";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { escapeHtmlText, escapeHtmlAttribute } from "@minsky/domain/html/escape";
import { isChangesetId } from "@minsky/shared/changeset-id";
import { UUID_RE } from "@minsky/shared/constants";
import { log } from "@minsky/shared/logger";
import { isLoopbackPeer } from "./auth";
import { entityToMinskyUri, entityToPath } from "./web/lib/entity-codec";

// ---------------------------------------------------------------------------
// Which item a link names
// ---------------------------------------------------------------------------

const isUuid = (id: string): boolean => UUID_RE.test(id);

/**
 * The five item types a chat link can name, with the shape of each one's id.
 * Stricter than the link codec, which accepts any text as a task or ask id:
 * here a match opens a window.
 */
const ITEM_TYPES = {
  task: { label: "Task", isId: (id: string) => /^[a-z]+#\d+$/.test(id) },
  ask: { label: "Ask", isId: isUuid },
  memory: { label: "Memory", isId: isUuid },
  session: { label: "Workspace", isId: isUuid },
  changeset: { label: "Pull request", isId: isChangesetId },
} as const;

type ItemType = keyof typeof ITEM_TYPES;

interface Item {
  type: ItemType;
  id: string;
}

function parseItem(type: string, id: string): Item | null {
  if (!Object.hasOwn(ITEM_TYPES, type)) return null;
  const itemType = type as ItemType;
  return ITEM_TYPES[itemType].isId(id) ? { type: itemType, id } : null;
}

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
export interface LinkRequest {
  method: string;
  headers: IncomingHttpHeaders;
  socket: { remoteAddress?: string };
}

/**
 * True when Tailscale Serve passed this request on for this Mac itself. Serve
 * replaces any `X-Forwarded-For` the client sent with the client's Tailscale
 * address, and it connects from loopback, so the header counts only from there.
 */
function isFromThisMac(req: LinkRequest, ownAddresses: readonly string[]): boolean {
  const peer = req.socket.remoteAddress;
  const forwardedFor = req.headers["x-forwarded-for"];
  return (
    peer !== undefined &&
    isLoopbackPeer(peer) &&
    typeof forwardedFor === "string" &&
    ownAddresses.includes(forwardedFor)
  );
}

/** True for a page opened in a tab of its own, not a prefetch or part of another page. */
function isPageLoad({ method, headers }: LinkRequest): boolean {
  const isPrefetch = [headers["sec-purpose"], headers["purpose"], headers["x-moz"]].some(
    (value) => value !== undefined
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
 * True when the request says it comes from a particular browser. Safari and
 * Firefox do so by not claiming to be Chrome. Chrome, Edge, Brave and others
 * add their own name to `Sec-CH-UA`, beside `Chromium` and a made-up
 * `Not A Brand` entry. The Claude pane is an unbranded Chromium build, so it can
 * name no more than those two.
 */
function isNamedBrowser(headers: IncomingHttpHeaders): boolean {
  if (!/\bChrome\//.test(headers["user-agent"] ?? "")) return true;
  return readBrands(headers).some(
    (brand) => brand !== "Chromium" && !/^\W*Not\W?A\W?Brand$/i.test(brand)
  );
}

export type LinkTarget = "app" | "other-device" | "not-a-page-load" | "named-browser";

/** Decide what a link does for one request: open the app, or why it does not. */
export function decideLinkTarget(req: LinkRequest, ownAddresses: readonly string[]): LinkTarget {
  if (!isFromThisMac(req, ownAddresses)) return "other-device";
  if (!isPageLoad(req)) return "not-a-page-load";
  if (isNamedBrowser(req.headers)) return "named-browser";
  return "app";
}

// ---------------------------------------------------------------------------
// The short page
// ---------------------------------------------------------------------------

/** Colors are the Cockpit's own dark theme values (`web/index.css`). */
function renderPage(heading: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtmlText(heading)}</title>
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
<h1>${escapeHtmlText(heading)}</h1>
${body}
</main>
</body>
</html>
`;
}

function renderItemPage(heading: string, { type, id }: Item): string {
  const name = escapeHtmlText(`${ITEM_TYPES[type].label} ${id}`);
  const page = escapeHtmlAttribute(entityToPath(type, id));
  return renderPage(
    heading,
    `<p>${name}</p>
<p class="more">In an ordinary browser you can <a href="${page}">open the web page</a> instead.</p>`
  );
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

/** No address is this machine's own, so every request goes to the normal page. */
const REDIRECT_ONLY_OPTIONS: OpenInAppOptions = { ...MAC_OPTIONS, readOwnAddresses: () => [] };

export function mountOpenInAppRoutes(
  app: express.Express,
  options: OpenInAppOptions = process.platform === "darwin" ? MAC_OPTIONS : REDIRECT_ONLY_OPTIONS
): void {
  /**
   * Answer every request that must not open the app. Returns the item when the
   * request is one that opens it, and null when the answer has been sent.
   */
  const answerUnlessApp = (
    req: express.Request,
    res: express.Response,
    step: "link" | "opened"
  ): Item | null => {
    // The answer depends on who asks, so no cache may reuse it.
    res.setHeader("Cache-Control", "no-store");
    const item = parseItem(req.params["type"] ?? "", req.params["id"] ?? "");
    if (!item) {
      const body = "<p>The type or the id in the address is not one the Cockpit knows.</p>";
      res.status(404).type("html").send(renderPage("This link names no Cockpit item", body));
      return null;
    }
    const target = decideLinkTarget(req, options.readOwnAddresses());
    if (target !== "other-device") {
      // Shows what the Claude pane really sends and that it went on to the short page.
      // Both could only be read from the app's code before release. No ids.
      log.info("[cockpit] item link followed on this Mac", {
        step,
        target,
        userAgent: req.headers["user-agent"],
        brands: readBrands(req.headers),
      });
    }
    if (target === "app") return item;
    res.redirect(302, entityToPath(item.type, item.id));
    return null;
  };

  app.get("/r/:type/:id", async (req, res) => {
    const item = answerUnlessApp(req, res, "link");
    if (!item) return;
    try {
      await options.openUri(entityToMinskyUri(item.type, item.id));
    } catch (err) {
      log.warn("[cockpit] could not open an item in the Cockpit app", {
        error: getLoggableErrorSummary(err),
      });
      res.status(500).type("html").send(renderItemPage("The Cockpit app did not open", item));
      return;
    }
    res.redirect(303, `/r/${item.type}/${encodeURIComponent(item.id)}/opened`);
  });

  app.get("/r/:type/:id/opened", (req, res) => {
    const item = answerUnlessApp(req, res, "opened");
    if (item) res.type("html").send(renderItemPage("Opened in the Cockpit app", item));
  });
}
