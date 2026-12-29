import { describe, expect, test } from "bun:test";
import { DAY_LIMIT } from "@minsky/domain/capacity/claude-refresh";
import {
  createVisitRefresh,
  createVisitRequest,
  visitTiming,
  type VisitHost,
} from "./conductor-claude-refresh";
import { CLAUDE_USAGE_SOURCE } from "@minsky/domain/capacity/claude-source";
import type { CapacityCollectRequest, CapacitySnapshot } from "@minsky/domain/capacity/collector";
import { scanClaudePromotionNotice } from "@minsky/domain/capacity/local-sources";
import { accountBindingFor, type PromotionEvent } from "@minsky/domain/capacity/promotions";
import {
  assessProviderCapacity,
  ClaudeVersionProbeError,
  type ProviderAssessment,
} from "@minsky/domain/capacity/provider-assessment";
import type { RefreshPolicyState } from "@minsky/domain/capacity/refresh-eligibility";
import { answerOf } from "@minsky/domain/capacity/snapshot-cache";
import {
  CONDUCTOR_CLAUDE_READING_PATH,
  claudePromotionNotice,
  createConductorClaudeReadingHandler,
  evaluateConductorAccess,
  projectClaudeReading,
  type ConductorAccessRequest,
  type PromotionNoticeDeps,
} from "./conductor-claude-reading";
import { clock, pass } from "@minsky/shared/test-support/fake-clock";
import { createVersionRunner, readClaudeVersion } from "../adapters/shared/commands/capacity";
import { createCachedVersionReader } from "./conductor-claude-version";
import {
  markTailscaleIdentityListenerRequest,
  type TailscaleIdentityApprovalPolicy,
} from "./tailscale-identity-approval";

const COLLECTOR_FAILED = "collector-failed";
const VERSION_INTERRUPTED = "version-interrupted";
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
    [COLLECTOR_FAILED, "unavailable"],
    ["timeout", "unavailable"],
    ["version-timeout", "unavailable"],
    [VERSION_INTERRUPTED, "unavailable"],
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

  test("adds the stored reading of unused limit resets, with its age", async () => {
    const binding = "0123456789abcdef";
    const assessed = {
      ...assessment(),
      resets: { accountBinding: binding },
    } as unknown as ProviderAssessment;
    const zero = {
      kind: "known" as const,
      readAt: assessed.assessedAt - 60_000,
      source: "claude-usage-page",
      offers: [],
    };
    const asked: string[] = [];
    const handler = createConductorClaudeReadingHandler({
      mainPort: MAIN_PORT,
      identityPolicy: policy,
      assess: async () => assessed,
      resetOffers: async (accountBinding) => {
        asked.push(accountBinding);
        return { latest: zero, lastKnown: zero, uses: [] };
      },
    });
    const { res, out } = fakeRes();
    await handler(localReq() as never, res);
    expect(out.status).toBe(200);
    expect(asked).toEqual([binding]);
    expect((out.body as { resetOffers?: unknown }).resetOffers).toMatchObject({
      status: "current",
      reading: { count: 0, ageMs: 60_000, stale: false },
    });
  });

  test("without a store of readings the result carries none", async () => {
    const handler = createConductorClaudeReadingHandler({
      mainPort: MAIN_PORT,
      identityPolicy: policy,
      assess: async () => assessment(),
    });
    const { res, out } = fakeRes();
    await handler(localReq() as never, res);
    expect(out.body).not.toHaveProperty("resetOffers");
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

  test("a thrown error never leaks its message or name", async () => {
    const events: unknown[] = [];
    const handler = createConductorClaudeReadingHandler({
      onFailure: (event) => events.push(event),
      mainPort: MAIN_PORT,
      identityPolicy: policy,
      assess: async () => {
        throw Object.assign(new Error("token sk-secret at /Users/x"), { name: "private" });
      },
    });
    const { res, out } = fakeRes();
    await handler(localReq() as never, res);
    expect(out.status).toBe(500);
    expect(events).toEqual([{ stage: "unexpected" }]);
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

// Owner-bound automatic-check state. Every edge is injected: collection, the
// ledger state and the clock. No file, account, provider or client is touched.
const UNEXPECTED = "unexpected-command" as const;
const NOW = Date.UTC(2026, 11, 21, 22, 40, 0);
const OWNER = "0193a3b4-5c6d-7e8f-9a0b-1c2d3e4f5a6b";
const OTHER = "0193a3b4-5c6d-7e8f-9a0b-000000000000";
function collect(account: string, fetchedAt?: number, observedAt = NOW - 3 * 3_600_000) {
  return async (request: CapacityCollectRequest): Promise<CapacitySnapshot> => {
    const readings = [
      {
        provider: request.provider,
        accountRef: account,
        limitId: "claude",
        scope: "all",
        durationMinutes: 10_080,
        source: CLAUDE_USAGE_SOURCE,
        usedPercent: 20,
        // Default to old evidence: an enabled state must not imply a fresh reading.
        observedAt,
        resetAt: NOW + 48 * 3_600_000,
        receivedAt: observedAt,
        share: null,
        epoch: 0,
      },
    ];
    return {
      kind: "collected",
      provider: request.provider,
      accountRef: account,
      ...(fetchedAt === undefined ? {} : { liveFetch: { workerPath: true, fetchedAt } }),
      readings,
      accountState: { latestAnswer: answerOf(readings), boundaries: {} },
    };
  };
}

function ledger(over: Partial<RefreshPolicyState> = {}): RefreshPolicyState {
  return {
    enabled: true,
    halted: null,
    account: OWNER,
    attempts: [NOW - 60_000],
    failures: 0,
    checkedAt: NOW - 60_000,
    observedAt: NOW - 3 * 3_600_000,
    enrolled: true,
    ...over,
  };
}

function assessWith(
  state: RefreshPolicyState | "unreadable" | null | (() => never),
  signedIn = OWNER,
  fetchedAt?: number,
  observedAt?: number
): () => Promise<ProviderAssessment> {
  return () =>
    assessProviderCapacity(
      { provider: "anthropic", model: "fable" },
      {
        caller: { kind: "local", env: {} },
        claudeVersion: async () => "2.1.353",
        collect: collect(signedIn, fetchedAt, observedAt),
        refreshPolicy: async () => (typeof state === "function" ? state() : state),
        now: () => NOW,
      }
    );
}

async function checksFor(
  state: Parameters<typeof assessWith>[0],
  signedIn = OWNER
): Promise<unknown> {
  const result = projectClaudeReading(await assessWith(state, signedIn)());
  return result.status === "ok" ? result.automaticChecks : `unavailable:${result.reason}`;
}

describe("private Claude availability", () => {
  const version = "2.1.353";
  const timeout = "version-timeout";
  const unavailable = { status: "unavailable", reason: "unavailable" };

  function fixture(readVersion: () => Promise<string | null>) {
    const claudeVersion = createCachedVersionReader({
      locate: () => "/bin/claude",
      identify: () => "one-stamp",
      readVersion,
    });
    const failures: unknown[] = [];
    let collections = 0;
    const handler = createConductorClaudeReadingHandler({
      ...ctx,
      onFailure: (event) => failures.push(event),
      assess: () =>
        assessProviderCapacity(
          { provider: "anthropic", model: "fable" },
          {
            caller: { kind: "local", env: {} },
            claudeVersion,
            collect: (request) => {
              collections++;
              return collect(OWNER)(request);
            },
            refreshPolicy: async () => ledger({ halted: "incomplete" }),
            now: () => NOW,
          }
        ),
    });
    const request = async (req: ConductorAccessRequest) => {
      const { res, out } = fakeRes();
      await handler(req, res);
      return out;
    };
    return { request, failures, collections: () => collections };
  }

  /** Model a single busy startup resource. Every process does the same work.
   * Only the production runner can decide that a process has timed out. */
  async function concurrentReads(serviceMs: number, share: boolean) {
    clock.useFakeTimers();
    try {
      let free = Promise.resolve();
      let probes = 0;
      let killed = 0;
      const run = createVersionRunner(() => {
        probes++;
        const exit = Promise.withResolvers<number>();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let cancelled = false;
        const stdout = new ReadableStream<Uint8Array>({
          start(controller) {
            const start = free;
            free = exit.promise.then(() => undefined);
            void start.then(() => {
              if (cancelled) return;
              timer = setTimeout(() => {
                controller.enqueue(new TextEncoder().encode(version));
                controller.close();
                exit.resolve(0);
              }, serviceMs);
            });
          },
        });
        return {
          stdout,
          exited: exit.promise,
          kill() {
            cancelled = true;
            killed++;
            if (timer !== undefined) clearTimeout(timer);
            exit.resolve(1);
          },
        };
      });
      const read = () => readClaudeVersion(run);
      const local = fixture(read);
      const remote = share ? local : fixture(read);
      const reads = Promise.all([local.request(localReq()), remote.request(remoteReq())]);
      // Advance through both possible completions and the real two-second deadline.
      await pass(2_500, { stepMs: 100 });
      return {
        statuses: (await reads).map((r) => r.status),
        failures: share ? local.failures : [...local.failures, ...remote.failures],
        collections: local.collections() + (share ? 0 : remote.collections()),
        probes,
        killed,
      };
    } finally {
      clock.useRealTimers();
    }
  }

  test("two independent cold probes can finish when both fit the deadline", async () => {
    expect(await concurrentReads(800, false)).toEqual({
      statuses: [200, 200],
      failures: [],
      collections: 2,
      probes: 2,
      killed: 0,
    });
  });

  test("two serialized 1.2s startups exceed the probe deadline while either alone fits", async () => {
    expect(await concurrentReads(1_200, false)).toEqual({
      statuses: [200, 503],
      failures: [{ stage: timeout }],
      collections: 1,
      probes: 2,
      killed: 1,
    });
  });

  test("simultaneous owners share a cold probe and each verifies the account", async () => {
    expect(await concurrentReads(1_200, true)).toEqual({
      statuses: [200, 200],
      failures: [],
      collections: 2,
      probes: 1,
      killed: 0,
    });
  });

  test("a shared timeout reports the stage privately and the next owner read recovers", async () => {
    let probes = 0;
    const { request, failures, collections } = fixture(async () => {
      if (++probes === 1) throw new ClaudeVersionProbeError(timeout);
      return version;
    });

    const reads = await Promise.all([request(remoteReq()), request(localReq())]);

    for (const read of reads) {
      expect(read.status).toBe(503);
      expect(read.body).toEqual(unavailable);
    }
    expect(collections()).toBe(0);
    expect(await request(remoteReq())).toMatchObject({
      status: 200,
      body: { status: "ok", automaticChecks: "stopped" },
    });
    expect(collections()).toBe(1);
    expect(probes).toBe(2);
    expect(failures).toEqual([{ stage: timeout }, { stage: timeout }]);
  });

  test.each([
    [VERSION_INTERRUPTED, VERSION_INTERRUPTED],
    ["unsupported-version", "unsupported-version"],
    ["store-unavailable", "store-unavailable"],
    ["timeout", "collection-timeout"],
    ["malformed", "local-source"],
    [COLLECTOR_FAILED, COLLECTOR_FAILED],
    ["private unknown reason", "assessment"],
  ])("records only a closed failure stage for %s", async (reason, stage) => {
    const events: unknown[] = [];
    const handler = createConductorClaudeReadingHandler({
      ...ctx,
      assess: async () => assessment({ kind: "unknown", reason, explanation: "private text" }),
      onFailure: (event) => events.push(event),
    });
    const { res, out } = fakeRes();

    await handler(localReq(), res);

    expect(out.status).toBe(503);
    expect(out.body).toEqual(unavailable);
    expect(events).toEqual([{ stage }]);
  });
});

describe("eligibility for a fresh Claude reading on a visit", () => {
  const minute = 60_000;
  const later = (minutes: number) => ({
    state: "waiting" as const,
    earliestAt: NOW + minutes * minute,
  });
  const noCheck = () => {
    throw new Error("unexpected check");
  };
  const blocked = createVisitRefresh(noCheck, noCheck);
  async function from(state: RefreshPolicyState | "unreadable" | null) {
    const fetchedAt = NOW - 3 * 3_600_000;
    return visitTiming(await assessWith(state, OWNER, fetchedAt)(), state, fetchedAt);
  }

  test("a newer worker cache fetch delays a visit even when the displayed model is old", async () => {
    const state = ledger({ attempts: [] });
    const fetchedAt = NOW - 2 * minute;
    const assessment = await assessWith(state, OWNER, fetchedAt)();
    expect(blocked(visitTiming(assessment, state, fetchedAt), true)).toEqual(later(3));
  });

  test("reports the next possible request, respecting attempts, backoff and daily cap", async () => {
    expect(blocked(await from(ledger()), true)).toEqual(later(4));
    expect(blocked(await from(ledger({ failures: 2 })), true)).toEqual(later(19));
    const attempts = Array.from({ length: DAY_LIMIT }, (_, i) => NOW - (DAY_LIMIT - i) * minute);
    expect(blocked(await from(ledger({ attempts })), true)).toEqual(later(24 * 60 - DAY_LIMIT));
  });

  test("does not use another login, disabled checks, unreadable state or a missing enrollment", async () => {
    const unverified = visitTiming(await assessWith(ledger())(), ledger(), null);
    expect(blocked(unverified, true)).toEqual({ state: "unavailable", earliestAt: null });
    for (const state of [
      ledger({ account: OTHER }),
      ledger({ enabled: false }),
      ledger({ enrolled: false }),
      ledger({ halted: UNEXPECTED }),
      "unreadable" as const,
      null,
    ]) {
      expect(blocked(await from(state), true)).toEqual({ state: "unavailable", earliestAt: null });
    }
  });

  test("only a live bounded reservation changes the private display during a check", async () => {
    const start = NOW - 1_000;
    const active = ledger({ halted: "incomplete", checkedAt: start, attempts: [start] });
    const payload = (over: Record<string, unknown> = {}) =>
      JSON.stringify({
        ...active,
        enrolled: undefined,
        pin: ["/fixture/claude", "file", "2.1.353"],
        outcome: "refreshed",
        gate: "wait",
        clientPid: 71521,
        ...over,
      });
    let probes = 0;
    const reading = async (
      state: RefreshPolicyState,
      raw: string,
      signedIn = OWNER,
      alive = true
    ) =>
      visitTiming(await assessWith(state, signedIn, NOW - 1000)(), state, NOW - 1000, {
        raw,
        alive: (pid) => {
          probes++;
          return pid === 71521 && alive;
        },
      });
    const handler = createConductorClaudeReadingHandler({
      ...ctx,
      assess: () => reading(active, payload()),
      requestRefresh: noCheck,
    });
    const owner = fakeRes();
    await handler(remoteReq() as never, owner.res);
    expect(owner.out.status).toBe(200);
    expect(owner.out.body).toMatchObject({
      status: "ok",
      automaticChecks: "unknown",
      refresh: { state: "updating", earliestAt: null },
    });
    expect(JSON.stringify(owner.out.body)).not.toMatch(
      /71521|clientPid|incomplete|attempts|fixture|0193a3b4/
    );
    expect(probes).toBe(1);
    const denied = fakeRes();
    await handler(
      remoteReq({
        headers: { ...remoteReq().headers, [LOGIN_HEADER]: "stranger@example.com" },
      }) as never,
      denied.res
    );
    expect(denied.out.status).toBe(403);
    expect(probes).toBe(1);
    const stale = NOW - 3600_000;
    for (const [state, raw, who] of [
      [active, "{", OWNER],
      [active, payload({ clientPid: undefined }), OWNER],
      [active, payload({ account: OTHER }), OWNER],
      [active, payload(), OTHER],
      [{ ...active, enabled: false }, payload({ enabled: false }), OWNER],
      [{ ...active, enrolled: false }, payload(), OWNER],
      [ledger({ halted: "auth" }), payload({ halted: "auth" }), OWNER],
      [active, payload({ checkedAt: NOW - 2000 }), OWNER],
      [
        { ...active, attempts: [stale], checkedAt: stale },
        payload({ attempts: [stale], checkedAt: stale }),
        OWNER,
      ],
      [
        { ...active, attempts: [NOW + 1], checkedAt: NOW + 1 },
        payload({ attempts: [NOW + 1], checkedAt: NOW + 1 }),
        OWNER,
      ],
    ] as const) {
      const result = await reading(state, raw, who);
      expect(blocked(result, true).state).toBe("unavailable");
    }
    expect(probes).toBe(1);
    const ended = await reading(active, payload(), OWNER, false);
    expect(projectClaudeReading(ended)).toMatchObject({ automaticChecks: "stopped" });
    expect(blocked(ended, true).state).toBe("unavailable");
    expect(probes).toBe(2);
    expect(active.halted).toBe("incomplete");
    // A new fetch time alone does not make the original three-hour-old counter fresh.
    expect(blocked(await reading(ledger(), payload({ halted: null })), false).state).toBe(
      "waiting"
    );
    const fresh = ledger({ observedAt: NOW - 1000 });
    const assessment = await assessWith(fresh, OWNER, NOW - 1000, NOW - 1000)();
    expect(blocked(visitTiming(assessment, fresh, NOW - 1000), false).state).toBe("current");
  });

  // mt#6546: a source-shaped directory can lack the collector or run inside a bundle.
  const bun = "/opt/bin/bun";
  const helper = "/checkout/scripts/refresh-claude-usage.ts";
  function launchFixture(overrides: Partial<VisitHost>) {
    const launches: string[][] = [];
    const start = createVisitRequest({
      directory: "/checkout/src/cockpit",
      execPath: bun,
      bunVersion: "1.5.0",
      lstat: (path) => ({ isFile: () => path === helper }),
      requireReadable: (path) => {
        if (path !== helper) throw new Error("wrong helper");
      },
      run: async (argv) => {
        launches.push(argv);
        return 0;
      },
      ...overrides,
    });
    return { request: createVisitRefresh(start, () => {}), launches };
  }

  const fileError = (code: string) => (): never => {
    throw new Error(code);
  };
  const unsupported: [string, Partial<VisitHost>][] = [
    ["missing helper", { lstat: fileError("ENOENT") }],
    ["non-regular helper", { lstat: () => ({ isFile: () => false }) }],
    ["unreadable helper", { requireReadable: fileError("EACCES") }],
    ["non-Bun runtime", { bunVersion: undefined }],
    ["bundled executable", { execPath: "/opt/bin/minsky" }],
    ["relative executable", { execPath: "bun" }],
    ["non-source layout", { directory: "/checkout/dist" }],
  ];

  test.each(unsupported)("%s leaves the visit unavailable without spawning", async (_, host) => {
    const { request, launches } = launchFixture(host);
    const reading = await from(ledger({ attempts: [] }));

    const refresh = request(reading, true);

    expect({ refresh, launches }).toEqual({
      refresh: { state: "unavailable", earliestAt: null },
      launches: [],
    });
  });

  test("a supported checkout requests only the fixed helper and coalesces visits", async () => {
    const { request, launches } = launchFixture({});
    const reading = await from(ledger({ attempts: [] }));

    expect(request(reading, true).state).toBe("updating");
    expect(request(reading, true).state).toBe("updating");
    expect(launches).toEqual([[bun, "--no-env-file", helper, "--request"]]);
  });

  test("an interrupted or failed launch releases the guard and never updates the old evidence", async () => {
    let attempts = 0;
    let failures = 0;
    const failure = new Error("fake private detail");
    const rejected = Promise.withResolvers<void>();
    const request = createVisitRefresh(
      () => {
        attempts++;
        if (attempts === 1) throw failure;
        if (attempts === 2) return rejected.promise;
        return Promise.resolve();
      },
      () => {
        failures++;
      }
    );
    const reading = await from(ledger({ attempts: [NOW - 5 * minute] }));
    const previous = JSON.stringify(reading);
    expect(request(reading, true)).toEqual({ state: "unavailable", earliestAt: null });
    expect(request(reading, true).state).toBe("updating");
    rejected.reject(failure);
    await expect(rejected.promise).rejects.toThrow(failure);
    expect(request(reading, false)).toEqual(later(0));
    expect(request(reading, true).state).toBe("updating");
    expect(attempts).toBe(3);
    expect(failures).toBe(2);
    expect(JSON.stringify(reading)).toBe(previous);
  });
});

describe("automaticChecks on the Cockpit Claude reading", () => {
  test("halted with an earlier refreshed outcome reads stopped", async () => {
    // The ledger's last outcome was "refreshed"; the halt alone decides.
    expect(await checksFor(ledger({ halted: UNEXPECTED }))).toBe("stopped");
  });

  test("disabled reads stopped for the verified owner", async () => {
    expect(await checksFor(ledger({ enabled: false }))).toBe("stopped");
  });

  test("enabled with stale evidence reads enabled, and the reading stays stale", async () => {
    const result = projectClaudeReading(await assessWith(ledger())());
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.automaticChecks).toBe("enabled");
    expect(result.reading.observations[0]?.freshness).not.toBe("fresh");
  });

  test("missing, corrupt or unreadable state is unknown", async () => {
    expect(await checksFor(null)).toBe("unknown");
    expect(await checksFor("unreadable")).toBe("unknown");
    expect(
      await checksFor(() => {
        throw new Error("EACCES /Users/someone");
      })
    ).toBe("unknown");
  });

  test("another owner's ledger is unknown and never leaks its state", async () => {
    for (const state of [ledger({ halted: "auth" }), ledger({ enabled: false }), ledger()]) {
      expect(await checksFor(state, OTHER)).toBe("unknown");
    }
  });

  test("an unverified enrollment is unknown", async () => {
    expect(await checksFor(ledger({ enrolled: false }))).toBe("unknown");
    const { enrolled: _e, ...unverified } = ledger();
    expect(await checksFor(unverified)).toBe("unknown");
  });

  test("only the allowlisted value leaves; no diagnosis, halt code or account", async () => {
    const assessment = await assessWith(
      ledger({
        halted: UNEXPECTED,
        diagnosis: {
          source: "check",
          termination: "timeout",
          output: "empty",
          fields: [],
          cache: "advanced",
        },
      })
    )();
    const text = JSON.stringify(projectClaudeReading(assessment));
    for (const leaked of [UNEXPECTED, "timeout", "advanced", OWNER, "diagnosis"]) {
      expect(text).not.toContain(leaked);
    }
    const forged = { ...assessment, automaticChecks: "halted: unexpected-command" };
    const result = projectClaudeReading(forged as unknown as ProviderAssessment);
    expect(result.status === "ok" && result.automaticChecks).toBe("unknown");
  });
});

describe("the promotion notice beside the reading (mt#5799)", () => {
  const WORDING = "Up to 2x usage until Jan 3, 4pm PT";
  const END = "2027-01-04T00:00:00Z";
  const BINDING = accountBindingFor("anthropic", OWNER);
  const PRIVATE = ["private-grant", "private-flag", "decoration", "someone@", "/Users/", OWNER];

  /** A made-up state file with plenty beside the notice that must never leave. */
  const stateFile = (dated = true) =>
    JSON.stringify({
      oauthAccount: { accountUuid: OWNER, emailAddress: "someone@example.com" },
      projects: { "/Users/someone/private": {} },
      cachedGrowthBookFeatures: {
        private_flag: { value: "private-flag" },
        tengu_rate_limit_promo_notices: [{ bar: "seven_day", text: WORDING, variant: "info" }],
        ...(dated && {
          code_name: {
            from: "2026-12-21T19:00:00Z",
            to: END,
            label: "2x",
            partialLabel: "Up to 2x",
            notice: "**2x usage** for the holidays",
            grantId: "private-grant",
            header: { light: ["decoration"], dark: ["decoration"], motion: [1] },
          },
        }),
      },
      cachedGrowthBookFeaturesAt: NOW - 60_000,
    });

  const noHistory = async (): Promise<PromotionEvent[]> => [];

  async function answer(
    over: Partial<PromotionNoticeDeps> = {},
    assess: () => Promise<ProviderAssessment> = assessWith(ledger())
  ) {
    const asked: string[] = [];
    const deps: PromotionNoticeDeps = {
      read: async () => scanClaudePromotionNotice(stateFile()),
      history: noHistory,
      now: () => NOW,
      ...over,
    };
    const handler = createConductorClaudeReadingHandler({
      mainPort: MAIN_PORT,
      identityPolicy: policy,
      assess,
      promotionNotice: (binding) => {
        asked.push(binding);
        return claudePromotionNotice(binding, deps);
      },
      noticeDeadlineMs: 50,
    });
    const { res, out } = fakeRes();
    await handler(localReq() as never, res);
    return { status: out.status, body: out.body as Record<string, unknown>, asked };
  }

  /** The same request with no notice looked for at all. */
  async function withoutNotice() {
    const handler = createConductorClaudeReadingHandler({
      mainPort: MAIN_PORT,
      identityPolicy: policy,
      assess: assessWith(ledger()),
    });
    const { res, out } = fakeRes();
    await handler(localReq() as never, res);
    return out.body as Record<string, unknown>;
  }

  test("a dated boost leaves as its end and advertised factor, for the assessed account", async () => {
    const { status, body, asked } = await answer();
    expect(status).toBe(200);
    expect(body).toEqual({
      ...(await withoutNotice()),
      notice: { kind: "dated", endsAt: Date.parse(END), maxFactor: 2 },
    });
    expect(asked).toEqual([BINDING]);
    const text = JSON.stringify(body);
    for (const leaked of [...PRIVATE, BINDING, WORDING, "claude-boost", "tengu", "code_name"]) {
      expect(text).not.toContain(leaked);
    }
  });

  test("wording alone leaves as that text and nothing else of the file", async () => {
    const { body } = await answer({
      read: async () => scanClaudePromotionNotice(stateFile(false)),
    });
    expect(body.notice).toEqual({ kind: "wording", text: WORDING });
    for (const leaked of PRIVATE) expect(JSON.stringify(body)).not.toContain(leaked);
  });

  test("a failing notice, or none, leaves the reading exactly as it was", async () => {
    const fail = async () => {
      throw new Error("EACCES /Users/someone/.claude.json");
    };
    const expected = await withoutNotice();
    expect(expected).not.toHaveProperty("notice");
    for (const read of [fail, async () => null]) {
      const { status, body } = await answer({ read });
      expect(status).toBe(200);
      expect(body).toEqual(expected);
    }
  });

  test("a notice read or a history that never settles cannot hold up the reading", async () => {
    const never = () => new Promise<never>(() => {});
    const expected = await withoutNotice();
    for (const over of [{ read: never }, { history: never }]) {
      const { status, body } = await answer(over);
      expect(status).toBe(200);
      expect(body).toEqual(expected);
    }
  });

  test("an unreadable history raises no request but still quotes plain wording", async () => {
    const history = async () => {
      throw new Error("store is not private");
    };
    expect((await answer({ history })).body).not.toHaveProperty("notice");
    const read = async () => scanClaudePromotionNotice(stateFile(false));
    expect((await answer({ history, read })).body.notice).toEqual({
      kind: "wording",
      text: WORDING,
    });
  });

  test("a boost this account already declined is not raised", async () => {
    const found = await claudePromotionNotice(BINDING, {
      read: async () => scanClaudePromotionNotice(stateFile()),
      history: noHistory,
      now: () => NOW,
    });
    if (found?.kind !== "dated") throw new Error("expected a dated notice");
    const { record } = found;
    const events: PromotionEvent[] = [
      { seq: 1, appliedAt: NOW, change: { action: "record", record } },
      { seq: 2, appliedAt: NOW, change: { action: "withdraw", id: record.id } },
    ];
    const history = async (binding: string) => (binding === BINDING ? events : []);
    expect((await answer({ history })).body).not.toHaveProperty("notice");
  });

  test("nothing is looked for without a reading or without access", async () => {
    const unknown = await answer(
      {},
      async () =>
        ({ kind: "unknown", provider: "anthropic", assessedAt: 1, reason: "no-reading" }) as never
    );
    expect(unknown).toMatchObject({ status: 503, asked: [] });
    expect(unknown.body).toEqual({ status: "unavailable", reason: "no-reading" });

    let looked = 0;
    const handler = createConductorClaudeReadingHandler({
      mainPort: MAIN_PORT,
      identityPolicy: policy,
      assess: assessWith(ledger()),
      promotionNotice: async () => {
        looked++;
        return null;
      },
    });
    const base = localReq();
    const { res, out } = fakeRes();
    await handler({ ...base, headers: { ...base.headers, host: "evil.example" } } as never, res);
    expect(out.status).toBe(403);
    expect(looked).toBe(0);
  });
});

describe("automaticChecks: remote access", () => {
  test("the verified Tailscale owner reads the state; a non-owner reads nothing", async () => {
    let reads = 0;
    const handler = createConductorClaudeReadingHandler({
      mainPort: MAIN_PORT,
      identityPolicy: policy,
      assess: async () => {
        reads++;
        return assessWith(ledger({ halted: UNEXPECTED }))();
      },
    });
    const owner = fakeRes();
    await handler(remoteReq() as never, owner.res);
    expect(owner.out.status).toBe(200);
    expect(owner.out.body).toMatchObject({ status: "ok", automaticChecks: "stopped" });
    const base = remoteReq();
    const stranger = fakeRes();
    await handler(
      remoteReq({ headers: { ...base.headers, [LOGIN_HEADER]: "someone@example.com" } }) as never,
      stranger.res
    );
    expect(stranger.out.status).toBe(403);
    expect(stranger.out.body).toEqual({ status: "denied" });
    expect(reads).toBe(1);
  });
});
