/**
 * Unit tests for the optional Tailscale Serve identity approval path (mt#5618).
 *
 * Every fixture uses placeholder names (`node.example.ts.net`, `owner@example.com`);
 * nothing here reads real config or touches a real ask.
 */
import { describe, test, expect } from "bun:test";
import {
  buildTailscaleIdentityApprovalPolicy,
  evaluateTailscaleIdentityApproval,
  markTailscaleIdentityListenerRequest,
  type TailscaleIdentityApprovalPolicy,
} from "./tailscale-identity-approval";
import { buildTrustedHttpsOriginSet } from "./auth";
import { cockpitConfigSchema } from "@minsky/domain/configuration/schemas/cockpit";

const NODE = "node.example.ts.net";
const ORIGIN = `https://${NODE}:9443`;
const OWNER = "owner@example.com";
/** Dedicated loopback port only the approved HTTPS Serve listener targets. */
const PORT = 3738;
const ASK_ID = "0b5c3c3e-7d0a-4c8e-9a52-6f3f6c1b2a10";
const RESOLVE_PATH = `/api/asks/${ASK_ID}/resolve`;
const TRUSTED = buildTrustedHttpsOriginSet([ORIGIN]);
const LOGIN_HEADER = "tailscale-user-login";
const XFP = "x-forwarded-proto";

function policy(): TailscaleIdentityApprovalPolicy {
  const p = buildTailscaleIdentityApprovalPolicy(
    { ownerLogin: OWNER, origin: ORIGIN, backendPort: PORT },
    TRUSTED
  );
  if (!p) throw new Error("expected a policy");
  return p;
}

/** The request shape tailscale serve --https=9443 delivers for the owner's phone browser. */
function serveRequest(overrides: {
  method?: string;
  path?: string;
  originalUrl?: string;
  headers?: Record<string, string | string[] | undefined>;
  remoteAddress?: string;
  localPort?: number;
  /** False = the request was accepted by some OTHER server (e.g. the main one). */
  viaIdentityListener?: boolean;
}) {
  const path = overrides.path ?? RESOLVE_PATH;
  const headers: Record<string, string | string[] | undefined> = {
    host: `${NODE}:9443`,
    origin: ORIGIN,
    "content-type": "application/json",
    "sec-fetch-site": "same-origin",
    [XFP]: "https",
    [LOGIN_HEADER]: OWNER,
    ...overrides.headers,
  };
  for (const key of Object.keys(headers)) if (headers[key] === undefined) delete headers[key];
  const req = {
    method: overrides.method ?? "POST",
    path,
    originalUrl: overrides.originalUrl ?? path,
    headers,
    // Serve proxies to 127.0.0.1, so its connection arrives from loopback.
    socket: {
      remoteAddress: "remoteAddress" in overrides ? overrides.remoteAddress : "127.0.0.1",
      localPort: overrides.localPort ?? PORT,
    },
  };
  if (overrides.viaIdentityListener !== false) markTailscaleIdentityListenerRequest(req);
  return req;
}

describe("configuration schema stays lenient (a typo must not abort CLI startup)", () => {
  test.each([
    ["wrong types", { ownerLogin: 5, origin: true }],
    ["missing field", { ownerLogin: OWNER }],
    ["extra field", { ownerLogin: OWNER, origin: ORIGIN, backendPort: PORT, allowAll: true }],
    ["not an object", "owner@example.com"],
  ])(
    "cockpit schema accepts a malformed block (%s); the policy builder rejects it",
    (_l, block) => {
      expect(cockpitConfigSchema.safeParse({ tailscaleIdentityApproval: block }).success).toBe(
        true
      );
      expect(() => buildTailscaleIdentityApprovalPolicy(block, TRUSTED)).toThrow(
        /tailscaleIdentityApproval/
      );
    }
  );
});

describe("buildTailscaleIdentityApprovalPolicy", () => {
  test("absent config disables the path (default off)", () => {
    expect(buildTailscaleIdentityApprovalPolicy(undefined, TRUSTED)).toBeNull();
  });

  test("valid config yields the exact origin, authority and login", () => {
    expect(policy()).toEqual({
      ownerLogin: OWNER,
      origin: ORIGIN,
      authority: `${NODE}:9443`,
      backendPort: PORT,
    });
  });

  test.each([
    ["missing", undefined],
    ["non-integer", 3738.5],
    ["out of range", 70000],
    ["a string", "3738"],
  ])("rejects a bad backendPort (%s)", (_label, backendPort) => {
    expect(() =>
      buildTailscaleIdentityApprovalPolicy(
        { ownerLogin: OWNER, origin: ORIGIN, backendPort },
        TRUSTED
      )
    ).toThrow(/tailscaleIdentityApproval/);
  });

  test("rejects a backendPort equal to the main port", () => {
    expect(() =>
      buildTailscaleIdentityApprovalPolicy(
        { ownerLogin: OWNER, origin: ORIGIN, backendPort: 3737 },
        TRUSTED,
        3737
      )
    ).toThrow(/backendPort/);
  });

  test("origin must also be a configured trusted HTTPS origin", () => {
    expect(() =>
      buildTailscaleIdentityApprovalPolicy(
        { ownerLogin: OWNER, origin: ORIGIN, backendPort: PORT },
        new Set()
      )
    ).toThrow(/trustedHttpsOrigins/);
  });

  test.each([
    ["http scheme", "http://node.example.ts.net:9443"],
    ["implicit port", "https://node.example.ts.net"],
    ["path", "https://node.example.ts.net:9443/x"],
    ["wildcard", "https://*.example.ts.net:9443"],
  ])("rejects a non-exact origin (%s)", (_label, origin) => {
    expect(() =>
      buildTailscaleIdentityApprovalPolicy(
        { ownerLogin: OWNER, origin, backendPort: PORT },
        TRUSTED
      )
    ).toThrow();
  });

  test.each([
    ["empty", ""],
    ["padded", ` ${OWNER}`],
    ["comma list", `${OWNER},other@example.com`],
    ["wildcard", "*@example.com"],
    ["RFC 2047 encoded", "=?utf-8?q?owner?="],
    ["non-ASCII", "ownér@example.com"],
    ["whitespace inside", "owner @example.com"],
  ])("rejects an ambiguous owner login (%s)", (_label, ownerLogin) => {
    expect(() =>
      buildTailscaleIdentityApprovalPolicy(
        { ownerLogin, origin: ORIGIN, backendPort: PORT },
        TRUSTED
      )
    ).toThrow(/ownerLogin/);
  });
});

describe("evaluateTailscaleIdentityApproval", () => {
  test("owner resolving an ask through the configured HTTPS Serve origin is allowed", () => {
    expect(evaluateTailscaleIdentityApproval(serveRequest({}), policy())).toEqual({
      allowed: true,
    });
  });

  test("Sec-Fetch-Site may be absent (older browsers), but Origin may not", () => {
    const req = serveRequest({ headers: { "sec-fetch-site": undefined } });
    expect(evaluateTailscaleIdentityApproval(req, policy()).allowed).toBe(true);
  });

  const denied: Array<[string, Parameters<typeof serveRequest>[0]]> = [
    [
      "no identity header (anonymous / tagged device / local machine)",
      { headers: { [LOGIN_HEADER]: undefined } },
    ],
    [
      "a different tailnet user (shared or other member)",
      { headers: { [LOGIN_HEADER]: "other@example.com" } },
    ],
    ["owner login with different case", { headers: { [LOGIN_HEADER]: OWNER.toUpperCase() } }],
    ["duplicated identity header", { headers: { [LOGIN_HEADER]: `${OWNER}, ${OWNER}` } }],
    ["identity header as an array", { headers: { [LOGIN_HEADER]: [OWNER, OWNER] } }],
    ["a Funnel (public) request", { headers: { "tailscale-funnel-request": "?1" } }],
    ["missing Origin (CSRF-unsafe ambient credential)", { headers: { origin: undefined } }],
    ["foreign Origin (CSRF)", { headers: { origin: "https://evil.example" } }],
    [
      "http Origin on the same host (scheme downgrade)",
      { headers: { origin: `http://${NODE}:9443` } },
    ],
    ["Origin for another Serve port", { headers: { origin: `https://${NODE}:8443` } }],
    ["Host for the plain-HTTP Serve port", { headers: { host: `${NODE}:3737` } }],
    ["loopback Host (local caller)", { headers: { host: "127.0.0.1:3737" } }],
    ["rebinding Host", { headers: { host: "attacker.example:9443" } }],
    ["no X-Forwarded-Proto (not TLS-terminated by Serve)", { headers: { [XFP]: undefined } }],
    ["X-Forwarded-Proto http", { headers: { [XFP]: "http" } }],
    ["cross-site Sec-Fetch-Site", { headers: { "sec-fetch-site": "cross-site" } }],
    ["same-site Sec-Fetch-Site", { headers: { "sec-fetch-site": "same-site" } }],
    ["form content type (simple CSRF request)", { headers: { "content-type": "text/plain" } }],
    ["GET method", { method: "GET" }],
    ["defer route", { path: `/api/asks/${ASK_ID}/defer` }],
    ["escalate route", { path: `/api/asks/${ASK_ID}/escalate` }],
    ["driven-session route", { path: "/api/driven-session" }],
    ["credentials route", { path: "/api/credentials/github" }],
    ["trailing slash", { path: `${RESOLVE_PATH}/` }],
    ["upper-case path", { path: RESOLVE_PATH.toUpperCase() }],
    ["encoded traversal in id", { path: "/api/asks/..%2Fcredentials/resolve" }],
    ["query string", { originalUrl: `${RESOLVE_PATH}?x=1` }],
    ["a directly connected tailnet peer (not via Serve)", { remoteAddress: "100.64.0.7" }],
    ["a directly connected LAN peer", { remoteAddress: "192.168.1.20" }],
    ["an IPv4-mapped non-loopback peer", { remoteAddress: "::ffff:10.0.0.5" }],
    ["an unknown peer address", { remoteAddress: undefined }],
    ["the main port (plain-HTTP Serve listener / any other proxy)", { localPort: 3737 }],
    [
      "a request another server accepted, even on the configured port number",
      { viaIdentityListener: false },
    ],
  ];

  test.each([["::1"], ["::ffff:127.0.0.1"], ["127.0.0.1"]])(
    "accepts the Serve connection from loopback peer %s",
    (remoteAddress) => {
      const decision = evaluateTailscaleIdentityApproval(serveRequest({ remoteAddress }), policy());
      expect(decision.allowed).toBe(true);
    }
  );
  test.each(denied)("denies %s", (_label, overrides) => {
    expect(evaluateTailscaleIdentityApproval(serveRequest(overrides), policy()).allowed).toBe(
      false
    );
  });

  test("disabled policy denies everything", () => {
    expect(evaluateTailscaleIdentityApproval(serveRequest({}), null)).toEqual({
      allowed: false,
      reason: "disabled",
    });
  });
});
