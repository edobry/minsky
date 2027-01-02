/**
 * Tests for the Conductor pace route (mt#6285). Made-up values only.
 */
import { describe, expect, test } from "bun:test";
import type { FleetReading, PrivateFleetInput } from "./conductor-fleet-source";
import { HOUR_MS } from "@minsky/domain/capacity/pace-measure";
import { buildPaceRead } from "@minsky/domain/capacity/pace-read";
import type { PaceReadResult } from "@minsky/domain/capacity/pace-read-types";
import {
  CONDUCTOR_CLAUDE_READING_PATH,
  CONDUCTOR_PACE_PATH,
  type ConductorAccessRequest,
} from "./conductor-claude-reading";
import { createConductorPaceHandler } from "./conductor-pace";

const MAIN_PORT = 3737;
const NOW = Date.parse("2026-03-10T12:00:00Z");
const UNPUBLISHED_PATH = "unpublished-path";
const NO_STORE = "no-store";
const DENIED = { status: "denied" };

function localReq(over: Partial<ConductorAccessRequest> = {}): ConductorAccessRequest {
  return {
    method: "POST",
    path: CONDUCTOR_PACE_PATH,
    originalUrl: CONDUCTOR_PACE_PATH,
    headers: {
      host: `localhost:${MAIN_PORT}`,
      origin: `http://localhost:${MAIN_PORT}`,
      "content-type": "application/json",
    },
    socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: MAIN_PORT },
    ...over,
  };
}

function response() {
  const seen: { status?: number; body?: unknown; headers: Record<string, string> } = {
    headers: {},
  };
  return {
    seen,
    res: {
      setHeader: (name: string, value: string) => (seen.headers[name] = value),
      status: (code: number) => (seen.status = code),
      json: (body: unknown) => (seen.body = body),
    },
  };
}

const PAYLOAD = buildPaceRead({
  now: NOW,
  plans: [],
  weekly: [],
  recent: [],
  fableShare: null,
  promotionEvents: [],
});

async function call(
  req: ConductorAccessRequest,
  read: (now: number) => Promise<PaceReadResult> = async () => PAYLOAD,
  readFleet?: (now: number) => Promise<FleetReading | null>
) {
  let reads = 0;
  const handler = createConductorPaceHandler({
    mainPort: MAIN_PORT,
    identityPolicy: null,
    now: () => NOW,
    ...(readFleet ? { readFleet } : {}),
    read: (now) => {
      reads++;
      return read(now);
    },
  });
  const { seen, res } = response();
  await handler(req, res);
  return { ...seen, reads: () => reads };
}

describe("POST /api/conductor/pace", () => {
  test("serves the read to a direct local request, uncached", async () => {
    const out = await call(localReq());
    expect(out.status).toBe(200);
    expect(out.body).toEqual(PAYLOAD);
    expect(out.headers["Cache-Control"]).toBe(NO_STORE);
    expect(out.reads()).toBe(1);
  });

  test("refuses a request from another origin before anything is read", async () => {
    const base = localReq();
    const out = await call({
      ...base,
      headers: { ...base.headers, origin: "http://evil.example" },
    });
    expect([out.status, out.body]).toEqual([403, DENIED]);
    expect(out.headers["Cache-Control"]).toBe(NO_STORE);
    expect(out.reads()).toBe(0);
  });

  test("refuses a proxied request, a GET and a request for another path", async () => {
    const base = localReq();
    const proxied = { ...base, headers: { ...base.headers, "x-forwarded-for": "1.2.3.4" } };
    const other = {
      path: CONDUCTOR_CLAUDE_READING_PATH,
      originalUrl: CONDUCTOR_CLAUDE_READING_PATH,
    };
    for (const req of [proxied, localReq({ method: "GET" }), localReq(other)]) {
      const out = await call(req);
      expect([out.status, out.body, out.reads()]).toEqual([403, DENIED, 0]);
    }
  });

  test("answers 503 with the reason when no account is signed in", async () => {
    const unknown: PaceReadResult = { kind: "unknown", reason: "not-signed-in", assembledAt: NOW };
    const out = await call(localReq(), async () => unknown);
    expect([out.status, out.body]).toEqual([503, unknown]);
  });

  test("a failed read is one fixed reason, with none of the error's text", async () => {
    const out = await call(localReq(), async () => {
      throw new Error("/private/path/promotions.sqlite: EACCES");
    });
    expect(out.status).toBe(503);
    expect(out.body).toEqual({ kind: "unknown", reason: "store-unavailable", assembledAt: NOW });
    expect(JSON.stringify(out.body)).not.toContain("private");
  });
});

function knownFleet(at: number): PrivateFleetInput {
  const endAt = at + HOUR_MS;
  const mixId = "accepted-mix";
  const one = { value: 1, lower: 1, upper: 1 };
  return {
    asOf: at,
    codex: {
      program: "codex" as const,
      resource: "private-owner",
      recordedAt: at,
      calculatedAt: at,
      checkedAt: at,
      withdrawalReason: null,
      windows: [
        {
          scope: "none",
          durationMinutes: 300,
          coverage: "current" as const,
          observedAt: at,
          resetAt: at + 4 * HOUR_MS,
          balancePoints: 45,
          expiresAt: endAt,
          mode: "available" as const,
          until: at + 4 * HOUR_MS,
          pointsPerHour: 45 / 4,
        },
      ],
    },
    mixId,
    history: [],
    outlook: [
      {
        startAt: at,
        endAt,
        shared: { observedAt: at, validUntil: at + HOUR_MS, limits: [] },
        demand: null,
        measured: null,
        setting: null,
        sources: [
          {
            route: "codex",
            resource: "private-owner",
            mixId,
            observedAt: at,
            validUntil: endAt,
            periods: [
              {
                startAt: at - HOUR_MS,
                endAt: at + 4 * HOUR_MS,
                limit: "short",
                scope: "shared",
                observedAt: at,
                remainingPoints: 45,
              },
            ],
            available: one,
            residual: one,
            exempt: { lower: 0, upper: 0, value: 0 },
            reason: null,
            bindingLimit: "short",
          },
        ],
      },
    ],
  };
}
test("one authorized clock serves the native response and an optional independent pace", async () => {
  const times: number[] = [];
  const readFleet = async (at: number) => {
    times.push(at);
    return knownFleet(at);
  };
  const out = await call(localReq(), undefined, readFleet);
  expect(out.status).toBe(200);
  expect(out.body).toMatchObject({
    ...PAYLOAD,
    fleetPace: { version: 1, asOf: NOW, mixId: "accepted-mix" },
  });
  expect(JSON.stringify(out.body)).not.toContain("private-owner");
  expect(out.headers["Cache-Control"]).toBe(NO_STORE);
  expect(times).toEqual([NOW]);
});
test("independent information survives sign-out and store errors under the same private status", async () => {
  for (const read of [
    async () => ({ kind: "unknown", reason: "not-signed-in", assembledAt: NOW }) as const,
    async () => {
      throw new Error(UNPUBLISHED_PATH);
    },
  ]) {
    const out = await call(localReq(), read, async (at) => knownFleet(at));
    expect(out.status).toBe(503);
    expect(out.body).toMatchObject({ kind: "unknown", assembledAt: NOW, fleetPace: { asOf: NOW } });
    expect(JSON.stringify(out.body)).not.toContain(UNPUBLISHED_PATH);
    expect(out.headers["Cache-Control"]).toBe(NO_STORE);
  }
});
test("a refused or untrusted request never invokes the optional source", async () => {
  let seen = 0;
  const readFleet = async (at: number) => {
    seen++;
    return knownFleet(at);
  };
  const denied = await call(localReq({ method: "GET" }), undefined, readFleet);
  expect([denied.status, denied.body, denied.reads()]).toEqual([403, DENIED, 0]);
  const unknown: PaceReadResult = { kind: "unknown", reason: "untrusted-caller", assembledAt: NOW };
  expect((await call(localReq(), async () => unknown, readFleet)).body).toEqual(unknown);
  expect(seen).toBe(0);
});
test("an optional failure or unsuitable clock preserves every native field", async () => {
  const sources = [
    async () => {
      throw new Error(UNPUBLISHED_PATH);
    },
    async () => null,
    async () => knownFleet(NOW + 1),
    async () => ({ ...knownFleet(NOW), mixId: "unconverted" }),
    async () => ({ ...knownFleet(NOW), outlook: [] }),
  ];
  for (const source of sources) {
    const out = await call(localReq(), undefined, source);
    expect(out.body).toEqual(PAYLOAD);
    expect(out.status).toBe(200);
    expect(out.reads()).toBe(1);
  }
});

test("a missing Codex report never passes through a supplied rate", async () => {
  const out = await call(localReq(), undefined, async (at) => ({ ...knownFleet(at), codex: null }));
  expect(out.status).toBe(200);
  expect(out.body).toMatchObject({
    fleetPace: {
      outlook: [{ availableRate: null, coverage: { included: [], knownSubtotal: null } }],
    },
  });
});

test("unpriced evidence retains its named mix and missing route on the private response", async () => {
  const out = await call(localReq(), undefined, async (at) => ({
    asOf: at,
    project: "private-project",
    mix: {
      id: "accepted-mix",
      fixedAt: at - HOUR_MS,
      criterion: "reviewed",
      parts: [{ kind: "implementation", size: "s", count: 1 }],
    },
    history: [],
    outlook: [
      {
        startAt: at,
        endAt: at + HOUR_MS,
        shared: { observedAt: at, validUntil: at + HOUR_MS, limits: [] },
        demand: null,
        setting: null,
        measured: null,
        sources: [{ route: "claude", method: "aggregate", query: null, windows: [], receipts: [] }],
      },
    ],
  }));
  expect(out.status).toBe(200);
  expect(out.body).toMatchObject({
    ...PAYLOAD,
    fleetPace: {
      mixId: "accepted-mix",
      outlook: [
        {
          availableRate: null,
          coverage: { included: [], missing: [{ route: "claude", reason: "missing" }] },
        },
      ],
    },
  });
  expect(JSON.stringify(out.body)).not.toContain("private-project");
});

test("the production source starts after access and finishes its owner read before the common clock", async () => {
  const calls: string[] = [];
  const host = {
    stateDir: UNPUBLISHED_PATH,
    claudeOwner: async () => {
      calls.push("owner");
      return null;
    },
    codexOwner: async () => null,
    now: () => NOW,
    project: {
      projectId: "protected",
      readWork: async (projectId: string, asOf: number) => {
        calls.push(projectId, String(asOf));
        return { work: null, authority: null };
      },
    },
  };
  const handler = createConductorPaceHandler({
    mainPort: MAIN_PORT,
    identityPolicy: null,
    now: () => {
      calls.push("clock");
      return NOW;
    },
    read: async () => {
      calls.push("native");
      return PAYLOAD;
    },
    fleetHost: host,
  });
  const denied = response();
  await handler(localReq({ method: "GET" }), denied.res);
  expect(denied.seen.status).toBe(403);
  expect(calls).toEqual([]);
  const allowed = response();
  await handler(localReq(), allowed.res);
  expect(allowed.seen.body).toEqual(PAYLOAD);
  expect(calls).toEqual(["owner", "clock", "native", "protected", String(NOW)]);
});

test("the authenticated reader publishes current coverage and hides work identities", async () => {
  const data = knownFleet(NOW);
  const first = data.outlook[0];
  const source = first?.sources[0];
  if (!first || !source) throw new Error("Missing source");
  const reading: PrivateFleetInput = {
    ...data,
    history: [
      {
        ...first,
        startAt: NOW - 60_000,
        endAt: NOW,
        measured: {
          value: 120,
          lower: 120,
          upper: 120,
          mixId: data.mixId,
          observedAt: NOW,
          validUntil: NOW + 1,
        },
        observedCoverage: {
          mixId: data.mixId,
          included: ["codex"],
          excluded: ["claude", "gemini", "other", "grok"],
          reportedAt: NOW,
        },
      },
    ],
  };
  const allowed = await call(localReq(), undefined, async () => reading);
  expect(allowed.status).toBe(200);
  expect(allowed.body).toMatchObject({
    fleetPace: {
      version: 1,
      history: [
        {
          observedRate: { value: 120 },
          observedCoverage: { mixId: data.mixId, reportedAt: NOW },
        },
      ],
      outlook: [{ observedRate: null }],
    },
  });
  expect(JSON.stringify(allowed.body)).not.toContain("private-owner");
  const denied = await call(localReq({ method: "GET" }), undefined, async () => {
    throw new Error("protected source opened");
  });
  expect([denied.status, denied.body]).toEqual([403, DENIED]);
});

test("a private Claude failure cannot expose a historical reading that depended on Claude", async () => {
  const data = knownFleet(NOW);
  const first = data.outlook[0];
  const source = first?.sources[0];
  if (!first || !source) throw new Error("Missing source");
  const row = {
    ...first,
    sources: [source, { ...source, route: "claude" as const, resource: "second-account" }],
  };
  const observed = {
    value: 3,
    lower: 3,
    upper: 3,
    mixId: data.mixId,
    observedAt: NOW - 1,
    validUntil: NOW + 1,
  };
  const reading = {
    ...data,
    outlook: [row],
    history: [
      {
        ...row,
        startAt: NOW - 60_000,
        endAt: NOW,
        measured: observed,
      },
    ],
  };
  const normal = await call(localReq(), undefined, async () => reading);
  expect(normal.body).toMatchObject({ fleetPace: { history: [{ observedRate: { value: 3 } }] } });
  for (const reason of ["not-signed-in", "store-unavailable"] as const) {
    const partial = await call(
      localReq(),
      async () => ({ kind: "unknown", reason, assembledAt: NOW }),
      async () => reading
    );
    expect(partial.body).toMatchObject({ fleetPace: { history: [{ observedRate: null }] } });
  }
});
