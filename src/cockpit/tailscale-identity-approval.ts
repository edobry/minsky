/**
 * Optional Tailscale Serve identity for answering asks from an off-box browser
 * (mt#5618). Disabled unless `cockpit.tailscaleIdentityApproval` is configured.
 *
 * ## What it grants
 *
 * Ask resolution (`POST /api/asks/<id>/resolve`), the single-project preference
 * read and save (`POST /api/conductor/area-priorities`), and the read-only POSTs
 * `/api/conductor/claude-reading`, `/api/conductor/codex-reading`,
 * `/api/conductor/antigravity-reading` and `/api/conductor/pace` (host quota
 * and forecast, via `evaluateTailscaleOwnerForPath`) apply only to a request that
 * arrived on a DEDICATED loopback backend port that only the approved HTTPS
 * Serve listener targets, through ONE configured HTTPS origin, carrying ONE
 * configured owner login. Every other route, method, origin, port and identity
 * is still governed solely by the bearer token / cookie in `./auth.ts`. Nothing
 * here mints or reveals the daemon token, and identity never authenticates a
 * WebSocket upgrade (the daemon attaches the same token-authenticated WS
 * handler to the dedicated listener as to the main one).
 *
 * ## Why the identity header can be believed (and where it cannot)
 *
 * Verified against Tailscale's source for the daemon version in use
 * (`ipn/ipnlocal/serve.go`, `addTailscaleIdentityHeaders`, v1.92.3):
 *  - Serve DELETES any client-supplied `Tailscale-User-Login`,
 *    `Tailscale-Funnel-Request` (and siblings) before proxying, then sets the
 *    login from a WhoIs on the WireGuard source address. A tailnet client
 *    cannot choose its own login through Serve.
 *  - Funnel (public) requests get `Tailscale-Funnel-Request: ?1` and no login.
 *  - Tagged devices and requests from the serving machine itself get no login.
 *  - Non-ASCII logins are RFC 2047 encoded; ASCII logins pass unchanged. The
 *    configured login must therefore be plain printable ASCII.
 *  - `Host` is passed through from the client; `X-Forwarded-Proto: https` is
 *    SET on TLS listeners but NOT stripped on plain-HTTP ones. Neither header
 *    can tell the backend WHICH Serve listener delivered a request.
 *
 * ## Listener provenance: the dedicated backend port
 *
 * Several Serve listeners may proxy to the cockpit (e.g. HTTPS `:9443` and
 * plain-HTTP `:3737` both targeting the main port). Since headers cannot say
 * which one delivered a request, provenance comes from the TRANSPORT: the
 * daemon opens a second listener on `127.0.0.1:<backendPort>`, the operator
 * points ONLY the approved HTTPS Serve listener at it, and identity is honored
 * only on requests THAT server instance accepted (an in-process mark), on that
 * port, from a loopback peer. Requests on the main server never qualify,
 * whatever they claim — even if `backendPort` is misconfigured to equal the
 * main port, in which case the dedicated listener refuses to start.
 *
 * Local processes can still connect to the dedicated port and forge headers —
 * but every local process can already obtain the full daemon cookie with a
 * plain `GET` on `Host: localhost`, so this grants it nothing new. The operator
 * assumption is: no proxy other than the approved HTTPS Serve listener targets
 * the dedicated port.
 *
 * ## Why every other check exists
 *
 *  - Exact login: tailnet membership, shared-in users and other members are
 *    not the owner.
 *  - Required exact `Origin` (not merely "absent is fine" as on the token path):
 *    the identity is AMBIENT — the browser does not choose to attach it — so
 *    this is the CSRF defense. A foreign page's Origin can never match.
 *  - Exact `Host` authority: DNS rebinding is refused.
 *  - JSON content type + `Sec-Fetch-Site` same-origin (when sent): defense in
 *    depth against simple cross-site form posts.
 *  - `X-Forwarded-Proto: https` and the Funnel marker: misconfiguration guards.
 */
import { createServer } from "http";
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from "http";
import { buildTrustedHttpsOriginSet } from "./auth";

/** Operator config shape (`cockpit.tailscaleIdentityApproval`). */
export interface TailscaleIdentityApprovalConfig {
  /** The single Tailscale login name allowed to answer asks, e.g. `you@example.com`. */
  ownerLogin: string;
  /** The exact HTTPS Serve origin, e.g. `https://<node>.<tailnet>.ts.net:9443`. */
  origin: string;
  /** Dedicated loopback port ONLY the approved HTTPS Serve listener proxies to. */
  backendPort: number;
}

/** Validated, immutable policy; `null` means the path is disabled. */
export interface TailscaleIdentityApprovalPolicy {
  readonly ownerLogin: string;
  readonly origin: string;
  /** Lowercase `host:port` the request's Host header must equal. */
  readonly authority: string;
  /** The dedicated loopback listener port identity is honored on. */
  readonly backendPort: number;
}

export type TailscaleIdentityDecision = { allowed: true } | { allowed: false; reason: string };

/** Printable ASCII, no whitespace, no list separator, no wildcard, not RFC 2047. */
const OWNER_LOGIN_PATTERN = /^[\x21-\x7e]+$/;
const CONFIG_KEYS = ["backendPort", "origin", "ownerLogin"];

function invalid(why: string): never {
  throw new Error(`Invalid cockpit.tailscaleIdentityApproval${why}`);
}

function validateOwnerLogin(login: unknown): string {
  const fail = (why: string): never => invalid(`.ownerLogin: ${why}`);
  if (typeof login !== "string" || login.length === 0) return fail("empty");
  if (!OWNER_LOGIN_PATTERN.test(login)) return fail("must be printable ASCII without whitespace");
  if (login.includes(",")) return fail("a single login only (no lists)");
  if (login.includes("*")) return fail("wildcards are not allowed");
  if (login.startsWith("=?")) return fail("must be the plain login, not an RFC 2047 encoding");
  return login;
}

function validateOrigin(raw: unknown, trustedHttpsOrigins: ReadonlySet<string>): string {
  if (typeof raw !== "string") return invalid(".origin: must be a string");
  let origins: Set<string>;
  try {
    origins = buildTrustedHttpsOriginSet([raw]);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid cockpit.tailscaleIdentityApproval.origin: ${why}`, { cause: err });
  }
  const [origin] = [...origins];
  if (!origin) return invalid(".origin: empty");
  if (!trustedHttpsOrigins.has(origin)) {
    return invalid(".origin: must also be listed in cockpit.trustedHttpsOrigins");
  }
  return origin;
}

/**
 * Validate the operator config. Returns `null` when unset (the default).
 * Throws on any malformed or ambiguous value — callers fail closed.
 *
 * Takes `unknown` on purpose: the configuration schema accepts this block
 * loosely so a typo here can never abort CLI/daemon startup — ALL shape
 * validation happens here, where a failure disables only this feature.
 * `mainPort` is the daemon's primary port; the dedicated port must differ.
 */
export function buildTailscaleIdentityApprovalPolicy(
  config: unknown,
  trustedHttpsOrigins: ReadonlySet<string>,
  mainPort?: number
): TailscaleIdentityApprovalPolicy | null {
  if (config === undefined || config === null) return null;
  if (typeof config !== "object" || Array.isArray(config)) {
    return invalid(": expected { ownerLogin, origin, backendPort }");
  }
  const keys = Object.keys(config).sort();
  if (keys.join(",") !== CONFIG_KEYS.join(",")) {
    return invalid(": exactly `ownerLogin`, `origin` and `backendPort` are required");
  }
  const raw = config as Record<string, unknown>;
  const ownerLogin = validateOwnerLogin(raw["ownerLogin"]);
  const origin = validateOrigin(raw["origin"], trustedHttpsOrigins);
  const backendPort = raw["backendPort"];
  if (
    typeof backendPort !== "number" ||
    !Number.isInteger(backendPort) ||
    backendPort < 1 ||
    backendPort > 65535
  ) {
    return invalid(".backendPort: must be an integer port (1-65535)");
  }
  if (mainPort !== undefined && backendPort === mainPort) {
    return invalid(".backendPort: must differ from the daemon's main port");
  }
  return { ownerLogin, origin, authority: new URL(origin).host, backendPort };
}

/** `/api/asks/<id>/resolve`, exact case, no trailing slash, conservative id charset. */
const RESOLVE_PATH_PATTERN = /^\/api\/asks\/[A-Za-z0-9-]{1,128}\/resolve$/;

/** True for an IPv4 127/8, IPv6 ::1, or IPv4-mapped 127/8 peer address. */
function isLoopbackPeer(address: string | undefined): boolean {
  if (!address) return false;
  const v4 = address.startsWith("::ffff:") ? address.slice(7) : address;
  return address === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

function singleHeader(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
}

/**
 * Decide whether a request may resolve an ask on the strength of its Tailscale
 * Serve identity alone. Pure: reads only the request shape it is given.
 */
export function evaluateTailscaleIdentityApproval(
  req: TailscaleIdentityRequest,
  policy: TailscaleIdentityApprovalPolicy | null
): TailscaleIdentityDecision {
  return evaluateOwnerRequest(req, policy, (path) => RESOLVE_PATH_PATTERN.test(path));
}

/**
 * The same owner verification for ONE exact POST path (mt#5628: the Conductor
 * reading). Shares every check with ask resolution — listener provenance,
 * loopback peer, origin, host, scheme, content type and exact login — and
 * differs only in the route it admits. It never widens the ask route.
 */
export function evaluateTailscaleOwnerForPath(
  req: TailscaleIdentityRequest,
  policy: TailscaleIdentityApprovalPolicy | null,
  exactPath: string
): TailscaleIdentityDecision {
  return evaluateOwnerRequest(req, policy, (path) => path === exactPath);
}

export interface TailscaleIdentityRequest {
  method: string;
  path: string;
  originalUrl: string;
  headers: IncomingHttpHeaders;
  socket: { remoteAddress?: string; localPort?: number };
}

function evaluateOwnerRequest(
  req: TailscaleIdentityRequest,
  policy: TailscaleIdentityApprovalPolicy | null,
  routeAllowed: (path: string) => boolean
): TailscaleIdentityDecision {
  const deny = (reason: string): TailscaleIdentityDecision => ({ allowed: false, reason });
  if (!policy) return deny("disabled");
  // Listener provenance: only requests ACCEPTED BY the dedicated server
  // instance qualify (an in-process mark no header or port can forge), and
  // that server must be on the configured port. Other Serve listeners (e.g.
  // plain HTTP) and direct clients arrive on the main server, which never
  // marks anything — even if `backendPort` were misconfigured to equal it.
  if (!identityListenerRequests.has(req)) return deny("listener");
  if (req.socket.localPort !== policy.backendPort) return deny("listener");
  // Serve proxies to a loopback target, so its connection arrives from loopback.
  if (!isLoopbackPeer(req.socket.remoteAddress)) return deny("transport");
  if (req.method !== "POST") return deny("method");
  if (req.originalUrl !== req.path || !routeAllowed(req.path)) return deny("route");

  const { headers } = req;
  if (headers["tailscale-funnel-request"] !== undefined) return deny("funnel");
  if (singleHeader(headers, "origin") !== policy.origin) return deny("origin");
  if (singleHeader(headers, "host")?.toLowerCase() !== policy.authority) return deny("host");
  if (singleHeader(headers, "x-forwarded-proto") !== "https") return deny("scheme");
  const fetchSite = headers["sec-fetch-site"];
  if (fetchSite !== undefined && fetchSite !== "same-origin") return deny("fetch-site");
  const contentType = singleHeader(headers, "content-type") ?? "";
  if (!/^application\/json(\s*;|$)/i.test(contentType)) return deny("content-type");
  if (singleHeader(headers, "tailscale-user-login") !== policy.ownerLogin) return deny("identity");
  return { allowed: true };
}

/**
 * Requests accepted by a dedicated identity listener. Populated ONLY by the
 * request handler `listenForTailscaleIdentity` installs, so membership proves
 * which server instance received the request. Weak: entries die with requests.
 */
const identityListenerRequests = new WeakSet<object>();

/**
 * Record that `req` arrived on a dedicated identity listener. Called by
 * `listenForTailscaleIdentity`'s handler; exported for unit tests that build
 * request shapes without a real server.
 */
export function markTailscaleIdentityListenerRequest(req: object): void {
  identityListenerRequests.add(req);
}

/**
 * True when `req` arrived on a dedicated identity listener. That listener is
 * Serve-facing by construction, and Serve passes the client's `Host` through,
 * so a Host-based "this is a local browser" judgement (cookie bootstrap) must
 * never run there — callers use this to suppress it regardless of Host.
 */
export function isTailscaleIdentityListenerRequest(req: object): boolean {
  return identityListenerRequests.has(req);
}

/**
 * Open the dedicated identity listener on `127.0.0.1:<backendPort>` — always
 * loopback, whatever the main bind. Serves the same app (so the phone's page
 * loads and reads work through it) and marks every request it accepts, which
 * is the only way a request can qualify for identity approval. Refuses (rejects)
 * when `backendPort` equals `mainPort`, and rejects if the port cannot be
 * bound — either way identity stays unusable. The caller attaches the
 * token-authenticated WebSocket handler to the returned server, as it does
 * for the main one; identity never authenticates an upgrade.
 */
export function listenForTailscaleIdentity(
  app: (req: IncomingMessage, res: ServerResponse) => void,
  policy: TailscaleIdentityApprovalPolicy,
  mainPort: number
): Promise<Server> {
  if (policy.backendPort === mainPort) {
    return Promise.reject(
      new Error("cockpit.tailscaleIdentityApproval.backendPort must differ from the main port")
    );
  }
  return new Promise<Server>((resolve, reject) => {
    const server = createServer((req, res) => {
      identityListenerRequests.add(req);
      app(req, res);
    });
    server.once("listening", () => resolve(server));
    server.once("error", reject);
    server.listen(policy.backendPort, "127.0.0.1");
  });
}
