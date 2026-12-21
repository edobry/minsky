import { describe, expect, test } from "bun:test";
import type { ProviderAssessment } from "@minsky/domain/capacity/provider-assessment";
import {
  CONDUCTOR_CLAUDE_READING_PATH,
  createConductorClaudeReadingHandler,
  evaluateConductorAccess,
  projectClaudeReading,
  type ConductorAccessRequest,
} from "./conductor-claude-reading";
import {
  markTailscaleIdentityListenerRequest,
  type TailscaleIdentityApprovalPolicy,
} from "./tailscale-identity-approval";

const JSON_TYPE = "application/json";
const LOGIN_HEADER = "tailscale-user-login";
const MAIN_PORT = 3737;
const DEDICATED_PORT = 3738;
const policy: TailscaleIdentityApprovalPolicy = {
  ownerLogin: "owner@example.com",
  origin: "https://mac.tail1234.ts.net:9443",
  authority: "mac.tail1234.ts.net:9443",
  backendPort: DEDICATED_PORT,
};

function localReq(over: Partial<ConductorAccessRequest> = {}): ConductorAccessRequest {
  return {
    method: "POST",
    path: CONDUCTOR_CLAUDE_READING_PATH,
    originalUrl: CONDUCTOR_CLAUDE_READING_PATH,
    headers: {
      host: `localhost:${MAIN_PORT}`,
      origin: `http://localhost:${MAIN_PORT}`,
      "content-type": JSON_TYPE,
    },
    socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: MAIN_PORT },
    ...over,
  };
}

function remoteReq(over: Partial<ConductorAccessRequest> = {}): ConductorAccessRequest {
  const req: ConductorAccessRequest = {
    method: "POST",
    path: CONDUCTOR_CLAUDE_READING_PATH,
    originalUrl: CONDUCTOR_CLAUDE_READING_PATH,
    headers: {
      host: policy.authority,
      origin: policy.origin,
      "x-forwarded-proto": "https",
      "content-type": JSON_TYPE,
      [LOGIN_HEADER]: policy.ownerLogin,
    },
    socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: DEDICATED_PORT },
    ...over,
  };
  markTailscaleIdentityListenerRequest(req);
  return req;
}

const ctx = { mainPort: MAIN_PORT, identityPolicy: policy };

describe("evaluateConductorAccess: direct local", () => {
  test("admits a loopback browser on the main listener", () => {
    expect(evaluateConductorAccess(localReq(), ctx)).toEqual({ allowed: true, via: "local" });
  });

  test("rejects a forged Host", () => {
    const req = localReq({
      headers: {
        host: "evil.example",
        origin: "http://evil.example",
        "content-type": JSON_TYPE,
      },
    });
    expect(evaluateConductorAccess(req, ctx).allowed).toBe(false);
  });

  test("rejects a missing or mismatched Origin", () => {
    const base = localReq();
    const { origin: _o, ...noOrigin } = base.headers;
    expect(evaluateConductorAccess({ ...base, headers: noOrigin }, ctx).allowed).toBe(false);
    const cross = { ...base.headers, origin: "http://localhost:9999" };
    expect(evaluateConductorAccess({ ...base, headers: cross }, ctx).allowed).toBe(false);
  });

  test.each(["x-forwarded-for", "forwarded", "via", "x-real-ip", "x-forwarded-host"])(
    "rejects a proxied request (%s)",
    (marker) => {
      const base = localReq();
      const req = { ...base, headers: { ...base.headers, [marker]: "1.2.3.4" } };
      expect(evaluateConductorAccess(req, ctx).allowed).toBe(false);
    }
  );

  test("rejects a Tailscale identity header on the ordinary listener", () => {
    const base = localReq();
    const req = {
      ...base,
      headers: { ...base.headers, [LOGIN_HEADER]: policy.ownerLogin },
    };
    expect(evaluateConductorAccess(req, ctx).allowed).toBe(false);
  });

  test("rejects a second device (non-loopback peer) and a missing peer", () => {
    const base = localReq();
    expect(
      evaluateConductorAccess(
        { ...base, socket: { ...base.socket, remoteAddress: "192.168.1.9" } },
        ctx
      ).allowed
    ).toBe(false);
    expect(
      evaluateConductorAccess(
        { ...base, socket: { ...base.socket, remoteAddress: undefined } },
        ctx
      ).allowed
    ).toBe(false);
  });

  test("rejects the wrong port, method, and a non-exact route", () => {
    const base = localReq();
    expect(
      evaluateConductorAccess({ ...base, socket: { ...base.socket, localPort: 1 } }, ctx).allowed
    ).toBe(false);
    expect(evaluateConductorAccess({ ...base, method: "GET" }, ctx).allowed).toBe(false);
    expect(evaluateConductorAccess({ ...base, originalUrl: `${base.path}?x=1` }, ctx).allowed).toBe(
      false
    );
  });
});

describe("evaluateConductorAccess: verified Tailscale owner", () => {
  test("admits the configured owner on the dedicated listener", () => {
    expect(evaluateConductorAccess(remoteReq(), ctx)).toEqual({ allowed: true, via: "tailscale" });
  });

  test("denies when no identity policy is configured", () => {
    expect(evaluateConductorAccess(remoteReq(), { ...ctx, identityPolicy: null }).allowed).toBe(
      false
    );
  });

  test("denies another login, a missing login and a funnel request", () => {
    const base = remoteReq();
    const withHeaders = (h: Record<string, string>) =>
      remoteReq({ headers: { ...base.headers, ...h } });
    expect(
      evaluateConductorAccess(withHeaders({ [LOGIN_HEADER]: "other@example.com" }), ctx).allowed
    ).toBe(false);
    const { [LOGIN_HEADER]: _l, ...noLogin } = base.headers;
    expect(evaluateConductorAccess(remoteReq({ headers: noLogin }), ctx).allowed).toBe(false);
    expect(
      evaluateConductorAccess(withHeaders({ "tailscale-funnel-request": "?1" }), ctx).allowed
    ).toBe(false);
  });

  test("denies a wrong origin or host", () => {
    const base = remoteReq();
    expect(
      evaluateConductorAccess(
        remoteReq({ headers: { ...base.headers, origin: "https://evil.example" } }),
        ctx
      ).allowed
    ).toBe(false);
    expect(
      evaluateConductorAccess(
        remoteReq({ headers: { ...base.headers, host: "evil.example" } }),
        ctx
      ).allowed
    ).toBe(false);
  });

  test("the ordinary listener cannot impersonate the Serve listener", () => {
    const forged = remoteReq();
    const unmarked: ConductorAccessRequest = {
      ...forged,
      headers: { ...forged.headers },
      socket: { ...forged.socket },
    };
    expect(evaluateConductorAccess(unmarked, ctx).allowed).toBe(false);
    const onMainPort: ConductorAccessRequest = remoteReq({
      socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: MAIN_PORT },
    });
    expect(evaluateConductorAccess(onMainPort, ctx).allowed).toBe(false);
  });

  test("denies another path on the identity listener", () => {
    expect(
      evaluateConductorAccess(remoteReq({ path: "/api/other", originalUrl: "/api/other" }), ctx)
        .allowed
    ).toBe(false);
  });
});

function observation(over: Record<string, unknown> = {}) {
  return {
    allowance: { limitId: "claude", scope: "all", durationMinutes: 300 },
    epoch: 4,
    applicability: "applies",
    source: "secret-source",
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
    gaps: ["missing-demand", "account-secret-xyz"],
    ...over,
  };
}

function assessment(over: Record<string, unknown> = {}): ProviderAssessment {
  return {
    kind: "assessment",
    provider: "anthropic",
    assessedAt: 1_500,
    horizon: { ms: 90_000, provisional: true },
    collection: { status: "collected" },
    observations: [observation()],
    freshness: { leaked: "freshness-report" },
    scenario: { leaked: "scenario" },
    confidence: "x",
    action: { kind: "wait", explanation: "private /Users/someone/.claude" },
    plan: { observed: "max", observedAt: 1 },
    accountBinding: "acct-binding-123",
    ...over,
  } as unknown as ProviderAssessment;
}

describe("projectClaudeReading", () => {
  test("keeps only the whitelisted fields", () => {
    const result = projectClaudeReading(assessment());
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(Object.keys(result.reading).sort()).toEqual([
      "assessedAt",
      "collection",
      "kind",
      "observations",
      "provider",
    ]);
    expect(Object.keys(result.reading.observations[0] ?? {}).sort()).toEqual([
      "allowance",
      "applicability",
      "availability",
      "demandPercentPoints",
      "expiresAt",
      "freshness",
      "gaps",
      "headroomPercent",
      "observedAt",
      "reported",
      "resetAt",
      "share",
      "usedPercent",
    ]);
    const text = JSON.stringify(result);
    for (const leaked of [
      "secret-source",
      "account-secret-xyz",
      "acct-binding-123",
      "/Users/",
      "freshness-report",
      "scenario",
    ]) {
      expect(text).not.toContain(leaked);
    }
  });

  test("restricts gaps to known codes", () => {
    const result = projectClaudeReading(assessment());
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.reading.observations[0]?.gaps).toEqual(["missing-demand"]);
  });

  test.each([
    ["identity-unavailable", "not-signed-in"],
    ["identity-missing", "not-signed-in"],
    ["identity-conflict", "not-signed-in"],
    ["unknown-account", "not-signed-in"],
    ["no-reading", "no-reading"],
    ["collector-failed", "unavailable"],
    ["timeout", "unavailable"],
  ] as const)("maps unknown reason %s to %s without echoing text", (reason, expected) => {
    const result = projectClaudeReading({
      kind: "unknown",
      provider: "anthropic",
      assessedAt: 1,
      reason,
      explanation: "/Users/someone/secret",
    } as unknown as ProviderAssessment);
    expect(result).toEqual({ status: "unavailable", reason: expected });
  });

  test("refuses a non-Anthropic assessment", () => {
    expect(projectClaudeReading(assessment({ provider: "openai" }))).toEqual({
      status: "unavailable",
      reason: "unavailable",
    });
  });
});

interface Captured {
  status: number;
  body: unknown;
  headers: Record<string, string>;
}

function fakeRes(): { res: never; out: Captured } {
  const out: Captured = { status: 200, body: undefined, headers: {} };
  const res = {
    setHeader(name: string, value: string) {
      out.headers[name.toLowerCase()] = value;
      return res;
    },
    status(code: number) {
      out.status = code;
      return res;
    },
    json(body: unknown) {
      out.body = body;
      return res;
    },
  };
  return { res: res as never, out };
}

describe("handler", () => {
  test("rejects before collection and returns no-store", async () => {
    let collected = 0;
    const handler = createConductorClaudeReadingHandler({
      mainPort: MAIN_PORT,
      identityPolicy: policy,
      assess: async () => {
        collected++;
        return assessment();
      },
    });
    const base = localReq();
    const { res, out } = fakeRes();
    await handler({ ...base, headers: { ...base.headers, host: "evil.example" } } as never, res);
    expect(out.status).toBe(403);
    expect(out.body).toEqual({ status: "denied" });
    expect(out.headers["cache-control"]).toBe("no-store");
    expect(collected).toBe(0);
  });

  test("serves a projected reading to an admitted local request", async () => {
    const handler = createConductorClaudeReadingHandler({
      mainPort: MAIN_PORT,
      identityPolicy: policy,
      assess: async () => assessment(),
    });
    const { res, out } = fakeRes();
    await handler(localReq() as never, res);
    expect(out.status).toBe(200);
    expect((out.body as { status: string }).status).toBe("ok");
    expect(out.headers["cache-control"]).toBe("no-store");
  });

  test("an unavailable reading is a fixed 503", async () => {
    const handler = createConductorClaudeReadingHandler({
      mainPort: MAIN_PORT,
      identityPolicy: policy,
      assess: async () =>
        ({
          kind: "unknown",
          provider: "anthropic",
          assessedAt: 1,
          reason: "identity-unavailable",
          explanation: "x",
        }) as unknown as ProviderAssessment,
    });
    const { res, out } = fakeRes();
    await handler(localReq() as never, res);
    expect(out.status).toBe(503);
    expect(out.body).toEqual({ status: "unavailable", reason: "not-signed-in" });
  });

  test("a thrown error never leaks its message", async () => {
    const handler = createConductorClaudeReadingHandler({
      mainPort: MAIN_PORT,
      identityPolicy: policy,
      assess: async () => {
        throw new Error("token sk-secret at /Users/x");
      },
    });
    const { res, out } = fakeRes();
    await handler(localReq() as never, res);
    expect(out.status).toBe(500);
    expect(JSON.stringify(out.body)).not.toContain("sk-secret");
    expect(out.body).toEqual({ status: "unavailable", reason: "unavailable" });
  });

  test("a valid cockpit token alone does not admit a non-owner on the identity listener", async () => {
    let collected = 0;
    const handler = createConductorClaudeReadingHandler({
      mainPort: MAIN_PORT,
      identityPolicy: policy,
      assess: async () => {
        collected++;
        return assessment();
      },
    });
    const base = remoteReq();
    const { [LOGIN_HEADER]: _l, ...noLogin } = base.headers;
    const req = remoteReq({ headers: { ...noLogin, authorization: "Bearer valid-token" } });
    const { res, out } = fakeRes();
    await handler(req as never, res);
    expect(out.status).toBe(403);
    expect(collected).toBe(0);
  });
});
