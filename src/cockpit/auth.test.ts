/**
 * Unit tests for src/cockpit/auth.ts (mt#2538).
 *
 * Covers the pure/testable pieces of the cockpit daemon's auth posture:
 * token generation/persistence, cookie parsing/serialization, Host-header
 * extraction + allowlist construction, and the mutation-auth / host-allowlist
 * middleware functions in isolation (via minimal fake req/res objects).
 *
 * The end-to-end HTTP-level contract (real server, real requests) is covered
 * separately in server-security.test.ts.
 */
/* eslint-disable custom/no-real-fs-in-tests -- getOrCreateCockpitToken's contract IS reading/writing a real file; a temp dir keeps it isolated from ~/.local/state/minsky */
import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import type { Request, Response } from "express";
import { buildTrustedHttpsOriginSet } from "./auth";
import {
  buildAllowedHosts,
  buildOffBoxHostSet,
  COCKPIT_COOKIE_NAME,
  cookieBootstrapMiddleware,
  extractHostname,
  getOrCreateCockpitToken,
  hostAllowlistMiddleware,
  isLoopbackHost,
  isRequestOriginAllowed,
  mutationAuthMiddleware,
  parseCookies,
  serializeCockpitCookie,
} from "./auth";

const TEMP_DIR_PREFIX = "cockpit-auth-test-";
/** Representative Tailscale MagicDNS name (mt#3641) — shared across the
 * buildAllowedHosts/buildOffBoxHostSet/cookieBootstrapMiddleware extra-host
 * tests below. */
const TAILNET_HOST = "my-node.tail1234.ts.net";

// ---------------------------------------------------------------------------
// Token generation / persistence
// ---------------------------------------------------------------------------

describe("getOrCreateCockpitToken", () => {
  test("generates a fresh token when no file exists, persisted with mode 0600", () => {
    const dir = mkdtempSync(join(tmpdir(), TEMP_DIR_PREFIX));
    try {
      const tokenPath = join(dir, "cockpit-token");
      const token = getOrCreateCockpitToken(tokenPath);
      expect(typeof token).toBe("string");
      expect(token.length).toBeGreaterThan(0);

      const onDisk = readFileSync(tokenPath, { encoding: "utf-8" });
      expect(onDisk).toBe(token);

      // mode & 0o777 isolates the permission bits from the file-type bits.
      const mode = statSync(tokenPath).mode & 0o777;
      expect(mode).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reuses the persisted token across calls (does not regenerate)", () => {
    const dir = mkdtempSync(join(tmpdir(), TEMP_DIR_PREFIX));
    try {
      const tokenPath = join(dir, "cockpit-token");
      const first = getOrCreateCockpitToken(tokenPath);
      const second = getOrCreateCockpitToken(tokenPath);
      expect(second).toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("two distinct token files get distinct tokens", () => {
    const dir = mkdtempSync(join(tmpdir(), TEMP_DIR_PREFIX));
    try {
      const tokenA = getOrCreateCockpitToken(join(dir, "token-a"));
      const tokenB = getOrCreateCockpitToken(join(dir, "token-b"));
      expect(tokenA).not.toBe(tokenB);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Cookie parsing / serialization
// ---------------------------------------------------------------------------

describe("parseCookies", () => {
  test("returns an empty object for an undefined header", () => {
    expect(parseCookies(undefined)).toEqual({});
  });

  test("parses a single cookie", () => {
    expect(parseCookies("minsky_cockpit=abc123")).toEqual({ minsky_cockpit: "abc123" });
  });

  test("parses multiple semicolon-separated cookies", () => {
    expect(parseCookies("a=1; b=2; minsky_cockpit=tok")).toEqual({
      a: "1",
      b: "2",
      minsky_cockpit: "tok",
    });
  });

  test("URL-decodes cookie values", () => {
    expect(parseCookies("minsky_cockpit=a%2Fb%3Dc")).toEqual({ minsky_cockpit: "a/b=c" });
  });
});

describe("serializeCockpitCookie", () => {
  test("includes the cookie name, HttpOnly, SameSite=Strict, and no Secure attribute", () => {
    const value = serializeCockpitCookie("my-token");
    expect(value).toContain(`${COCKPIT_COOKIE_NAME}=my-token`);
    expect(value).toContain("HttpOnly");
    expect(value).toContain("SameSite=Strict");
    expect(value).not.toContain("Secure");
  });

  test("URL-encodes the token value", () => {
    const value = serializeCockpitCookie("has spaces/slashes");
    expect(value).toContain(encodeURIComponent("has spaces/slashes"));
  });
});

// ---------------------------------------------------------------------------
// Host allowlist
// ---------------------------------------------------------------------------

describe("isLoopbackHost", () => {
  test("returns true for the standard loopback aliases", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
  });

  test("returns false for a non-loopback host", () => {
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("192.168.1.5")).toBe(false);
  });
});

describe("buildAllowedHosts", () => {
  test("always includes the standard loopback aliases", () => {
    const hosts = buildAllowedHosts();
    expect(hosts.has("localhost")).toBe(true);
    expect(hosts.has("127.0.0.1")).toBe(true);
    expect(hosts.has("::1")).toBe(true);
  });

  test("adds the explicit --host opt-in value on top", () => {
    const hosts = buildAllowedHosts("192.168.1.5");
    expect(hosts.has("192.168.1.5")).toBe(true);
    expect(hosts.has("127.0.0.1")).toBe(true);
  });

  test("adds operator-configured extra hosts on top (mt#3641 — Tailscale MagicDNS name)", () => {
    const hosts = buildAllowedHosts(undefined, [TAILNET_HOST]);
    expect(hosts.has(TAILNET_HOST)).toBe(true);
    expect(hosts.has("127.0.0.1")).toBe(true);
  });

  test("is an ADDITION, not a bypass: an unconfigured host is not in the set", () => {
    const hosts = buildAllowedHosts(undefined, [TAILNET_HOST]);
    expect(hosts.has("evil.example.com")).toBe(false);
  });

  test("normalizes extra hosts case-insensitively (mt#2538 R1 convention)", () => {
    const hosts = buildAllowedHosts(undefined, ["My-Node.Tail1234.TS.NET"]);
    expect(hosts.has(TAILNET_HOST)).toBe(true);
  });
});

describe("buildOffBoxHostSet", () => {
  test("returns an empty set when no extra hosts are given", () => {
    expect(buildOffBoxHostSet().size).toBe(0);
    expect(buildOffBoxHostSet([]).size).toBe(0);
  });

  test("normalizes extra hosts case-insensitively, matching buildAllowedHosts", () => {
    const offBoxHosts = buildOffBoxHostSet(["My-Node.Tail1234.TS.NET"]);
    expect(offBoxHosts.has(TAILNET_HOST)).toBe(true);
  });
});

describe("extractHostname", () => {
  test("returns null for an undefined header", () => {
    expect(extractHostname(undefined)).toBeNull();
  });

  test("strips a trailing port from an IPv4 host", () => {
    expect(extractHostname("127.0.0.1:3737")).toBe("127.0.0.1");
  });

  test("strips a trailing port from a hostname", () => {
    expect(extractHostname("localhost:3737")).toBe("localhost");
  });

  test("returns the hostname unchanged when there is no port", () => {
    expect(extractHostname("localhost")).toBe("localhost");
  });

  test("handles bracketed IPv6 hosts with a port", () => {
    expect(extractHostname("[::1]:3737")).toBe("::1");
  });

  test("handles bracketed IPv6 hosts without a port", () => {
    expect(extractHostname("[::1]")).toBe("::1");
  });
});

// ---------------------------------------------------------------------------
// Middleware — minimal fake req/res, no real HTTP server
// ---------------------------------------------------------------------------

interface FakeResponse {
  statusCode: number | null;
  jsonBody: unknown;
  headers: Record<string, string>;
  redirectedTo: string | null;
  status(code: number): FakeResponse;
  json(body: unknown): FakeResponse;
  setHeader(name: string, value: string): void;
  redirect(code: number, url: string): void;
}

function makeFakeResponse(): FakeResponse {
  const res: FakeResponse = {
    statusCode: null,
    jsonBody: undefined,
    headers: {},
    redirectedTo: null,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.jsonBody = body;
      return res;
    },
    setHeader(name: string, value: string) {
      res.headers[name] = value;
    },
    redirect(code: number, url: string) {
      res.statusCode = code;
      res.redirectedTo = url;
    },
  };
  return res;
}

describe("hostAllowlistMiddleware", () => {
  test("calls next() for an allowed Host header", () => {
    const middleware = hostAllowlistMiddleware(buildAllowedHosts());
    const req = { headers: { host: "127.0.0.1:3737" } };
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(req as any, res as any, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(true);
    expect(res.statusCode).toBeNull();
  });

  test("rejects a disallowed Host header with 403", () => {
    const middleware = hostAllowlistMiddleware(buildAllowedHosts());
    const req = { headers: { host: "evil.example.com" } };
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(req as any, res as any, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(false);
    expect(res.statusCode).toBe(403);
  });

  test("accepts a mixed-case allowed Host header (mt#2538 R1)", () => {
    // Hostnames are case-insensitive; `LOCALHOST` must not 403.
    const middleware = hostAllowlistMiddleware(buildAllowedHosts());
    const req = { headers: { host: "LOCALHOST:3737" } };
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(req as any, res as any, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(true);
    expect(res.statusCode).toBeNull();
  });

  test("accepts a mixed-case --host opt-in value (mt#2538 R1)", () => {
    const middleware = hostAllowlistMiddleware(buildAllowedHosts("Cockpit.Internal"));
    const req = { headers: { host: "cockpit.internal:3737" } };
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(req as any, res as any, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(true);
  });
});

describe("cookieBootstrapMiddleware", () => {
  const TOKEN = "the-real-token";

  test("mints the cookie on a cookieless GET when bound to loopback", () => {
    const middleware = cookieBootstrapMiddleware(TOKEN, true);
    const req = { method: "GET", headers: {}, query: {} };
    const res = makeFakeResponse();
    middleware(req as any, res as any, () => {});
    expect(String(res.headers["Set-Cookie"] ?? "")).toContain(`${COCKPIT_COOKIE_NAME}=`);
  });

  test("does NOT mint the cookie when bound to a non-loopback host (mt#2538 R1)", () => {
    // The Secure-less cookie must never be handed to a browser talking to a
    // routable address; non-loopback binds require an Authorization header.
    const middleware = cookieBootstrapMiddleware(TOKEN, false);
    const req = { method: "GET", headers: {}, query: {} };
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(req as any, res as any, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(true);
    expect(res.headers["Set-Cookie"]).toBeUndefined();
  });

  test(
    "does NOT mint the cookie for a request whose Host matches an operator-configured " +
      "extra host, even while bound to loopback (mt#3641 criterion 3 re-derivation)",
    () => {
      // Tailscale's own best practice keeps the bind loopback and puts
      // `tailscale serve` in front, so `isLoopbackBind` stays true while the
      // request itself arrives off-box. `isLoopbackBind` alone must not
      // re-enable the plain-HTTP cookie for that request.
      const offBoxHosts = buildOffBoxHostSet([TAILNET_HOST]);
      const middleware = cookieBootstrapMiddleware(TOKEN, true, offBoxHosts);
      const req = { method: "GET", headers: { host: TAILNET_HOST }, query: {} };
      const res = makeFakeResponse();
      let nextCalled = false;
      middleware(req as any, res as any, () => {
        nextCalled = true;
      });
      expect(nextCalled).toBe(true);
      expect(res.headers["Set-Cookie"]).toBeUndefined();
    }
  );

  test.each([
    ["x-forwarded-for", "100.64.0.9"],
    ["x-forwarded-host", "localhost"],
    ["x-forwarded-proto", "https"],
    ["Tailscale-User-Login", "peer@example.com"],
    ["Tailscale-Headers-Info", "https://tailscale.com/s/serve-headers"],
    ["forwarded", "for=100.64.0.9"],
  ])("mt#5621: proxy marker %s with a loopback Host gets no cookie", (name, value) => {
    const middleware = cookieBootstrapMiddleware(TOKEN, true);
    const req = {
      method: "GET",
      headers: { host: "localhost:3737", [name]: value },
      query: {},
    };
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(req as any, res as any, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(true);
    expect(res.headers["Set-Cookie"]).toBeUndefined();
  });

  // A single marker suffices, whatever its value (presence-only; the value is
  // client-influenced and never read). Includes the empty string and a value
  // that looks local, per the mt#5621 review round 2.
  const SINGLE_MARKERS = [
    "X-Forwarded-For",
    "X-Forwarded-Host",
    "X-Forwarded-Proto",
    "X-Forwarded-Port",
    "X-Real-IP",
    "Forwarded",
    "Via",
    "Tailscale-User-Login",
    "Tailscale-Headers-Info",
    "Tailscale-Funnel-Request",
  ];
  const MARKER_VALUES = ["", "localhost", "127.0.0.1", "::1", "garbage"];
  test.each(SINGLE_MARKERS.flatMap((name) => MARKER_VALUES.map((value) => [name, value] as const)))(
    "mt#5621: lone marker %s=%j suffices to withhold the cookie",
    (name, value) => {
      const middleware = cookieBootstrapMiddleware(TOKEN, true);
      const req = {
        method: "GET",
        headers: { host: "127.0.0.1:3737", [name]: value },
        query: {},
      };
      const res = makeFakeResponse();
      let nextCalled = false;
      middleware(req as any, res as any, () => {
        nextCalled = true;
      });
      expect(nextCalled).toBe(true);
      expect(res.headers["Set-Cookie"]).toBeUndefined();
    }
  );

  test("mt#5621: a non-loopback TCP peer gets no cookie even with a loopback Host", () => {
    const middleware = cookieBootstrapMiddleware(TOKEN, true);
    const req = {
      method: "GET",
      headers: { host: "localhost:3737" },
      socket: { remoteAddress: "100.64.0.9" },
      query: {},
    };
    const res = makeFakeResponse();
    middleware(req as any, res as any, () => {});
    expect(res.headers["Set-Cookie"]).toBeUndefined();
  });

  test("mt#5621: proxy markers also block the ?token= bootstrap redirect", () => {
    const middleware = cookieBootstrapMiddleware(TOKEN, true);
    const req = {
      method: "GET",
      headers: { host: "127.0.0.1:3737", "x-forwarded-for": "100.64.0.9" },
      query: { token: TOKEN },
      originalUrl: `/?token=${TOKEN}`,
    };
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(req as any, res as any, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(true);
    expect(res.headers["Set-Cookie"]).toBeUndefined();
  });

  test(
    "still mints the cookie for a loopback-Host request even when extra hosts are " +
      "configured (the loopback bind's own requests are unaffected)",
    () => {
      const offBoxHosts = buildOffBoxHostSet([TAILNET_HOST]);
      const middleware = cookieBootstrapMiddleware(TOKEN, true, offBoxHosts);
      const req = { method: "GET", headers: { host: "127.0.0.1:3737" }, query: {} };
      const res = makeFakeResponse();
      middleware(req as any, res as any, () => {});
      expect(String(res.headers["Set-Cookie"] ?? "")).toContain(`${COCKPIT_COOKIE_NAME}=`);
    }
  );
});

describe("mutationAuthMiddleware", () => {
  const TOKEN = "the-real-token";

  test("passes GET/HEAD/OPTIONS through without checking auth", () => {
    const middleware = mutationAuthMiddleware(TOKEN);
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      const req = { method, headers: {} };
      const res = makeFakeResponse();
      let nextCalled = false;
      middleware(req as any, res as any, () => {
        nextCalled = true;
      });
      expect(nextCalled).toBe(true);
    }
  });

  test("lets only a POST to the cloud workers' route through without a token", () => {
    const middleware = mutationAuthMiddleware(TOKEN);
    const passes = (method: string, path: string, headers: object = {}) => {
      let nextCalled = false;
      middleware({ method, path, headers } as any, makeFakeResponse() as any, () => {
        nextCalled = true;
      });
      return nextCalled;
    };

    const route = "/api/cloud-worker/tools/tasks_get";

    expect(passes("POST", route)).toBe(true);
    expect(passes("DELETE", route)).toBe(false);
    expect(passes("POST", "/api/cloud-worker/other")).toBe(false);
    expect(passes("POST", "/api/memories/bulk/delete")).toBe(false);
    expect(
      passes("POST", route, {
        origin: "https://elsewhere.example.invalid",
        host: "127.0.0.1:3737",
      })
    ).toBe(false);
  });

  test("rejects a mutation with no token or cookie with 401", () => {
    const middleware = mutationAuthMiddleware(TOKEN);
    const req = { method: "POST", headers: {} };
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(req as any, res as any, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(false);
    expect(res.statusCode).toBe(401);
  });

  test("accepts a mutation with a valid bearer token", () => {
    const middleware = mutationAuthMiddleware(TOKEN);
    const req = { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } };
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(req as any, res as any, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(true);
  });

  test("rejects a mutation with an invalid bearer token", () => {
    const middleware = mutationAuthMiddleware(TOKEN);
    const req = { method: "POST", headers: { authorization: "Bearer wrong-token" } };
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(req as any, res as any, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(false);
    expect(res.statusCode).toBe(401);
  });

  test("accepts a mutation with a valid cockpit cookie", () => {
    const middleware = mutationAuthMiddleware(TOKEN);
    const req = { method: "POST", headers: { cookie: `${COCKPIT_COOKIE_NAME}=${TOKEN}` } };
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(req as any, res as any, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(true);
  });

  test("rejects a cross-origin mutation even with a valid token", () => {
    const middleware = mutationAuthMiddleware(TOKEN);
    const req = {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        origin: "http://evil.example.com",
      },
    };
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(req as any, res as any, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(false);
    expect(res.statusCode).toBe(403);
  });

  test("accepts a same-origin mutation Origin header with a valid token", () => {
    const middleware = mutationAuthMiddleware(TOKEN);
    const req = {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        origin: "http://127.0.0.1:3737",
        host: "127.0.0.1:3737",
      },
    };
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(req as any, res as any, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(true);
  });

  test("rejects a same-host, DIFFERENT-port Origin with a valid token (mt#2538 R1)", () => {
    // The daemon is on :3737; a page on :1234 shares the hostname but is a
    // different origin. The prior hostname-only check let this through.
    const middleware = mutationAuthMiddleware(TOKEN);
    const req = {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        origin: "http://127.0.0.1:1234",
        host: "127.0.0.1:3737",
      },
    };
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(req as any, res as any, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(false);
    expect(res.statusCode).toBe(403);
  });

  test("accepts a mixed-case same-origin Origin header (mt#2538 R1)", () => {
    // Hostnames are case-insensitive; a mixed-case Origin must still match.
    const middleware = mutationAuthMiddleware(TOKEN);
    const req = {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        origin: "http://LocalHost:3737",
        host: "localhost:3737",
      },
    };
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(req as any, res as any, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Trusted HTTPS origin (mt#5617): `tailscale serve --https=9443` terminates TLS
// and forwards plain HTTP to the loopback daemon on :3737. The browser's Origin
// is then https://<host>:9443 while the daemon sees Host <host>:9443 — which
// the http-only same-origin check rejects. An explicit, operator-configured
// trusted HTTPS origin must admit EXACTLY that authority and nothing else.
// ---------------------------------------------------------------------------
describe("trusted HTTPS origin (mt#5617)", () => {
  const TOKEN = "the-real-token";
  const TRUSTED_HOST = "node.tail1234.ts.net:9443";
  const TRUSTED = `https://${TRUSTED_HOST}`;

  function runMutation(
    headers: Record<string, string>,
    trusted: ReadonlySet<string> | undefined = new Set([TRUSTED])
  ): { nextCalled: boolean; status: number | null | undefined } {
    const middleware = mutationAuthMiddleware(TOKEN, trusted);
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(
      { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, ...headers } } as Request,
      res as unknown as Response,
      () => {
        nextCalled = true;
      }
    );
    return { nextCalled, status: res.statusCode };
  }

  test("allows an authenticated mutation from the exact trusted HTTPS origin + Host + port", () => {
    const r = runMutation({ origin: TRUSTED, host: TRUSTED_HOST });
    expect(r.nextCalled).toBe(true);
  });

  test("allows it case-insensitively on the hostname", () => {
    const r = runMutation({
      origin: "https://Node.Tail1234.ts.net:9443",
      host: "NODE.tail1234.ts.net:9443",
    });
    expect(r.nextCalled).toBe(true);
  });

  test("rejects the http scheme on the trusted authority", () => {
    const r = runMutation({
      origin: "http://node.tail1234.ts.net:9443",
      host: TRUSTED_HOST,
    });
    expect(r.nextCalled).toBe(false);
    expect(r.status).toBe(403);
  });

  test("rejects https on a different port (:8443, :443) of the same hostname", () => {
    for (const port of ["8443", "443"]) {
      const r = runMutation({
        origin: `https://node.tail1234.ts.net:${port}`,
        host: `node.tail1234.ts.net:${port}`,
      });
      expect(r.nextCalled).toBe(false);
      expect(r.status).toBe(403);
    }
  });

  test("rejects a trusted Origin when Host does not match it (spoofed Origin / wrong Host)", () => {
    for (const host of ["127.0.0.1:3737", "node.tail1234.ts.net:8443", "evil.example.com:9443"]) {
      const r = runMutation({ origin: TRUSTED, host });
      expect(r.nextCalled).toBe(false);
      expect(r.status).toBe(403);
    }
  });

  test("rejects a different https origin on a different host", () => {
    const r = runMutation({
      origin: "https://evil.example.com:9443",
      host: "evil.example.com:9443",
    });
    expect(r.nextCalled).toBe(false);
    expect(r.status).toBe(403);
  });

  test("an https Origin is rejected when no trusted origin is configured (no implicit trust)", () => {
    const r = runMutation({ origin: TRUSTED, host: TRUSTED_HOST }, new Set());
    expect(r.nextCalled).toBe(false);
    expect(r.status).toBe(403);
  });

  test("still requires auth from a trusted origin", () => {
    const middleware = mutationAuthMiddleware(TOKEN, new Set([TRUSTED]));
    const res = makeFakeResponse();
    let nextCalled = false;
    middleware(
      {
        method: "POST",
        headers: { origin: TRUSTED, host: TRUSTED_HOST },
      } as Request,
      res as unknown as Response,
      () => {
        nextCalled = true;
      }
    );
    expect(nextCalled).toBe(false);
    expect(res.statusCode).toBe(401);
  });

  test("isRequestOriginAllowed (shared with the WS upgrade) honors the same trusted set", () => {
    const fn = isRequestOriginAllowed;
    const trusted = new Set([TRUSTED]);
    expect(fn({ headers: { origin: TRUSTED, host: TRUSTED_HOST } }, trusted)).toBe(true);
    expect(fn({ headers: { origin: TRUSTED, host: "node.tail1234.ts.net:8443" } }, trusted)).toBe(
      false
    );
    expect(fn({ headers: { origin: TRUSTED, host: TRUSTED_HOST } })).toBe(false);
  });

  test("buildTrustedHttpsOriginSet normalizes valid origins", () => {
    const build = buildTrustedHttpsOriginSet;
    expect(typeof build).toBe("function");
    expect([...build(["HTTPS://Node.Tail1234.ts.net:9443"])]).toEqual([TRUSTED]);
    expect([...build([])]).toEqual([]);
  });

  test("buildTrustedHttpsOriginSet rejects malformed / non-origin config", () => {
    const build = buildTrustedHttpsOriginSet;
    const bad = [
      "http://node.ts.net:9443",
      "https://node.ts.net:9443/",
      "https://node.ts.net:9443/path",
      "https://node.ts.net:9443?x=1",
      "https://node.ts.net:9443#f",
      "https://user:pw@node.ts.net:9443",
      "https://node.ts.net",
      "https://*.ts.net:9443",
      "https://:9443",
      "node.ts.net:9443",
      "",
      "not a url",
    ];
    for (const o of bad) {
      expect(() => build([o])).toThrow();
    }
  });
});

describe("HTTPS origin validation", () => {
  const host = "cockpit.example:9443";
  const trusted = new Set([`https://${host}`]);

  test("rejects URL components that a browser Origin cannot contain", () => {
    for (const origin of [
      `https://${host}/path`,
      `https://user@${host}`,
      `https://${host}?query`,
    ]) {
      expect(isRequestOriginAllowed({ headers: { host, origin } }, trusted)).toBe(false);
    }
  });

  test("does not include rejected credentials in configuration diagnostics", () => {
    expect(() => buildTrustedHttpsOriginSet([`https://user:fake@${host}`])).toThrow(
      /^Invalid cockpit\.trustedHttpsOrigins entry: credentials are not allowed$/
    );
  });
});

describe("TLS-only authorities on default ports", () => {
  const hostname = "node.example";
  const trusted = buildTrustedHttpsOriginSet([`https://${hostname}:443`]);

  test("rejects HTTP on port 443 even though HTTPS omits the default port", () => {
    const host = `${hostname}:443`;
    expect(isRequestOriginAllowed({ headers: { host, origin: `http://${host}` } }, trusted)).toBe(
      false
    );
  });

  test("accepts the serialized HTTPS origin with either spelling of its default Host port", () => {
    for (const host of [hostname, `${hostname}:443`]) {
      expect(
        isRequestOriginAllowed({ headers: { host, origin: `https://${hostname}` } }, trusted)
      ).toBe(true);
    }
  });

  test("rejects implicit HTTP port 80 when that port is configured for TLS", () => {
    const trustedPort80 = buildTrustedHttpsOriginSet([`https://${hostname}:80`]);
    expect(
      isRequestOriginAllowed(
        { headers: { host: hostname, origin: `http://${hostname}` } },
        trustedPort80
      )
    ).toBe(false);
  });
});
