/**
 * mt#4322 SC3 / AT3 — golden contract for the MCP daemon's `GET /health`.
 *
 * Asserts `buildMcpHealthResponse` — the SAME function the route in
 * `start-command.ts` calls — against `contract/mcp-health-shape.json`. The
 * fixture is the contract; this file only reads it, so renaming a field in the
 * emitter fails here, and editing this file alone cannot make a broken emitter
 * pass.
 *
 * Sibling: `src/cockpit/health-contract.test.ts` for the cockpit's own route.
 */

import { describe, expect, test, beforeEach } from "bun:test";
import type { SchemaStatus } from "@minsky/domain/persistence/schema-status";
import type { PersistenceHealthStatus } from "@minsky/domain/persistence/health";
import type { ReadinessResult } from "@minsky/domain/persistence/readiness-probe";
// Static JSON import (resolveJsonModule) — the checked-in golden fixture IS the
// contract under test, so no fs access is needed (and the
// custom/no-real-fs-in-tests rule stays satisfied without an exception).
// Mirrors src/cockpit/health-contract.test.ts.
import { setProcessStalenessDetector, StalenessDetector } from "./staleness-detector";
import healthShapeFixtureJson from "../../contract/mcp-health-shape.json";
import type { PriorityReading } from "@minsky/shared/process-priority";
import {
  buildMcpHealthResponse,
  MCP_HEALTH_SERVICE,
  buildRuntimeIdentity,
  isLoopbackBindHost,
  type McpRuntimeIdentity,
} from "./health-payload";

/** What the production route passes: the process's boot-time identity (mt#5336). */
const IDENTITY: McpRuntimeIdentity = {
  commit: "30a23ef217b986466c942a11543817d3be2e4f56",
  startedAt: "2026-08-22T00:50:00.000Z",
  pid: 4242,
};

const SCHEMA_CURRENT: SchemaStatus = { state: "current", checkedAt: "2026-08-22T00:59:00.000Z" };

interface HealthContract {
  fields: Record<string, string>;
  requiredFields: string[];
  /** mt#4479 — emitted only when `persistence.mode === "connected"`. */
  conditionalFields: Record<string, string>;
  dbCheckFields: Record<string, string>;
  persistenceFields: Record<string, string>;
  sample: Record<string, unknown>;
}

function loadContract(): HealthContract {
  return healthShapeFixtureJson as unknown as HealthContract;
}

/** Map a JS runtime value to the coarse type vocabulary the fixture uses. */
function typeOf(value: unknown): string {
  if (value === null) return "object";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

const NOW = "2026-08-22T00:58:00.000Z";

const priorityOf = (commandPriority: number): PriorityReading => ({
  state: commandPriority < 31 ? "low" : "normal",
  ownPriority: commandPriority,
  commandPriority,
  normalPriority: 31,
  checkedAt: NOW,
});

const CONNECTED: PersistenceHealthStatus = { healthy: true, mode: "connected" };
const UNCONFIGURED: PersistenceHealthStatus = { healthy: true, mode: "unconfigured" };
/** The `unavailable` assessment's own reason, asserted in more than one place. */
const UNAVAILABLE_REASON = "connect ECONNREFUSED";

const UNAVAILABLE: PersistenceHealthStatus = {
  healthy: false,
  mode: "unavailable",
  reason: UNAVAILABLE_REASON,
};

// The builder reads the running server's detector by default, and another test
// file in this process may have constructed a server.
beforeEach(() => setProcessStalenessDetector(null));

describe("MCP /health golden contract (mt#4322)", () => {
  test("every contract field is present, with the declared type", () => {
    const contract = loadContract();
    const body = buildMcpHealthResponse(CONNECTED, NOW).body as unknown as Record<string, unknown>;

    for (const [field, declaredType] of Object.entries(contract.fields)) {
      expect(body).toHaveProperty(field);
      expect(typeOf(body[field])).toBe(declaredType);
    }
  });

  test("AT3 — removing `ready` from the emitted body fails this contract", () => {
    const contract = loadContract();
    const body = buildMcpHealthResponse(CONNECTED, NOW).body as unknown as Record<string, unknown>;

    // The assertion AT3 names, stated directly: `ready` is required, and a body
    // without it does not satisfy the contract. Simulating the removal here
    // (rather than editing the emitter) is what makes this a test of the
    // CONTRACT's strictness — the negative control in the PR body covers the
    // emitter side by actually deleting the field.
    expect(contract.requiredFields).toContain("ready");
    const withoutReady = { ...body };
    delete withoutReady.ready;
    const missing = contract.requiredFields.filter((f) => !(f in withoutReady));
    expect(missing).toEqual(["ready"]);
  });

  test("no contract field is silently dropped — the emitted key set matches", () => {
    const body = buildMcpHealthResponse(CONNECTED, NOW).body as unknown as Record<string, unknown>;
    const contract = loadContract();
    // Both directions: a field added to the emitter without updating the
    // fixture fails here too, so the fixture cannot quietly fall behind.
    expect(Object.keys(body).sort()).toEqual(Object.keys(contract.fields).sort());
  });

  test("persistence sub-object carries its declared fields", () => {
    const contract = loadContract();
    const { persistence } = buildMcpHealthResponse(CONNECTED, NOW).body;
    for (const [field, declaredType] of Object.entries(contract.persistenceFields)) {
      expect(typeOf((persistence as unknown as Record<string, unknown>)[field])).toBe(declaredType);
    }
  });

  test("service identity is the assertable key a probe can fail on (mt#3148)", () => {
    const { body } = buildMcpHealthResponse(CONNECTED, NOW);
    expect(body.service).toBe(MCP_HEALTH_SERVICE);
    expect(body.service).toBe("minsky-mcp");
    // `server` is retained alongside it, not replaced — mem#704's probe recipe
    // still cites it.
    expect(body.server).toBe("Minsky MCP Server");
  });
});

describe("MCP /health readiness vs liveness (mt#4297, pinned by mt#4322)", () => {
  test("connected is healthy AND ready", () => {
    const { statusCode, body } = buildMcpHealthResponse(CONNECTED, NOW);
    expect(statusCode).toBe(200);
    expect(body.status).toBe("ok");
    expect(body.ready).toBe(true);
  });

  test("unconfigured stays 200 while ready is false — the bundle-boot-smoke invariant", () => {
    // This is the divergence the whole `ready` field exists for. A change that
    // makes this a 503 breaks the CI gate; one that makes `ready` true here
    // re-opens the 31-hour outage.
    const { statusCode, body } = buildMcpHealthResponse(UNCONFIGURED, NOW);
    expect(statusCode).toBe(200);
    expect(body.status).toBe("ok");
    expect(body.ready).toBe(false);
  });

  test("unavailable is 503, unhealthy, not ready, and carries its reason", () => {
    const { statusCode, body } = buildMcpHealthResponse(UNAVAILABLE, NOW);
    expect(statusCode).toBe(503);
    expect(body.status).toBe("unhealthy");
    expect(body.ready).toBe(false);
    expect(body.persistence.reason).toBe(UNAVAILABLE_REASON);
  });

  test("reason is omitted rather than undefined when the assessment supplies none", () => {
    const { body } = buildMcpHealthResponse(CONNECTED, NOW);
    expect("reason" in body.persistence).toBe(false);
  });
});

describe("readiness is an observation, not a type declaration (mt#4471)", () => {
  const PROBE_OK: ReadinessResult = { ok: true, checkedAt: NOW, durationMs: 3 };
  const PROBE_TIMED_OUT: ReadinessResult = {
    ok: false,
    reason:
      "persistence round-trip did not complete within 1500ms — the connection pool is not serving queries",
    checkedAt: NOW,
    durationMs: 1500,
  };

  test("THE REGRESSION: a connected provider whose pool cannot serve is NOT ready", () => {
    // The 2026-08-23 outage in one assertion. `mode` is "connected" — the
    // provider object is real and SQL-capable — and every DB-backed call is
    // hanging. Before mt#4471 `ready` was `mode === "connected"` alone, so this
    // exact input produced `ready: true`, which /health answered twice while
    // three conversations were dead.
    const { body } = buildMcpHealthResponse(CONNECTED, NOW, PROBE_TIMED_OUT);

    expect(body.ready).toBe(false);
    expect(body.persistence.mode).toBe("connected");
    expect(body.persistence.reason).toContain("connection pool");
  });

  test("a connected provider that round-trips IS ready", () => {
    const { body } = buildMcpHealthResponse(CONNECTED, NOW, PROBE_OK);
    expect(body.ready).toBe(true);
    expect("reason" in body.persistence).toBe(false);
  });

  test("a failing probe does NOT flip the status code — liveness stays separate", () => {
    // The status code answers "did the process boot?". A saturated pool is a
    // readiness fact, and collapsing the two would either brick the CI smoke
    // gate or re-introduce the incident `ready` exists to make visible.
    const { statusCode, body } = buildMcpHealthResponse(CONNECTED, NOW, PROBE_TIMED_OUT);
    expect(statusCode).toBe(200);
    expect(body.status).toBe("ok");
  });

  test("the assessment's own reason outranks the probe's", () => {
    // `unavailable` already knows why it is broken, and that is the more
    // specific diagnosis; the probe's generic explanation must not shadow it.
    const { body } = buildMcpHealthResponse(UNAVAILABLE, NOW, PROBE_TIMED_OUT);
    expect(body.persistence.reason).toBe(UNAVAILABLE_REASON);
  });

  test("unconfigured stays 200-and-not-ready with no probe — the CI smoke gate's state", () => {
    const { statusCode, body } = buildMcpHealthResponse(UNCONFIGURED, NOW, undefined);
    expect(statusCode).toBe(200);
    expect(body.ready).toBe(false);
  });

  test("omitting the probe preserves pre-mt#4471 behaviour for non-route callers", () => {
    const { body } = buildMcpHealthResponse(CONNECTED, NOW);
    expect(body.ready).toBe(true);
  });
});

describe("db / dbCheck — the machine-readable rendering (mt#4479)", () => {
  const PROBE_OK: ReadinessResult = { ok: true, checkedAt: NOW, durationMs: 3 };
  /** mt#4562: what the production route always supplies. A freshly booted daemon. */
  const RETRY_COUNTERS = {
    saturationRetries: 0,
    staleConnectionRetries: 0,
    retriesExhausted: 0,
    lastRetryAt: null,
  };

  /**
   * The `outstanding` shape, copied from `assessProbeOutcome`'s own branch: a
   * PREVIOUS probe has not settled, so no new query was issued. `checkedAt` is
   * still stamped — that is the trap this suite pins.
   */
  const PROBE_OUTSTANDING: ReadinessResult = {
    ok: false,
    reason:
      "a previous persistence round-trip has not settled after 43000ms — no new query was " +
      "issued, because the pool is already not serving one (mt#4471)",
    checkedAt: "2026-08-22T00:59:00.000Z",
    durationMs: 43_000,
  };

  test("AT1 — a satisfied probe renders db: ok with the probe's own timings", () => {
    const { body } = buildMcpHealthResponse(CONNECTED, NOW, PROBE_OK);

    expect(body.db).toBe("ok");
    expect(body.dbCheck).toEqual({ checkedAt: NOW, durationMs: 3 });
  });

  test("AT1 — a failed probe renders db: degraded", () => {
    const { body } = buildMcpHealthResponse(CONNECTED, NOW, PROBE_OUTSTANDING);

    expect(body.db).toBe("degraded");
    expect(body.ready).toBe(false);
  });

  test("SC4 — db/dbCheck are rendered from the SAME result that decided ready", () => {
    // Never re-derived or re-timed at the render site, so the three fields
    // cannot disagree about which probe attempt they describe.
    const { body } = buildMcpHealthResponse(CONNECTED, NOW, PROBE_OUTSTANDING);

    expect(body.dbCheck?.checkedAt).toBe(PROBE_OUTSTANDING.checkedAt);
    expect(body.dbCheck?.durationMs).toBe(PROBE_OUTSTANDING.durationMs);
    // `db` is exactly `ok` restated, so it agrees with `ready` by construction.
    expect(body.db === "ok").toBe(body.ready);
  });

  test("AT3 — the prose form survives; the fields ADD to it rather than replace it", () => {
    // mt#4471's `reason` names `outstandingForMs` for a human. This task adds a
    // machine-readable sibling; displacing the prose would be a regression for
    // the operator-at-3am reader it was written for.
    const { body } = buildMcpHealthResponse(CONNECTED, NOW, PROBE_OUTSTANDING);

    expect(body.persistence.reason).toContain("43000ms");
    expect(body.dbCheck?.durationMs).toBe(43_000);
  });

  test("checkedAt ADVANCES on an outstanding probe — it is NOT a wedge signal", () => {
    // Pinned because the opposite is the intuitive reading, and mt#4479's own
    // spec asserted it before being corrected. `assessProbeOutcome` stamps
    // `checkedAt` on all four branches, so a reader must use `reason` or
    // `durationMs` to detect a wedge — never a stale timestamp.
    const first = buildMcpHealthResponse(CONNECTED, NOW, {
      ...PROBE_OUTSTANDING,
      checkedAt: "2026-08-22T01:00:00.000Z",
    });
    const second = buildMcpHealthResponse(CONNECTED, NOW, {
      ...PROBE_OUTSTANDING,
      checkedAt: "2026-08-22T01:00:05.000Z",
    });

    expect(first.body.db).toBe("degraded");
    expect(second.body.db).toBe("degraded");
    expect(first.body.dbCheck?.checkedAt).not.toBe(second.body.dbCheck?.checkedAt);
  });

  test("the conditional fields carry their declared contract types", () => {
    const contract = loadContract();
    // mt#4562: built the way the PRODUCTION route builds it — with retry
    // counters supplied. The contract's key set describes what a deployed
    // daemon emits, so a fixture that omits an argument production always
    // passes would be asserting a body no one ever receives.
    const body = buildMcpHealthResponse(
      CONNECTED,
      NOW,
      PROBE_OK,
      RETRY_COUNTERS,
      IDENTITY,
      [{ site: "knowledge-scheduler", state: "failed", reason: "x" }],
      SCHEMA_CURRENT,
      { waitsFor: "request", checkIntervalSeconds: 60, secondsSinceCheck: null },
      priorityOf(31)
    ).body as unknown as Record<string, unknown>;

    for (const [field, declaredType] of Object.entries(contract.conditionalFields)) {
      expect(body).toHaveProperty(field);
      expect(typeOf(body[field])).toBe(declaredType);
    }
    for (const [field, declaredType] of Object.entries(contract.dbCheckFields)) {
      expect(typeOf((body.dbCheck as Record<string, unknown>)[field])).toBe(declaredType);
    }
  });

  test("the emitted key set is base + conditional, in both directions", () => {
    const contract = loadContract();
    const body = buildMcpHealthResponse(
      CONNECTED,
      NOW,
      PROBE_OK,
      RETRY_COUNTERS,
      IDENTITY,
      [{ site: "knowledge-scheduler", state: "failed", reason: "x" }],
      SCHEMA_CURRENT,
      { waitsFor: "request", checkIntervalSeconds: 60, secondsSinceCheck: null },
      priorityOf(31)
    ).body as unknown as Record<string, unknown>;
    const expected = [
      ...Object.keys(contract.fields),
      ...Object.keys(contract.conditionalFields),
    ].sort();

    expect(Object.keys(body).sort()).toEqual(expected);
  });

  test("AT2 — unconfigured emits NO db fields, even when a probe result is passed", () => {
    // The bundle-boot-smoke invariant. An offline boot must keep emitting
    // exactly what it emitted before mt#4479; a `db` field there would be an
    // alarming-looking value on the expected path.
    const { statusCode, body } = buildMcpHealthResponse(UNCONFIGURED, NOW, PROBE_OUTSTANDING);

    expect(statusCode).toBe(200);
    expect("db" in body).toBe(false);
    expect("dbCheck" in body).toBe(false);
  });

  test("AT2 — unavailable emits no db fields and keeps its 503", () => {
    // Initialization failed, so there is no pool a probe could have read.
    const { statusCode, body } = buildMcpHealthResponse(UNAVAILABLE, NOW, PROBE_OUTSTANDING);

    expect(statusCode).toBe(503);
    expect("db" in body).toBe(false);
  });

  test("AT2 — the unconfigured key set is unchanged from the base contract", () => {
    const contract = loadContract();
    const body = buildMcpHealthResponse(UNCONFIGURED, NOW, PROBE_OK).body as unknown as Record<
      string,
      unknown
    >;

    expect(Object.keys(body).sort()).toEqual(Object.keys(contract.fields).sort());
  });

  test("omitting the probe emits no db fields — absence means 'not measured'", () => {
    const { body } = buildMcpHealthResponse(CONNECTED, NOW);

    expect("db" in body).toBe(false);
    expect("dbCheck" in body).toBe(false);
  });

  test("`unreachable` is never emitted — the connected precondition excludes it", () => {
    // The cockpit's third value cannot occur here: `db` is present only when a
    // provider IS wired, so "no pool at all" is unrepresentable rather than
    // merely unobserved. Pinned so a future edit does not add a value that
    // cannot happen.
    for (const probe of [PROBE_OK, PROBE_OUTSTANDING]) {
      const { body } = buildMcpHealthResponse(CONNECTED, NOW, probe);
      expect(["ok", "degraded"]).toContain(body.db);
    }
  });
});

describe("MCP /health runtime identity (mt#5336)", () => {
  test("reports the boot-time commit and start time it was given", () => {
    const { body } = buildMcpHealthResponse(CONNECTED, NOW, undefined, undefined, IDENTITY);
    expect(body.commit).toBe(IDENTITY.commit ?? "");
    expect(body.startedAt).toBe(IDENTITY.startedAt);
  });

  test("omits `commit` when git could not answer at boot, keeps `startedAt`", () => {
    const body = buildMcpHealthResponse(CONNECTED, NOW, undefined, undefined, {
      commit: null,
      startedAt: IDENTITY.startedAt,
    }).body as unknown as Record<string, unknown>;
    expect("commit" in body).toBe(false);
    expect(body.startedAt).toBe(IDENTITY.startedAt);
  });

  test("reports the process id when the identity carries one, and omits it otherwise", () => {
    const withPid = buildMcpHealthResponse(CONNECTED, NOW, undefined, undefined, IDENTITY)
      .body as unknown as Record<string, unknown>;
    expect(withPid.pid).toBe(4242);

    const without = buildMcpHealthResponse(CONNECTED, NOW, undefined, undefined, {
      commit: IDENTITY.commit,
      startedAt: IDENTITY.startedAt,
    }).body as unknown as Record<string, unknown>;
    expect("pid" in without).toBe(false);
  });

  test("a caller that supplies no identity gets neither field", () => {
    const body = buildMcpHealthResponse(UNCONFIGURED, NOW).body as unknown as Record<
      string,
      unknown
    >;
    expect("commit" in body).toBe(false);
    expect("startedAt" in body).toBe(false);
  });
});

describe("MCP /health process id is reported on a loopback listener only", () => {
  const BOOT = { commit: IDENTITY.commit, startedAt: IDENTITY.startedAt, pid: 4242 };

  test("a loopback bind address includes the pid in the identity and the body", () => {
    for (const host of ["127.0.0.1", "localhost", "::1", "[::1]", "127.0.0.2", " LOCALHOST "]) {
      const identity = buildRuntimeIdentity({ ...BOOT, host });
      expect(identity.pid).toBe(4242);
      const body = buildMcpHealthResponse(CONNECTED, NOW, undefined, undefined, identity)
        .body as unknown as Record<string, unknown>;
      expect(body.pid).toBe(4242);
    }
  });

  test("any other bind address omits it, from the identity and from the body", () => {
    for (const host of [
      "0.0.0.0",
      "::",
      "192.168.1.20",
      "10.0.0.5",
      "example.com",
      "",
      "1127.0.0.1",
    ]) {
      const identity = buildRuntimeIdentity({ ...BOOT, host });
      expect("pid" in identity).toBe(false);
      const body = buildMcpHealthResponse(CONNECTED, NOW, undefined, undefined, identity)
        .body as unknown as Record<string, unknown>;
      expect("pid" in body).toBe(false);
      // The fields deploy verification reads are unaffected by the bind address.
      expect(body.startedAt).toBe(IDENTITY.startedAt);
      expect(body.commit).toBe(IDENTITY.commit ?? "");
    }
  });

  test("isLoopbackBindHost accepts loopback names and nothing that merely contains one", () => {
    expect(isLoopbackBindHost("127.0.0.1")).toBe(true);
    expect(isLoopbackBindHost("127.0.0.1.example.com")).toBe(false);
    expect(isLoopbackBindHost("localhost.example.com")).toBe(false);
  });
});

describe("MCP /health schema status (mt#5388)", () => {
  const BEHIND: SchemaStatus = {
    state: "behind",
    pending: 1,
    pendingTags: ["0122_new_table"],
    apply: "minsky persistence migrate --execute",
    checkedAt: "2026-08-22T00:59:00.000Z",
  };
  const PROBE_OK: ReadinessResult = { ok: true, checkedAt: NOW, durationMs: 3 };
  const withSchema = (schema?: SchemaStatus) =>
    buildMcpHealthResponse(CONNECTED, NOW, PROBE_OK, undefined, undefined, undefined, schema);

  test("renders the status it was given, unchanged", () => {
    expect(withSchema(BEHIND).body.schema).toEqual(BEHIND);
  });

  test("a schema that is behind changes neither the status code nor `ready`", () => {
    const without = withSchema();
    const behind = withSchema(BEHIND);
    expect(behind.statusCode).toBe(without.statusCode);
    expect(behind.body.status).toBe(without.body.status);
    expect(behind.body.ready).toBe(true);
  });

  test("a caller that supplies no status gets no field", () => {
    expect("schema" in (withSchema().body as unknown as Record<string, unknown>)).toBe(false);
  });
});

describe("the restart wait on /health (mt#5830)", () => {
  test("a supplied wait is rendered as it is", () => {
    const wait = { waitsFor: "request", checkIntervalSeconds: 60, secondsSinceCheck: 4 } as const;
    const { body } = buildMcpHealthResponse(
      { mode: "unconfigured", healthy: true },
      "2026-12-22T00:00:00.000Z",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      wait
    );
    expect(body.restartWait).toEqual(wait);
  });

  test("the route, which passes none, gets the running server's", () => {
    const build = () =>
      buildMcpHealthResponse({ mode: "unconfigured", healthy: true }, "2026-12-22T00:00:00.000Z")
        .body;
    expect(build()).not.toHaveProperty("restartWait");

    setProcessStalenessDetector(new StalenessDetector("/fake/path", () => "abc123\n"));
    expect(build().restartWait).toEqual({
      waitsFor: "request",
      checkIntervalSeconds: 60,
      secondsSinceCheck: null,
    });
    setProcessStalenessDetector(null);
  });
});

describe("the priority on /health (mt#5965)", () => {
  const build = (priority?: PriorityReading) =>
    buildMcpHealthResponse(
      CONNECTED,
      NOW,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      priority
    );

  test("the state of 2026-12-22 14:20 is visible, with a sentence that says what it means", () => {
    const { body } = build(priorityOf(20));
    expect(body.priority).toMatchObject({ state: "low", commandPriority: 20 });
    expect(body.priority?.hint).toContain("priority 20");
  });

  test("a low priority changes neither the status code, `status` nor `ready`", () => {
    const low = build(priorityOf(20));
    const none = build();
    expect(low.statusCode).toBe(none.statusCode);
    expect(low.body.status).toBe(none.body.status);
    expect(low.body.ready).toBe(none.body.ready);
  });

  test("an unknown priority is no field, and not a normal one", () => {
    expect(build().body).not.toHaveProperty("priority");
  });
});
