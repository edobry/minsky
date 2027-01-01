/**
 * The Conductor reading's authorization boundary, exercised through the REAL
 * cockpit server: route mounting, mutation auth, the dedicated identity
 * listener's marking and the public-deployment carve-out all run together.
 * The assessment is injected, so no local client state is read, and every
 * denial asserts it never reached that injected function.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { request as httpRequest, type Server } from "http";
import type { ProviderAssessment } from "@minsky/domain/capacity/provider-assessment";
import { createCockpitServer } from "./server";
import { CONDUCTOR_CLAUDE_READING_PATH } from "./conductor-claude-reading";
import { startIdentityListeners } from "./tailscale-identity-listeners.test-helpers";

const OTHER_LOGIN = "other@example.com";
const TOKEN = "mt5628-test-token";
const NODE = "node.example.ts.net";
const ORIGIN = `https://${NODE}:9443`;
const SERVE_HOST = `${NODE}:9443`;
const OWNER = "owner@example.com";
const JSON_CT = "application/json";
const LOGIN = "Tailscale-User-Login";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

function assessment(): ProviderAssessment {
  return {
    kind: "assessment",
    provider: "anthropic",
    assessedAt: 1_500,
    horizon: { ms: 90_000, provisional: true },
    collection: { status: "collected" },
    observations: [
      {
        allowance: { limitId: "claude", scope: "all", durationMinutes: 10080 },
        epoch: 1,
        applicability: "applies",
        source: "private-source-name",
        observedAt: 1_000,
        receivedAt: 1_001,
        expiresAt: 91_000,
        freshness: "fresh",
        availability: "answered",
        exhaustion: "none",
        reported: true,
        usedPercent: 40,
        headroomPercent: 60,
        share: null,
        resetAt: 5_000_000,
        timeToResetMs: 1,
        sustainablePace: { kind: "unavailable", reason: "unknown-usage" },
        demandPercentPoints: null,
        gaps: [],
      },
    ],
    accountBinding: "private-binding",
  } as unknown as ProviderAssessment;
}

interface Started {
  identityServer: Server | null;
  port: number;
  identityPort: number;
  calls: () => number;
}

async function start(extra: Record<string, unknown> = {}): Promise<Started> {
  let calls = 0;
  const { port, identityPort, identityServer, close } = await startIdentityListeners({
    buildApp: (backendPort) =>
      createCockpitServer({
        overrideToken: TOKEN,
        extraAllowedHosts: [NODE],
        trustedHttpsOrigins: [ORIGIN],
        tailscaleIdentityApproval: { ownerLogin: OWNER, origin: ORIGIN, backendPort },
        overrideConductorAssess: async () => {
          calls++;
          return assessment();
        },
        ...extra,
      }),
  });
  closers.push(close);
  return { port, identityPort, identityServer, calls: () => calls };
}

function send(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>
): Promise<{ status: number; body: string; setCookie: string[]; caching: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (c: Buffer) => (data += c.toString()));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          body: data,
          setCookie: res.headers["set-cookie"] ?? [],
          caching: res.headers["cache-control"],
        })
      );
    });
    req.on("error", reject);
    req.end(method === "POST" ? "{}" : undefined);
  });
}

function localHeaders(port: number, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Host: `localhost:${port}`,
    Origin: `http://localhost:${port}`,
    "Content-Type": JSON_CT,
    ...extra,
  };
}

function serveHeaders(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const merged: Record<string, string | undefined> = {
    Host: SERVE_HOST,
    Origin: ORIGIN,
    "Content-Type": JSON_CT,
    "Sec-Fetch-Site": "same-origin",
    "X-Forwarded-Proto": "https",
    [LOGIN]: OWNER,
    ...overrides,
  };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(merged)) if (v !== undefined) out[k] = v;
  return out;
}

const post = CONDUCTOR_CLAUDE_READING_PATH;

describe("Conductor Claude reading through the assembled server", () => {
  test("a local browser with the bootstrap cookie reads the projected limits", async () => {
    const s = await start();
    const boot = await send(s.port, "GET", "/api/health", localHeaders(s.port));
    const cookie = boot.setCookie.map((c) => c.split(";")[0]).join("; ");
    expect(cookie).not.toBe("");
    const r = await send(s.port, "POST", post, localHeaders(s.port, { Cookie: cookie }));
    expect(r.status).toBe(200);
    expect(r.body).not.toContain("private-source-name");
    expect(r.body).not.toContain("private-binding");
    expect(JSON.parse(r.body)).toMatchObject({ status: "ok", reading: { provider: "anthropic" } });
    expect(s.calls()).toBe(1);
  });

  test("a local request with no cockpit credential is refused before collection", async () => {
    const s = await start();
    const r = await send(s.port, "POST", post, localHeaders(s.port));
    expect(r.status).toBe(401);
    expect(s.calls()).toBe(0);
  });

  test("a valid token with a forged Host or a cross-origin Origin never collects", async () => {
    const s = await start();
    const auth = { Authorization: `Bearer ${TOKEN}` };
    const forgedHost = await send(
      s.port,
      "POST",
      post,
      localHeaders(s.port, { ...auth, Host: "evil.example" })
    );
    expect(forgedHost.status).toBeGreaterThanOrEqual(400);
    const crossOrigin = await send(
      s.port,
      "POST",
      post,
      localHeaders(s.port, { ...auth, Origin: "http://localhost:9" })
    );
    expect(crossOrigin.status).toBeGreaterThanOrEqual(400);
    expect(s.calls()).toBe(0);
  });

  test("the verified owner reads it on the identity listener without any token", async () => {
    const s = await start();
    const r = await send(s.identityPort, "POST", post, serveHeaders());
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).status).toBe("ok");
    expect(s.calls()).toBe(1);
  });

  test("a non-owner is denied on the identity listener, with or without a valid token", async () => {
    const s = await start();
    for (const overrides of [
      { [LOGIN]: OTHER_LOGIN },
      { [LOGIN]: undefined },
      { "Tailscale-Funnel-Request": "?1" },
    ]) {
      const anon = await send(s.identityPort, "POST", post, serveHeaders(overrides));
      expect([401, 403]).toContain(anon.status);
      const withToken = await send(
        s.identityPort,
        "POST",
        post,
        serveHeaders({ ...overrides, Authorization: `Bearer ${TOKEN}` })
      );
      expect(withToken.status).toBe(403);
    }
    expect(s.calls()).toBe(0);
  });

  test("the ordinary listener cannot impersonate the owner, even with a valid token", async () => {
    const s = await start();
    const forged = await send(s.port, "POST", post, serveHeaders());
    expect(forged.status).toBe(401);
    const forgedWithToken = await send(
      s.port,
      "POST",
      post,
      serveHeaders({ Authorization: `Bearer ${TOKEN}` })
    );
    expect(forgedWithToken.status).toBeGreaterThanOrEqual(400);
    expect(s.calls()).toBe(0);
  });

  test("a proxied local-looking request is refused even with a valid token", async () => {
    const s = await start();
    const r = await send(
      s.port,
      "POST",
      post,
      localHeaders(s.port, { Authorization: `Bearer ${TOKEN}`, "X-Forwarded-For": "100.64.0.9" })
    );
    expect(r.status).toBe(403);
    expect(s.calls()).toBe(0);
  });

  test("the owner grant does not reach other routes", async () => {
    const s = await start();
    const r = await send(s.identityPort, "POST", "/api/conductor/other", serveHeaders());
    expect(r.status).toBe(401);
    expect(s.calls()).toBe(0);
  });

  test("a public deployment does not serve the route", async () => {
    const store = {
      listPasskeys: async () => [{ id: "p1", credentialId: "c1", publicKey: "", counter: 0 }],
      findPasskeyByCredentialId: async () => null,
      insertPasskey: async () => "p1",
      updatePasskeyCounter: async () => {},
      createSession: async () => {},
      findValidSession: async () => ({ id: "s1" }),
      deleteSession: async () => {},
    };
    const s = await start({
      isPublicDeployment: true,
      passkeyStore: store,
      tailscaleIdentityApproval: null,
    });
    const r = await send(s.port, "POST", post, {
      Host: "cockpit.example.app",
      Origin: "https://cockpit.example.app",
      "Content-Type": JSON_CT,
      Authorization: `Bearer ${TOKEN}`,
    });
    expect(r.status).not.toBe(200);
    expect(r.body).not.toContain("anthropic");
    expect(s.calls()).toBe(0);
  });
});

describe("Claude refresh on a private page visit", () => {
  const visit = { "X-Minsky-Conductor-Refresh": "visit" };
  const local = { Authorization: `Bearer ${TOKEN}`, ...visit };
  const due = 301_000;
  const checked = (at: number, extra: Record<string, unknown> = {}) => ({
    ...assessment(),
    assessedAt: at,
    visitDueAt: due,
    automaticChecks: "enabled",
    freshness: { nextCheck: { kind: "waiting" } },
    ...extra,
  });
  const updating = { state: "updating", earliestAt: null };
  const unavailable = { state: "unavailable", earliestAt: null };
  const waiting = { state: "waiting", earliestAt: due };

  test("only a due visit can start a check, shared across authorized listeners", async () => {
    let launches = 0;
    const done = Promise.withResolvers<void>();
    const options = {
      overrideConductorAssess: async () => checked(due),
      overrideConductorRefresh: () => {
        launches++;
        return done.promise;
      },
    };
    const s = await start(options);
    const pub = await start({ ...options, isPublicDeployment: true });
    const denied: [number, string, Record<string, string>][] = [
      [s.port, post, localHeaders(s.port, visit)],
      [s.port, post, localHeaders(s.port, { ...local, Origin: ORIGIN })],
      [s.identityPort, post, serveHeaders({ ...visit, [LOGIN]: OTHER_LOGIN })],
      [s.identityPort, `${post}?refresh=1`, serveHeaders(visit)],
      [pub.port, post, localHeaders(pub.port, local)],
    ];
    const checkDenials = async () => {
      for (const [port, path, headers] of denied) {
        const reply = await send(port, "POST", path, headers);
        expect(reply.status).toBeGreaterThanOrEqual(400);
        expect(reply.body).not.toContain("updating");
      }
    };
    await checkDenials();
    for (const headers of [serveHeaders(), serveHeaders({ "X-Minsky-Conductor-Refresh": "1" })]) {
      const reply = await send(s.identityPort, "POST", post, headers);
      expect(JSON.parse(reply.body).refresh).toEqual(waiting);
    }
    expect(launches).toBe(0);
    try {
      for (const [port, headers] of [
        [s.identityPort, serveHeaders(visit)],
        [s.port, localHeaders(s.port, local)],
        [s.identityPort, serveHeaders()],
      ] as const) {
        const reply = await send(port, "POST", post, headers);
        expect(reply.status).toBe(200);
        expect(reply.caching).toBe("no-store");
        expect(JSON.parse(reply.body)).toMatchObject({
          refresh: updating,
          reading: { observations: [{ observedAt: 1_000 }] },
        });
        expect(reply.body).not.toContain("private-binding");
      }
      await checkDenials();
      expect(launches).toBe(1);
    } finally {
      done.resolve();
    }
    await done.promise;
    const later = await send(s.identityPort, "POST", post, serveHeaders());
    expect(JSON.parse(later.body).refresh).toEqual(waiting);
    expect(launches).toBe(1);
  });

  test("the next poll displays the actual new source time after a completed visit", async () => {
    const written = due + 5_000;
    const nextAllowed = written + 300_000;
    const original = assessment();
    if (original.kind !== "assessment") throw new Error("Expected Claude fixture");
    let reading = checked(due);
    let starts = 0;
    const s = await start({
      overrideConductorAssess: async () => reading,
      overrideConductorRefresh: async () => {
        starts++;
        reading = checked(written + 1_000, {
          visitDueAt: nextAllowed,
          observations: original.observations.map((o) => ({
            ...o,
            observedAt: written,
            receivedAt: written + 1,
            expiresAt: written + original.horizon.ms,
          })),
        });
      },
    });
    const first = await send(s.identityPort, "POST", post, serveHeaders(visit));
    expect(JSON.parse(first.body)).toMatchObject({
      refresh: updating,
      reading: { observations: [{ observedAt: 1_000 }] },
    });
    const next = await send(s.identityPort, "POST", post, serveHeaders());
    expect(JSON.parse(next.body)).toMatchObject({
      refresh: { state: "current", earliestAt: nextAllowed },
      reading: { observations: [{ observedAt: written }] },
    });
    expect(starts).toBe(1);
  });

  test("freshness, spacing, enrollment and unverified evidence gate even marked requests", async () => {
    let launches = 0;
    let snapshot = checked(due);
    const s = await start({
      overrideConductorAssess: async () => snapshot,
      overrideConductorRefresh: async () => {
        launches++;
      },
    });
    const next = async () =>
      JSON.parse((await send(s.identityPort, "POST", post, serveHeaders(visit))).body).refresh;
    snapshot = checked(1_500);
    expect(await next()).toEqual({ state: "current", earliestAt: due });
    snapshot = checked(due - 1);
    expect(await next()).toEqual(waiting);
    for (const state of [
      { automaticChecks: "stopped" },
      { automaticChecks: "unknown" },
      { visitDueAt: undefined },
      { freshness: { nextCheck: { kind: "unavailable", reason: "account-mismatch" } } },
      { collection: { status: "cached", failure: "timeout" } },
    ]) {
      snapshot = checked(due, state);
      expect(await next()).toEqual(unavailable);
    }
    expect(launches).toBe(0);
  });
});

describe("Conductor Codex reading through the assembled server", () => {
  const path = "/api/conductor/codex-reading";
  const auth = { Authorization: `Bearer ${TOKEN}` };
  test("only local authorized requests and the verified Serve owner can read Codex", async () => {
    let calls = 0;
    const s = await start({
      overrideConductorCodex: async () => {
        calls++;
        return { status: "unavailable", reason: "no-reading" };
      },
    });
    for (const [port, headers] of [
      [s.port, localHeaders(s.port, auth)],
      [s.identityPort, serveHeaders()],
    ] as const) {
      const result = await send(port, "POST", path, headers);
      expect(result.status).toBe(503);
      expect(JSON.parse(result.body)).toEqual({ status: "unavailable", reason: "no-reading" });
    }
    expect(calls).toBe(2);
    expect(s.calls()).toBe(0);
  });
  test("never checks a local account for cross-origin, non-owner, spoofed, public or inexact requests", async () => {
    let calls = 0;
    const overrideConductorCodex = async () => {
      calls++;
      return { status: "unavailable", reason: "no-reading" };
    };
    const s = await start({ overrideConductorCodex });
    const pub = await start({ overrideConductorCodex, isPublicDeployment: true });
    for (const [port, url, headers] of [
      [s.port, path, localHeaders(s.port)],
      [s.port, path, localHeaders(s.port, { ...auth, Origin: "http://localhost:9" })],
      [s.port, path, serveHeaders(auth)],
      [s.identityPort, path, serveHeaders({ ...auth, [LOGIN]: OTHER_LOGIN })],
      [s.identityPort, `${path}?account=another`, serveHeaders(auth)],
      [s.port, `${path}/`, localHeaders(s.port, auth)],
      [pub.port, path, localHeaders(pub.port, auth)],
    ] as const)
      expect((await send(port, "POST", url, headers)).status).toBeGreaterThanOrEqual(400);
    expect(calls).toBe(0);
  });
});

describe("Antigravity quota on the private Conductor page", () => {
  const path = "/api/conductor/antigravity-reading";
  const auth = { Authorization: `Bearer ${TOKEN}` };
  async function checkDenials(s: Started, pub: Started) {
    for (const [port, url, headers] of [
      [s.port, path, localHeaders(s.port)],
      [s.port, path, localHeaders(s.port, { ...auth, Origin: "http://localhost:9" })],
      [s.identityPort, path, serveHeaders({ [LOGIN]: OTHER_LOGIN })],
      [s.identityPort, `${path}?account=other`, serveHeaders()],
      [s.port, `${path}/`, localHeaders(s.port, auth)],
      [pub.port, path, localHeaders(pub.port, auth)],
    ] as const) {
      const denied = await send(port, "POST", url, headers);
      expect(denied.status).toBeGreaterThanOrEqual(400);
      expect(denied.body).not.toContain("remainingFraction");
      expect(denied.body).not.toContain('"groups"');
    }
  }

  test("denies public, unsigned, wrong owner, cross-origin and parameterized reads before collecting", async () => {
    let calls = 0;
    const overrideConductorUsage = async () => {
      calls++;
      return null;
    };
    const s = await start({ overrideConductorUsage });
    const pub = await start({ overrideConductorUsage, isPublicDeployment: true });
    await checkDenials(s, pub);
    expect(calls).toBe(0);
  });

  test("measures the owner windows and starts again after a sign-in change, never on public requests", async () => {
    const minute = 60_000;
    const end = Date.UTC(2031, 5, 12, 17);
    let at = end - 30 * minute;
    let marker = "first-fictional-sign-in";
    let reads = 0;
    let samples = 0;
    const options = {
      overrideConductorMeter: {
        now: () => at,
        generation: async () => {
          samples++;
          return marker;
        },
      },
      overrideConductorUsage: async () => {
        reads++;
        const group = (model: string, left: number) => ({
          buckets: [
            {
              id: `${model}-weekly`,
              window: "weekly",
              remaining_fraction: left,
              reset_time: new Date(end + 5000 * minute).toISOString(),
            },
            {
              id: `${model}-5h`,
              window: "5h",
              remaining_fraction: 0.5,
              reset_time: new Date(end + 100 * minute).toISOString(),
            },
          ],
        });
        const groups = [group("gemini", at < end ? 0.5 : 0.25), group("3p", 0.75)];
        return JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } });
      },
    };
    const s = await start(options);
    const pub = await start({ ...options, isPublicDeployment: true });
    await checkDenials(s, pub);
    expect([reads, samples]).toEqual([0, 0]);
    async function owner() {
      const result = await send(s.identityPort, "POST", path, serveHeaders());
      expect(result.status).toBe(200);
      expect(result.caching).toBe("no-store");
      expect(result.body).not.toContain(marker);
      return JSON.parse(result.body);
    }
    for (; at < end; at += minute) await owner();
    const metered = await owner();
    expect(metered.observedAt).toBe(end);
    expect(metered.groups[0].timing.windows[0]).toMatchObject({
      durationMinutes: 10080,
      kind: "runs-out",
      pointsPerHour: 50,
      runsOutAt: end + 30 * minute,
    });
    expect(metered.groups[1].timing.windows[0].reason).toBe("no-use");
    at += minute;
    marker = "second-fictional-sign-in";
    const changed = await owner();
    expect(changed.groups[0].weekly.remainingFraction).toBe(0.25);
    expect(changed.groups[0].timing.windows[0]).toMatchObject({
      kind: "unknown",
      reason: "changed",
      pointsPerHour: null,
      runsOutAt: null,
    });
    expect([reads, samples]).toEqual([32, 64]);
    await checkDenials(s, pub);
    expect([reads, samples]).toEqual([32, 64]);
  });

  function quota(left: number) {
    const buckets = [{ id: "gemini-weekly", window: "weekly", remaining_fraction: left }];
    return JSON.stringify({
      status: "SUCCESS",
      command: { name: "usage", data: { groups: [{ buckets }] } },
    });
  }

  // Visiting Conductor on the phone while the desktop is reading
  // must not spawn a second client. A later visit needs a fresh result.
  test("shares a pending local read with the phone owner and releases it after success", async () => {
    const started = Promise.withResolvers<void>();
    const first = Promise.withResolvers<string>();
    let calls = 0;
    const overrideConductorUsage = async () => {
      calls++;
      started.resolve();
      return calls === 1 ? first.promise : quota(0.2);
    };
    const s = await start({ overrideConductorUsage });
    const pub = await start({ overrideConductorUsage, isPublicDeployment: true });
    if (!s.identityServer) throw new Error("missing identity listener for test");
    const desktop = send(s.port, "POST", path, localHeaders(s.port, auth));
    await started.promise;
    // The JSON request has reached the phone listener before we send the
    // independent denials. No sleep or assumed network round-trip time.
    const arrived = Promise.withResolvers<void>();
    s.identityServer.once("request", (request) => request.once("end", () => arrived.resolve()));
    const phone = send(s.identityPort, "POST", path, serveHeaders());
    await arrived.promise;
    try {
      await checkDenials(s, pub);
      expect(calls).toBe(1);
    } finally {
      first.resolve(quota(0.8));
    }
    const [a, b] = await Promise.all([desktop, phone]);

    expect([a.status, b.status]).toEqual([200, 200]);
    for (const response of [a, b]) expect(response.caching).toBe("no-store");
    expect(calls).toBe(1);
    expect(JSON.parse(b.body)).toEqual(JSON.parse(a.body));
    expect(JSON.parse(b.body).groups[0].weekly.remainingFraction).toBe(0.8);

    const next = await send(s.identityPort, "POST", path, serveHeaders());
    expect(calls).toBe(2);
    expect(JSON.parse(next.body).groups[0].weekly.remainingFraction).toBe(0.2);
  });

  test("discards failures and empty results without revealing any source error", async () => {
    let calls = 0;
    const s = await start({
      overrideConductorUsage: async () => {
        calls++;
        if (calls === 1) throw new Error("private diagnostic");
        return calls === 2 ? null : quota(0.9);
      },
    });
    for (const attempt of [1, 2]) {
      const answer = await send(s.identityPort, "POST", path, serveHeaders());
      expect(calls).toBe(attempt);
      expect(answer.status).toBe(503);
      expect(answer.caching).toBe("no-store");
      expect(JSON.parse(answer.body)).toEqual({ status: "unavailable" });
    }
    const after = await send(s.identityPort, "POST", path, serveHeaders());
    expect(after.status).toBe(200);
    expect(JSON.parse(after.body).groups[0].weekly.remainingFraction).toBe(0.9);
  });

  test("returns only sanitized groups and read time to both owner paths", async () => {
    const buckets = [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.35 },
      {
        id: "gemini-5h",
        window: "5h",
        remaining_fraction: 0.2,
        reset_time: "2000-01-01T00:00:00Z",
      },
    ];
    const s = await start({
      overrideConductorUsage: async () =>
        JSON.stringify({
          status: "SUCCESS",
          account: "private",
          command: { name: "usage", data: { groups: [{ buckets }] } },
        }),
    });
    for (const [port, headers] of [
      [s.port, localHeaders(s.port, auth)],
      [s.identityPort, serveHeaders()],
    ] as const) {
      const result = await send(port, "POST", path, headers);
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toEqual({
        observedAt: expect.any(Number),
        groups: [
          {
            models: "Gemini",
            expired: ["fiveHour"],
            weekly: { remainingFraction: 0.35, resetsAt: null },
            fiveHour: null,
            availability: "unknown",
          },
          {
            models: "Claude and GPT",
            expired: [],
            weekly: null,
            fiveHour: null,
            availability: "unknown",
          },
        ],
      });
    }
  });
});

describe("Grok Build quota on the private Conductor page", () => {
  const path = "/api/conductor/grok-reading";
  const observedAt = Date.parse("2026-06-10T12:00:00Z");
  const auth = { Authorization: `Bearer ${TOKEN}` };

  test("checks both listeners before starting the CLI and returns only the projected quota", async () => {
    let calls = 0;
    const overrideGrokUsage = async () => {
      calls++;
      return JSON.stringify({
        status: "ok",
        plan: "Premium",
        source: "private-marker",
        period: "weekly",
        usedPercent: 40,
        resetsAt: new Date(observedAt + 3_600_000).toISOString(),
        payAsYouGo: { mode: "disabled" },
        partialFailure: null,
        user: "private-marker",
      });
    };
    const s = await start({ overrideGrokUsage, overrideGrokNow: () => observedAt });
    const pub = await start({ overrideGrokUsage, isPublicDeployment: true });
    for (const [port, url, headers] of [
      [s.port, path, localHeaders(s.port)],
      [s.port, path, localHeaders(s.port, { ...auth, Origin: "http://localhost:9" })],
      [s.identityPort, path, serveHeaders({ [LOGIN]: OTHER_LOGIN })],
      [s.identityPort, `${path}?other=1`, serveHeaders()],
      [pub.port, path, localHeaders(pub.port, auth)],
    ] as const) {
      expect((await send(port, "POST", url, headers)).status).toBeGreaterThanOrEqual(400);
    }
    expect(calls).toBe(0);
    for (const [port, headers] of [
      [s.port, localHeaders(s.port, auth)],
      [s.identityPort, serveHeaders()],
    ] as const) {
      const reply = await send(port, "POST", path, headers);
      expect(reply.status).toBe(200);
      expect(reply.caching).toBe("no-store");
      expect(JSON.parse(reply.body)).toMatchObject({
        plan: "Premium",
        source: "grok-cli",
        observedAt,
        weekly: { remainingFraction: 0.6 },
        includedOnly: true,
      });
      expect(reply.body).not.toContain("private-marker");
    }
    expect(calls).toBe(2);
  });

  test("does not disclose local diagnostic text or treat a failure as a zero balance", async () => {
    const s = await start({
      overrideGrokUsage: async () => {
        throw new Error("private-marker");
      },
    });
    const reply = await send(s.port, "POST", path, localHeaders(s.port, auth));
    expect(reply.status).toBe(503);
    expect(JSON.parse(reply.body)).toEqual({ status: "unavailable" });
  });
});
