/**
 * Optional Tailscale Serve identity for answering asks from an off-box browser
 * (mt#5618). Disabled unless `cockpit.tailscaleIdentityApproval` is configured.
 *
 * ## What it grants
 *
 * Exactly one action — `POST /api/asks/<id>/resolve` — to a request that
 * arrived through ONE configured HTTPS Serve origin carrying ONE configured
 * owner login. Every other route, method, origin, port and identity is still
 * governed solely by the bearer token / cookie in `./auth.ts`. Nothing here
 * mints or reveals the daemon token, and the driven-session WebSocket never
 * consults this check.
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
 *    SET on TLS listeners but NOT stripped on plain-HTTP ones, so it is a
 *    misconfiguration guard, not provenance.
 *
 * The daemon cannot tell Serve's loopback connection apart from any other local
 * process's: both arrive from 127.0.0.1. A local process can therefore forge
 * these headers — but every local process can already obtain the full daemon
 * cookie with a plain `GET` on `Host: localhost`, so this grants it nothing new.
 * The real assumption is narrower and is documented for operators: NO OTHER
 * proxy may forward network traffic to the cockpit port. (Such a proxy would
 * already expose the cookie bootstrap; this feature does not widen that.)
 *
 * ## Why every check exists
 *
 *  - Exact login: tailnet membership, shared-in users and other members are
 *    not the owner.
 *  - Required exact `Origin` (not merely "absent is fine" as on the token path):
 *    the identity is AMBIENT — the browser does not choose to attach it — so
 *    this is the CSRF defense. A foreign page's Origin can never match.
 *  - Exact `Host` authority: DNS rebinding and the plain-HTTP Serve port
 *    (same backend, `Host: <node>:3737`) are refused.
 *  - JSON content type + `Sec-Fetch-Site` same-origin (when sent): defense in
 *    depth against simple cross-site form posts.
 *  - Funnel marker refused outright.
 */
import type { IncomingHttpHeaders } from "http";
import { buildTrustedHttpsOriginSet } from "./auth";

/** Operator config shape (`cockpit.tailscaleIdentityApproval`). */
export interface TailscaleIdentityApprovalConfig {
  /** The single Tailscale login name allowed to answer asks, e.g. `you@example.com`. */
  ownerLogin: string;
  /** The exact HTTPS Serve origin, e.g. `https://<node>.<tailnet>.ts.net:9443`. */
  origin: string;
}

/** Validated, immutable policy; `null` means the path is disabled. */
export interface TailscaleIdentityApprovalPolicy {
  readonly ownerLogin: string;
  readonly origin: string;
  /** Lowercase `host:port` the request's Host header must equal. */
  readonly authority: string;
}

export type TailscaleIdentityDecision = { allowed: true } | { allowed: false; reason: string };

/** Printable ASCII, no whitespace, no list separator, no wildcard, not RFC 2047. */
const OWNER_LOGIN_PATTERN = /^[\x21-\x7e]+$/;

function validateOwnerLogin(login: unknown): string {
  const fail = (why: string): never => {
    throw new Error(`Invalid cockpit.tailscaleIdentityApproval.ownerLogin: ${why}`);
  };
  if (typeof login !== "string" || login.length === 0) return fail("empty");
  if (!OWNER_LOGIN_PATTERN.test(login)) return fail("must be printable ASCII without whitespace");
  if (login.includes(",")) return fail("a single login only (no lists)");
  if (login.includes("*")) return fail("wildcards are not allowed");
  if (login.startsWith("=?")) return fail("must be the plain login, not an RFC 2047 encoding");
  return login;
}

/**
 * Validate the operator config. Returns `null` when unset (the default).
 * Throws on any malformed or ambiguous value — callers fail closed.
 *
 * Takes `unknown` on purpose: the configuration schema accepts this block
 * loosely so a typo here can never abort CLI/daemon startup — ALL shape
 * validation happens here, where a failure disables only this feature.
 */
export function buildTailscaleIdentityApprovalPolicy(
  config: unknown,
  trustedHttpsOrigins: ReadonlySet<string>
): TailscaleIdentityApprovalPolicy | null {
  if (config === undefined || config === null) return null;
  if (typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Invalid cockpit.tailscaleIdentityApproval: expected { ownerLogin, origin }");
  }
  const keys = Object.keys(config).sort();
  if (keys.length !== 2 || keys[0] !== "origin" || keys[1] !== "ownerLogin") {
    throw new Error(
      "Invalid cockpit.tailscaleIdentityApproval: exactly `ownerLogin` and `origin` are required"
    );
  }
  const { ownerLogin: rawLogin, origin: rawOrigin } = config as Record<string, unknown>;
  const ownerLogin = validateOwnerLogin(rawLogin);
  if (typeof rawOrigin !== "string") {
    throw new Error("Invalid cockpit.tailscaleIdentityApproval.origin: must be a string");
  }
  let origins: Set<string>;
  try {
    origins = buildTrustedHttpsOriginSet([rawOrigin]);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid cockpit.tailscaleIdentityApproval.origin: ${why}`, { cause: err });
  }
  const [origin] = [...origins];
  if (!origin) throw new Error("Invalid cockpit.tailscaleIdentityApproval.origin: empty");
  if (!trustedHttpsOrigins.has(origin)) {
    throw new Error(
      "cockpit.tailscaleIdentityApproval.origin must also be listed in cockpit.trustedHttpsOrigins"
    );
  }
  return { ownerLogin, origin, authority: new URL(origin).host };
}

/** `/api/asks/<id>/resolve`, exact case, no trailing slash, conservative id charset. */
const RESOLVE_PATH_PATTERN = /^\/api\/asks\/[A-Za-z0-9-]{1,128}\/resolve$/;

/** True for an IPv4 127/8, IPv6 ::1, or IPv4-mapped 127/8 peer address. */
export function isLoopbackPeer(address: string | undefined): boolean {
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
  req: {
    method: string;
    path: string;
    originalUrl: string;
    headers: IncomingHttpHeaders;
    socket: { remoteAddress?: string };
  },
  policy: TailscaleIdentityApprovalPolicy | null
): TailscaleIdentityDecision {
  const deny = (reason: string): TailscaleIdentityDecision => ({ allowed: false, reason });
  if (!policy) return deny("disabled");
  // Transport boundary: Serve proxies to a loopback target, so its connection
  // always arrives from loopback. A peer on any other address reached the
  // listener directly and its identity headers are caller-controlled.
  if (!isLoopbackPeer(req.socket.remoteAddress)) return deny("transport");
  if (req.method !== "POST") return deny("method");
  if (req.originalUrl !== req.path || !RESOLVE_PATH_PATTERN.test(req.path)) return deny("route");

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
