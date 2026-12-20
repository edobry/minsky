/**
 * Cockpit integration tests (mt#1144)
 *
 * Uses createCockpitServer with overrides to test server behavior
 * without touching the filesystem or real cockpit.json.
 *
 * Port strategy: listen on 0 (random) via Node's http module; call
 * the app via fetch against http://localhost:<assigned-port>.
 */
import { describe, test, expect, afterEach } from "bun:test";
import { createServer } from "http";
import type { Server } from "http";
import { createCockpitServer } from "./server";
import type { CredentialModuleOverride } from "./server";
import { WIDGET_REGISTRY } from "./widget-registry";
import type { WidgetModule, WidgetData, WidgetContext } from "./types";
import { createAgentsWidget } from "./widgets/agents";
import { createAttentionWidget } from "./widgets/attention";
import type { AttentionPayload, AttentionAsk } from "./widgets/attention";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import type { AgentRow } from "./widgets/agents";
import { createTaskGraphWidget } from "./widgets/task-graph";
import type { GraphNode, GraphEdge, TaskGraphDeps } from "./widgets/task-graph";
import { createMcpServerStatusWidget } from "./widgets/mcp-server-status";
import { UNREADABLE_TARGET } from "./widgets/declared-target";
import { createWorkstreamsWidget } from "./widgets/workstreams";
import type { WorkstreamCard, WorkstreamsDeps } from "./widgets/workstreams";
import type {
  SessionProviderInterface,
  SessionRecord,
  SessionListOptions,
} from "@minsky/domain/session/types";
import { SessionStatus } from "@minsky/domain/session/types";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Start the app on a random port; resolves with (url, closeServer). */
async function startTestServer(opts?: Parameters<typeof createCockpitServer>[0]): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const app = createCockpitServer(opts);
  const server: Server = createServer(app);

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected addr shape");
  const url = `http://127.0.0.1:${addr.port}`;
  const close = () =>
    new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  return { url, close };
}

// mt#2538: createCockpitServer now generates/persists a real bearer token on
// first use unless overridden, and requires that token (or the bootstrap
// cookie) on every mutation. Every `server()` call below injects this fixed
// test token (see the `server()` helper), and JSON_HEADERS carries the
// matching Authorization header so the many POST/DELETE tests in this file
// keep authenticating without per-call plumbing.
const TEST_TOKEN = "test-cockpit-token";

const JSON_HEADERS = {
  "Content-Type": "application/json",
  Authorization: `Bearer ${TEST_TOKEN}`,
} as const;

// Credential error codes — keep in sync with `CredentialErrorCode` in
// src/cockpit/server.ts and `CredentialApiErrorCode` in
// src/cockpit/web/widgets/Credentials.tsx (mt#1426 PR #1142 R1).
const CRED_ERR_UNKNOWN_PROVIDER = "unknown_provider";
const CRED_ERR_MISSING_FIELD = "missing_field";
const CRED_ERR_VALIDATION_FAILED = "validation_failed";

// ---------------------------------------------------------------------------
// Test servers — started lazily and closed per-test
// ---------------------------------------------------------------------------

describe("Cockpit server", () => {
  const closeList: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const close of closeList.splice(0)) {
      await close();
    }
  });

  async function server(opts?: Parameters<typeof createCockpitServer>[0]) {
    const s = await startTestServer({ overrideToken: TEST_TOKEN, ...opts });
    closeList.push(s.close);
    return s.url;
  }

  // 1. Server boots; GET /api/health → 200 + {status, version, uptimeSec}
  test("GET /api/health returns 200 and status ok with uptimeSec", async () => {
    const url = await server();
    const res = await fetch(`${url}/api/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    // Field is named `uptimeSec` (not `uptime`) so naming is consistent with
    // the basic-health widget payload — see PR #1017 reviewer finding R1.
    expect(typeof body.uptimeSec).toBe("number");
    expect(typeof body.version).toBe("string");
    expect(body.uptime).toBeUndefined();
    // gh#1761: DB status field — one of ok | degraded | unreachable.
    // In test context no DB is initialized, so "unreachable" is expected.
    expect(["ok", "degraded", "unreachable"]).toContain(body.db);
  });

  // 2. GET /api/widgets → array containing both enabled widgets
  test("GET /api/widgets returns both enabled widgets", async () => {
    const url = await server();
    const res = await fetch(`${url}/api/widgets`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string }>;
    expect(Array.isArray(body)).toBe(true);
    const ids = body.map((w) => w.id);
    expect(ids).toContain("attention");
    expect(ids).toContain("basic-health");
  });

  // 3. attention-stub-specific degraded test was retired in mt#1147 / PR #1125 R1
  // alongside the stub widget itself. The real attention widget's degraded path
  // is covered by test 12h (deps factory throws → degraded with attention error).

  // 4. GET /api/widget/basic-health/data → {state:"ok", payload:{uptimeSec:number, version:string, loadedWidgetCount:2}}
  test("GET /api/widget/basic-health/data returns ok with health payload", async () => {
    const url = await server();
    const res = await fetch(`${url}/api/widget/basic-health/data`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      state: string;
      payload: { uptimeSec: number; version: string; loadedWidgetCount: number };
    };
    expect(body.state).toBe("ok");
    expect(typeof body.payload.uptimeSec).toBe("number");
    expect(typeof body.payload.version).toBe("string");
    // Every registered widget is loaded (registry-gated, no enable flag — mt#2294).
    expect(body.payload.loadedWidgetCount).toBe(Object.keys(WIDGET_REGISTRY).length);
  });

  // 5. Inject widget that throws → {state:"degraded", reason matching /widget crashed/i}
  test("Widget that throws returns degraded with 'widget crashed' reason", async () => {
    const crashingWidget: WidgetModule = {
      id: "crashing-test",
      title: "Crashing Test Widget",
      updateMode: { type: "manual" },
      async fetch(_ctx: WidgetContext): Promise<WidgetData> {
        throw new Error("boom");
      },
    };
    const url = await server({
      overrideRegistry: { "crashing-test": crashingWidget },
    });
    const res = await fetch(`${url}/api/widget/crashing-test/data`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { state: string; reason: string };
    expect(body.state).toBe("degraded");
    expect(body.reason).toMatch(/widget crashed/i);
  });

  // 7. overrideRegistry adds a widget on top of the full registry
  test("Adding a widget via overrideRegistry adds it to /api/widgets", async () => {
    const thirdWidget: WidgetModule = {
      id: "extra-stub",
      title: "Extra Stub",
      updateMode: { type: "manual" },
      async fetch(_ctx: WidgetContext): Promise<WidgetData> {
        return { state: "degraded", reason: "Placeholder" };
      },
    };
    const url = await server({
      overrideRegistry: { "extra-stub": thirdWidget },
    });
    const res = await fetch(`${url}/api/widgets`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string }>;
    // All registered widgets are served, plus the injected extra-stub.
    expect(body.length).toBe(Object.keys(WIDGET_REGISTRY).length + 1);
    const ids = body.map((w) => w.id);
    expect(ids).toContain("extra-stub");
  });

  // Regression (mt#2294; originating incident mt#2150): every registered widget's
  // data endpoint is served — gating is by registry presence, never a per-widget
  // enable flag. A registered widget whose backend is unavailable returns a
  // graceful-degraded 200, never 404. Only an unregistered id returns 404. This
  // test would have failed before mt#2294 (the memories-* widgets 404'd until an
  // operator hand-added them to cockpit.json).
  test("every registered widget's data endpoint is served (never 404); unregistered id 404s", async () => {
    // mt#3069: the registry's real `mcp-server-status` singleton binds five live
    // deps — three outbound HTTP calls (health probe, Railway deploy state,
    // Railway metrics) plus a probe-history file read AND write. Hitting its
    // endpoint here cost 1109-1287ms against a ~120-190ms cohort, made the sweep
    // wall-clock equal to that ONE endpoint, and wrote real probe history to disk
    // from a test. Overriding the registry entry with a dep-stubbed instance of
    // the SAME widget removes all five without touching what this test asserts:
    // the id set is unchanged, so registry-gating is still exercised for real,
    // and an unregistered id still 404s. (Stubbing the widget's DEPS is not
    // stubbing the ROUTE — that distinction is why this does not contradict the
    // mt#3047 note below.) Production behavior is untouched; this is test-seam
    // only. The other 19 widgets keep their real fetch, so the "a registered
    // widget whose backend is unavailable degrades to 200, never 404" property
    // above stays live for them.
    const overrideRegistry = {
      "mcp-server-status": createMcpServerStatusWidget({
        resolveTarget: async () => UNREADABLE_TARGET,
        probeHealth: async () => ({ ok: true, statusCode: 200 }),
        getDeploymentData: async () => null,
        getMetricsData: async () => null,
        readHistory: () => ({ samples: [] }),
        writeHistory: () => {
          // no-op: a routing test must not write probe history to disk
        },
        now: () => Date.UTC(2026, 0, 1),
      }),
    };
    const url = await server({ overrideRegistry });
    // Probe the EFFECTIVE registry the server resolved, not the static builtin
    // map (PR #2243 R1). `createCockpitServer` serves `{...WIDGET_REGISTRY,
    // ...overrideRegistry}`, so enumerating only the builtins would silently
    // skip any override-only widget — a gap that was unreachable before this
    // test started passing an override, and is now one line away from mattering.
    // Today the override replaces an existing id, so the set is identical; this
    // keeps it correct if that ever stops being true.
    const ids = Object.keys({ ...WIDGET_REGISTRY, ...overrideRegistry });
    // ...and cross-check that set against what the server ACTUALLY serves. R1
    // suggested driving the sweep from /api/widgets directly; asserting equality
    // instead gets the same server-truth guarantee without the failure mode that
    // would introduce — if /api/widgets ever returned an empty or partial list,
    // sourcing `ids` from it would silently shrink the sweep to nothing and pass.
    // Here a divergence between "what the server serves" and "what we probe"
    // fails loudly, and the sweep's size can never be set by the thing under test.
    const servedIds = ((await (await fetch(`${url}/api/widgets`)).json()) as Array<{ id: string }>)
      .map((w) => w.id)
      .sort();
    expect(servedIds).toEqual([...ids].sort());
    // Probe concurrently (mt#3047). These requests are independent, but
    // serializing ~20 of them made this test's runtime the SUM of endpoint
    // latencies: fine in isolation (~50-70ms each), but under full-suite
    // parallel load per-request latency inflates and the sum crossed the 15s
    // budget — a timeout that looked like a regression in whatever PR happened
    // to be pushing. Concurrent probing makes the runtime max-latency instead,
    // and without relaxing the budget (so a genuinely slow endpoint is still
    // caught). Collect { id, status } rather than asserting inside the map, so
    // a failure still names the offending widget.
    const results = await Promise.all(
      ids.map(async (id) => ({
        id,
        status: (await fetch(`${url}/api/widget/${id}/data`)).status,
      }))
    );
    const notFound = results.filter((r) => r.status === 404).map((r) => r.id);
    expect(notFound).toEqual([]);

    const missing = await fetch(`${url}/api/widget/not-a-real-widget/data`);
    expect(missing.status).toBe(404);
  });

  // mt#3069: pin the sweep's teeth. Removing a widget's live I/O must not quietly
  // make the assertion above vacuous, so exercise its FAILURE path directly —
  // the same collect-then-filter expression, over a list that deliberately
  // contains an unregistered id. The offender must appear in `notFound` BY NAME.
  // If the collection or the filter ever stops surfacing offenders, this test
  // fails while the sweep above would still pass green.
  test("the sweep's collection names an unregistered id rather than passing silently", async () => {
    const url = await server();
    const probed = ["basic-health", "not-a-real-widget"];
    const results = await Promise.all(
      probed.map(async (id) => ({
        id,
        status: (await fetch(`${url}/api/widget/${id}/data`)).status,
      }))
    );
    const notFound = results.filter((r) => r.status === 404).map((r) => r.id);
    expect(notFound).toEqual(["not-a-real-widget"]);
  });

  // ---------------------------------------------------------------------------
  // Agents widget tests (mt#1145)
  // ---------------------------------------------------------------------------

  /**
   * Build a minimal mock SessionProviderInterface for testing.
   * Only `listSessions` is needed by the agents widget.
   */
  function makeMockProvider(records: SessionRecord[]): SessionProviderInterface {
    return {
      listSessions: async (options?: SessionListOptions) => {
        const excluded = options?.statusNotIn;
        if (excluded && excluded.length > 0) {
          return records.filter((r) => !r.status || !excluded.includes(r.status));
        }
        return records;
      },
      getSession: async () => null,
      getSessionByTaskId: async () => null,
      addSession: async () => {},
      updateSession: async () => {},
      deleteSession: async () => false,
      getRepoPath: async () => "",
      getSessionWorkdir: async () => "",
    };
  }

  // Static base for fixture timestamps — "now" expressed without Date.now().
  // Using new Date() avoids the `no-real-fs-in-tests` lint rule that fires on
  // Date.now() used inside test files.  All offsets are expressed as
  // arithmetic on a base Date object.
  const NOW = new Date();
  const FORTY_FIVE_MIN_AGO = new Date(NOW.getTime() - 45 * 60 * 1000);
  const FIVE_HOURS_AGO = new Date(NOW.getTime() - 5 * 60 * 60 * 1000);
  const TWO_DAYS_AGO = new Date(NOW.getTime() - 2 * 24 * 60 * 60 * 1000);

  /** Fixture: a healthy session with a bound task and open PR.
   * taskId is stored in qualified form because `SessionDbAdapter.addTaskToSession`
   * normalizes via `validateQualifiedTaskId` before persisting (per PR #1030 R2). */
  const healthySession: SessionRecord = {
    sessionId: "aaaaaaaa-0000-0000-0000-000000000001",
    repoName: "minsky",
    repoUrl: "https://github.com/edobry/minsky",
    createdAt: NOW.toISOString(),
    lastActivityAt: NOW.toISOString(),
    taskId: "mt#1145",
    status: SessionStatus.PR_OPEN,
    pullRequest: {
      number: 42,
      url: "https://github.com/edobry/minsky/pull/42",
      state: "open",
      createdAt: NOW.toISOString(),
      headBranch: "task/mt-1145",
      baseBranch: "main",
      lastSynced: NOW.toISOString(),
    },
  };

  /** Fixture: an idle session with no task or PR (last active ~45 min ago) */
  const idleSession: SessionRecord = {
    sessionId: "bbbbbbbb-0000-0000-0000-000000000002",
    repoName: "minsky",
    repoUrl: "https://github.com/edobry/minsky",
    createdAt: FORTY_FIVE_MIN_AGO.toISOString(),
    lastActivityAt: FORTY_FIVE_MIN_AGO.toISOString(),
    status: SessionStatus.ACTIVE,
  };

  /** Fixture: a stale session (last active ~5 hours ago, non-terminal) */
  const staleSession: SessionRecord = {
    sessionId: "cccccccc-0000-0000-0000-000000000003",
    repoName: "minsky",
    repoUrl: "https://github.com/edobry/minsky",
    createdAt: FIVE_HOURS_AGO.toISOString(),
    lastActivityAt: FIVE_HOURS_AGO.toISOString(),
    status: SessionStatus.ACTIVE,
    // stale liveness (>2h), but not orphaned status — included in results
  };

  /** Fixture: a MERGED session (terminal — must be filtered) */
  const mergedSession: SessionRecord = {
    sessionId: "dddddddd-0000-0000-0000-000000000004",
    repoName: "minsky",
    repoUrl: "https://github.com/edobry/minsky",
    createdAt: TWO_DAYS_AGO.toISOString(),
    lastActivityAt: TWO_DAYS_AGO.toISOString(),
    status: SessionStatus.MERGED,
    taskId: "mt#999",
  };

  /** Fixture: a CLOSED session (terminal — must be filtered). PR #1030 R1 added. */
  const closedSession: SessionRecord = {
    sessionId: "eeeeeeee-0000-0000-0000-000000000005",
    repoName: "minsky",
    repoUrl: "https://github.com/edobry/minsky",
    createdAt: TWO_DAYS_AGO.toISOString(),
    lastActivityAt: TWO_DAYS_AGO.toISOString(),
    status: SessionStatus.CLOSED,
    taskId: "mt#888",
  };

  /** Fixture: a session that should appear with the branch as its title. */
  const branchedSession: SessionRecord = {
    sessionId: "ffffffff-0000-0000-0000-000000000006",
    repoName: "minsky",
    repoUrl: "https://github.com/edobry/minsky",
    createdAt: NOW.toISOString(),
    lastActivityAt: NOW.toISOString(),
    status: SessionStatus.ACTIVE,
    branch: "task/mt-1145",
  };

  /** Fixture: a session whose taskId is already in qualified form (mt#NNNN).
   * Verifies the display formatter doesn't double-prefix. PR #1030 R2 added. */
  const qualifiedTaskSession: SessionRecord = {
    sessionId: "11111111-0000-0000-0000-000000000007",
    repoName: "minsky",
    repoUrl: "https://github.com/edobry/minsky",
    createdAt: NOW.toISOString(),
    lastActivityAt: NOW.toISOString(),
    status: SessionStatus.ACTIVE,
    taskId: "mt#1145", // already qualified — must NOT become "mt#mt#1145"
  };

  // 9a. Agents widget present in /api/widgets when enabled
  test("agents widget present in /api/widgets when enabled", async () => {
    const agentsWidget = createAgentsWidget(async () => makeMockProvider([]));
    const url = await server({
      overrideRegistry: { agents: agentsWidget },
    });
    const res = await fetch(`${url}/api/widgets`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string }>;
    const ids = body.map((w) => w.id);
    expect(ids).toContain("agents");
  });

  // 9b. /api/widget/agents/data returns {state:"ok", payload:{agents:[...]}} shape
  test("/api/widget/agents/data returns ok with agents payload (healthy + idle)", async () => {
    const agentsWidget = createAgentsWidget(async () =>
      makeMockProvider([healthySession, idleSession])
    );
    const url = await server({
      overrideRegistry: { agents: agentsWidget },
    });
    const res = await fetch(`${url}/api/widget/agents/data`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      state: string;
      payload: { agents: AgentRow[] };
    };
    expect(body.state).toBe("ok");
    expect(Array.isArray(body.payload.agents)).toBe(true);
    expect(body.payload.agents.length).toBe(2);

    const sessionIds = body.payload.agents.map((a) => a.sessionId);
    expect(sessionIds).toContain(healthySession.sessionId);
    expect(sessionIds).toContain(idleSession.sessionId);

    // Healthy session should have PR fields
    const healthy = body.payload.agents.find((a) => a.sessionId === healthySession.sessionId);
    if (!healthy) throw new Error("healthy session missing from response");
    expect(healthy.liveness).toBe("healthy");
    expect(healthy.taskId).toBe("mt#1145");
    expect(healthy.prNumber).toBe(42);
    expect(healthy.prStatus).toBe("open");

    // Idle session should have no task or PR
    const idle = body.payload.agents.find((a) => a.sessionId === idleSession.sessionId);
    if (!idle) throw new Error("idle session missing from response");
    expect(idle.liveness).toBe("idle");
    expect(idle.taskId).toBeNull();
    expect(idle.prNumber).toBeNull();
  });

  // 9c. Agents widget filters out terminal-status sessions (MERGED + CLOSED)
  // and keeps stale-but-non-terminal sessions. The spec calls out both MERGED
  // and CLOSED explicitly (PR #1030 R1 reviewer finding — original test
  // covered only MERGED).
  test("agents widget filters out MERGED + CLOSED, keeps stale non-terminal", async () => {
    const agentsWidget = createAgentsWidget(async () =>
      makeMockProvider([healthySession, staleSession, mergedSession, closedSession])
    );
    const url = await server({
      overrideRegistry: { agents: agentsWidget },
    });
    const res = await fetch(`${url}/api/widget/agents/data`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      state: string;
      payload: { agents: AgentRow[] };
    };
    expect(body.state).toBe("ok");

    const sessionIds = body.payload.agents.map((a) => a.sessionId);
    // MERGED + CLOSED (terminal) must be absent
    expect(sessionIds).not.toContain(mergedSession.sessionId);
    expect(sessionIds).not.toContain(closedSession.sessionId);
    // healthy and stale (non-terminal) must be present
    expect(sessionIds).toContain(healthySession.sessionId);
    expect(sessionIds).toContain(staleSession.sessionId);
  });

  // 9c'. Agents widget renders branch as title when available
  // (PR #1030 R1 reviewer finding: 8-char sessionId prefix risks collision —
  // resolved by preferring `record.branch ?? full sessionId`).
  test("agents widget uses branch as title when present, full sessionId otherwise", async () => {
    const agentsWidget = createAgentsWidget(async () =>
      makeMockProvider([healthySession, branchedSession])
    );
    const url = await server({
      overrideRegistry: { agents: agentsWidget },
    });
    const res = await fetch(`${url}/api/widget/agents/data`);
    const body = (await res.json()) as {
      state: string;
      payload: { agents: AgentRow[] };
    };
    expect(body.state).toBe("ok");

    const healthy = body.payload.agents.find((a) => a.sessionId === healthySession.sessionId);
    const branched = body.payload.agents.find((a) => a.sessionId === branchedSession.sessionId);
    // Branched session renders its branch as title (not an 8-char prefix)
    expect(branched?.title).toBe("task/mt-1145");
    // Healthy session has no branch → full sessionId is the title (no prefix-truncation)
    expect(healthy?.title).toBe(healthySession.sessionId);
    expect(healthy?.title).not.toMatch(/^session [a-f0-9]{8}$/);
  });

  // 9c''. Agents widget doesn't double-prefix already-qualified taskIds
  // (PR #1030 R2 reviewer finding: SessionDbAdapter.addTaskToSession normalizes
  // to "mt#NNNN" form before persisting, so storage may already hold a
  // qualified ID; the display formatter must be idempotent.)
  test("agents widget doesn't double-prefix already-qualified taskIds", async () => {
    const agentsWidget = createAgentsWidget(async () => makeMockProvider([qualifiedTaskSession]));
    const url = await server({
      overrideRegistry: { agents: agentsWidget },
    });
    const res = await fetch(`${url}/api/widget/agents/data`);
    const body = (await res.json()) as {
      state: string;
      payload: { agents: AgentRow[] };
    };
    expect(body.state).toBe("ok");

    const row = body.payload.agents.find((a) => a.sessionId === qualifiedTaskSession.sessionId);
    expect(row?.taskId).toBe("mt#1145");
    expect(row?.taskId).not.toBe("mt#mt#1145");
  });

  // 9d. Agents widget returns degraded when provider throws
  test("agents widget returns degraded when session provider throws", async () => {
    const agentsWidget = createAgentsWidget(async () => {
      throw new Error("DB connection failed");
    });
    const url = await server({
      overrideRegistry: { agents: agentsWidget },
    });
    const res = await fetch(`${url}/api/widget/agents/data`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { state: string; reason: string };
    expect(body.state).toBe("degraded");
    // Pin the COMPOSED shape, not two independent substring hits (PR #2702 R1):
    // separate `toMatch`es for the label and the message pass even if the
    // separator or ordering regresses, which is the format this widget's
    // operator-facing text depends on.
    expect(body.reason).toBe("session_list: DB connection failed");
  });

  // ---------------------------------------------------------------------------
  // Task graph widget tests (mt#1146)
  // ---------------------------------------------------------------------------

  /**
   * Build a minimal mock TaskGraphDeps for testing.
   * Accepts fixture tasks and relationships.
   */
  function makeMockTaskGraphDeps(
    tasks: Array<{ id: string; title: string; status: string }>,
    relationships: Array<{ fromTaskId: string; toTaskId: string }>
  ): TaskGraphDeps {
    const mockTaskService = {
      listTasks: async () =>
        tasks.map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          // minimal Task shape — other fields unused by the widget
          specPath: "",
          description: "",
        })),
      getTask: async (id: string) => tasks.find((t) => t.id === id) ?? null,
      getTaskStatus: async () => undefined,
      setTaskStatus: async () => ({ recordsAffected: 1 }),
      createTaskFromTitleAndSpec: async () => {
        throw new Error("not implemented");
      },
      deleteTask: async () => false,
      getTasks: async () => [],
      getTaskSpecContent: async () => {
        throw new Error("not implemented");
      },
      getWorkspacePath: () => "/mock",
    };

    const mockTaskGraphService = {
      getAllRelationships: async (_type?: string) =>
        relationships.map((r) => ({
          fromTaskId: r.fromTaskId,
          toTaskId: r.toTaskId,
          type: "depends" as const,
        })),
      // stub other methods to satisfy interface
      addDependency: async () => ({ created: false }),
      removeDependency: async () => ({ removed: false }),
      listDependencies: async () => [],
      listDependents: async () => [],
      addParent: async () => ({ created: false }),
      removeParent: async () => ({ removed: false }),
      reparent: async () => ({ taskId: "", previousParent: null, newParent: null }),
      getParent: async () => null,
      listChildren: async () => [],
      getAncestors: async () => [],
      getTransitiveDependencies: async () => new Set<string>(),
      getRelationshipsForTasks: async () => [],
    };

    return {
      taskService: mockTaskService as unknown as TaskGraphDeps["taskService"],
      taskGraphService: mockTaskGraphService as unknown as TaskGraphDeps["taskGraphService"],
    };
  }

  // Fixture: 3 tasks, 2 dependency edges
  const FIXTURE_TASKS = [
    { id: "mt#1", title: "Root Task", status: "DONE" },
    { id: "mt#2", title: "Middle Task", status: "IN-PROGRESS" },
    { id: "mt#3", title: "Leaf Task", status: "TODO" },
  ];
  const FIXTURE_EDGES = [
    { fromTaskId: "mt#2", toTaskId: "mt#1" }, // mt#2 depends on mt#1
    { fromTaskId: "mt#3", toTaskId: "mt#2" }, // mt#3 depends on mt#2
  ];

  // 10a. task-graph widget present in /api/widgets when enabled
  test("task-graph widget present in /api/widgets when enabled", async () => {
    const widget = createTaskGraphWidget(async () =>
      makeMockTaskGraphDeps(FIXTURE_TASKS, FIXTURE_EDGES)
    );
    const url = await server({
      overrideRegistry: { "task-graph": widget },
    });
    const res = await fetch(`${url}/api/widgets`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string }>;
    const ids = body.map((w) => w.id);
    expect(ids).toContain("task-graph");
  });

  // 10b. /api/widget/task-graph/data returns {state:"ok", payload:{nodes,edges}} shape
  test("/api/widget/task-graph/data returns ok with nodes and edges", async () => {
    const widget = createTaskGraphWidget(async () =>
      makeMockTaskGraphDeps(FIXTURE_TASKS, FIXTURE_EDGES)
    );
    const url = await server({
      overrideRegistry: { "task-graph": widget },
    });
    const res = await fetch(`${url}/api/widget/task-graph/data`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      state: string;
      payload: { nodes: GraphNode[]; edges: GraphEdge[] };
    };
    expect(body.state).toBe("ok");

    // Nodes: 3 tasks in the fixture
    expect(Array.isArray(body.payload.nodes)).toBe(true);
    expect(body.payload.nodes.length).toBe(3);

    const nodeIds = body.payload.nodes.map((n) => n.id);
    expect(nodeIds).toContain("mt#1");
    expect(nodeIds).toContain("mt#2");
    expect(nodeIds).toContain("mt#3");

    // Status is propagated correctly
    const rootNode = body.payload.nodes.find((n) => n.id === "mt#1");
    expect(rootNode?.status).toBe("DONE");
    const leafNode = body.payload.nodes.find((n) => n.id === "mt#3");
    expect(leafNode?.status).toBe("TODO");

    // Edges: 2 dependency edges
    expect(Array.isArray(body.payload.edges)).toBe(true);
    expect(body.payload.edges.length).toBe(2);

    const edgeSources = body.payload.edges.map((e) => e.source);
    expect(edgeSources).toContain("mt#2");
    expect(edgeSources).toContain("mt#3");
  });

  // 10d. task-graph widget filters out edges referencing unknown task IDs
  // (PR #1031 R1 reviewer finding: original code fabricated phantom TODO nodes
  // for orphaned relationships; the fix filters them out entirely.)
  test("task-graph widget filters out edges that reference unknown task IDs", async () => {
    const widget = createTaskGraphWidget(async () =>
      makeMockTaskGraphDeps(
        // Two real tasks
        [
          { id: "mt#1", title: "Real task A", status: "READY" },
          { id: "mt#2", title: "Real task B", status: "IN-PROGRESS" },
        ],
        // Three relationships: one valid (mt#2 → mt#1), two orphaned
        // (referencing mt#999 / mt#888 which don't exist in listTasks)
        [
          { fromTaskId: "mt#2", toTaskId: "mt#1" }, // valid
          { fromTaskId: "mt#999", toTaskId: "mt#1" }, // orphan source
          { fromTaskId: "mt#2", toTaskId: "mt#888" }, // orphan target
        ]
      )
    );
    const url = await server({
      overrideRegistry: { "task-graph": widget },
    });
    const res = await fetch(`${url}/api/widget/task-graph/data`);
    const body = (await res.json()) as {
      state: string;
      payload: { nodes: GraphNode[]; edges: GraphEdge[] };
    };
    expect(body.state).toBe("ok");

    // No phantom nodes — only the 2 real tasks should appear
    const nodeIds = body.payload.nodes.map((n) => n.id);
    expect(nodeIds.length).toBe(2);
    expect(nodeIds).toContain("mt#1");
    expect(nodeIds).toContain("mt#2");
    expect(nodeIds).not.toContain("mt#999");
    expect(nodeIds).not.toContain("mt#888");

    // Only the valid edge survived
    expect(body.payload.edges.length).toBe(1);
    const edge = body.payload.edges[0];
    if (!edge) throw new Error("expected one edge to survive filtering");
    expect(edge).toMatchObject({ source: "mt#2", target: "mt#1" });
    // Edge ID includes the relationship-type prefix (mt#1031 R2 reviewer
    // finding — guards against collision if other relationship types added)
    expect(edge.id).toBe("depends:mt#2->mt#1");
  });

  // 10c. task-graph widget returns degraded when the underlying provider throws
  test("task-graph widget returns degraded when dep provider throws", async () => {
    const widget = createTaskGraphWidget(async () => {
      throw new Error("task DB unavailable");
    });
    const url = await server({
      overrideRegistry: { "task-graph": widget },
    });
    const res = await fetch(`${url}/api/widget/task-graph/data`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { state: string; reason: string };
    expect(body.state).toBe("degraded");
    expect(body.reason).toMatch(/task_graph/i);
    expect(body.reason).toMatch(/task DB unavailable/i);
  });

  // ---------------------------------------------------------------------------
  // Workstreams widget tests (mt#1452)
  // ---------------------------------------------------------------------------

  /**
   * Build a minimal mock WorkstreamsDeps for testing.
   * Accepts fixture tasks and parent relationships.
   * Edge direction: fromTaskId = child, toTaskId = parent
   */
  function makeMockWorkstreamsDeps(
    tasks: Array<{ id: string; title: string; status: string }>,
    parentRels: Array<{ fromTaskId: string; toTaskId: string }>
  ): WorkstreamsDeps {
    const mockTaskService = {
      // Accept the production `options` parameter even though the v0 fixture
      // does not filter. PR #1032 R1 reviewer finding: a mock that drops the
      // `options` arg silently masks regressions if the widget ever starts
      // passing meaningful filter options. Marking it `_options` documents
      // the deliberate v0 no-op and keeps the signature in sync with
      // TaskServiceInterface.listTasks.
      listTasks: async (_options?: unknown) =>
        tasks.map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          // minimal Task shape — other fields unused by the widget
          specPath: "",
          description: "",
        })),
      getTask: async (id: string) => tasks.find((t) => t.id === id) ?? null,
      getTaskStatus: async () => undefined,
      setTaskStatus: async () => ({ recordsAffected: 1 }),
      createTaskFromTitleAndSpec: async () => {
        throw new Error("not implemented");
      },
      deleteTask: async () => false,
      getTasks: async () => [],
      getTaskSpecContent: async () => {
        throw new Error("not implemented");
      },
      getWorkspacePath: () => "/mock",
    };

    const mockTaskGraphService = {
      getAllRelationships: async (_type?: string) =>
        parentRels.map((r) => ({
          fromTaskId: r.fromTaskId,
          toTaskId: r.toTaskId,
          type: "parent" as const,
        })),
      // stub other methods to satisfy interface
      addDependency: async () => ({ created: false }),
      removeDependency: async () => ({ removed: false }),
      listDependencies: async () => [],
      listDependents: async () => [],
      addParent: async () => ({ created: false }),
      removeParent: async () => ({ removed: false }),
      reparent: async () => ({ taskId: "", previousParent: null, newParent: null }),
      getParent: async () => null,
      listChildren: async () => [],
      getAncestors: async () => [],
      getTransitiveDependencies: async () => new Set<string>(),
      getRelationshipsForTasks: async () => [],
    };

    return {
      taskService: mockTaskService as unknown as WorkstreamsDeps["taskService"],
      taskGraphService: mockTaskGraphService as unknown as WorkstreamsDeps["taskGraphService"],
    };
  }

  // 11a. workstreams widget present in /api/widgets when enabled
  test("workstreams widget present in /api/widgets when enabled", async () => {
    const widget = createWorkstreamsWidget(async () => makeMockWorkstreamsDeps([], []));
    const url = await server({
      overrideRegistry: { workstreams: widget },
    });
    const res = await fetch(`${url}/api/widgets`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string }>;
    const ids = body.map((w) => w.id);
    expect(ids).toContain("workstreams");
  });

  // 11b. ok payload — 1 active parent (3 children: IN-PROGRESS, DONE, TODO) +
  // 1 inactive parent (1 child, DONE only) → 1 workstream returned, counts correct
  test("/api/widget/workstreams/data returns ok with correct workstream rollup", async () => {
    // Parent mt#10 has children: mt#11 (IN-PROGRESS), mt#12 (DONE), mt#13 (TODO) → active
    // Parent mt#20 has children: mt#21 (DONE only) → inactive (no active children)
    const tasks = [
      { id: "mt#10", title: "Active Parent", status: "IN-PROGRESS" },
      { id: "mt#11", title: "Child In Progress", status: "IN-PROGRESS" },
      { id: "mt#12", title: "Child Done", status: "DONE" },
      { id: "mt#13", title: "Child Todo", status: "TODO" },
      { id: "mt#20", title: "Inactive Parent", status: "DONE" },
      { id: "mt#21", title: "Done Child", status: "DONE" },
    ];
    // fromTaskId = child, toTaskId = parent
    const parentRels = [
      { fromTaskId: "mt#11", toTaskId: "mt#10" },
      { fromTaskId: "mt#12", toTaskId: "mt#10" },
      { fromTaskId: "mt#13", toTaskId: "mt#10" },
      { fromTaskId: "mt#21", toTaskId: "mt#20" },
    ];

    const widget = createWorkstreamsWidget(async () => makeMockWorkstreamsDeps(tasks, parentRels));
    const url = await server({
      overrideRegistry: { workstreams: widget },
    });
    const res = await fetch(`${url}/api/widget/workstreams/data`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      state: string;
      payload: { workstreams: WorkstreamCard[] };
    };
    expect(body.state).toBe("ok");

    // Only 1 workstream: the active parent
    expect(Array.isArray(body.payload.workstreams)).toBe(true);
    expect(body.payload.workstreams.length).toBe(1);

    const card = body.payload.workstreams[0];
    if (!card) throw new Error("expected one workstream card");

    expect(card.parentId).toBe("mt#10");
    expect(card.parentTitle).toBe("Active Parent");

    // Counts: 2 active (IN-PROGRESS + TODO), 1 done
    expect(card.activeChildCount).toBe(2);
    expect(card.doneChildCount).toBe(1);
    expect(card.blockedChildCount).toBe(0);

    // Children sorted by status weight: IN-PROGRESS (0) → TODO (4) → DONE (6)
    expect(card.children.length).toBe(3);
    expect(card.children[0]?.status).toBe("IN-PROGRESS");
    expect(card.children[2]?.status).toBe("DONE");
  });

  // 11c. degraded — provider throws → reason matches /workstreams error/
  test("workstreams widget returns degraded when dep provider throws", async () => {
    const widget = createWorkstreamsWidget(async () => {
      throw new Error("task DB connection failed");
    });
    const url = await server({
      overrideRegistry: { workstreams: widget },
    });
    const res = await fetch(`${url}/api/widget/workstreams/data`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { state: string; reason: string };
    expect(body.state).toBe("degraded");
    expect(body.reason).toMatch(/workstreams/i);
    expect(body.reason).toMatch(/task DB connection failed/i);
  });

  // 11d. empty — no parent relationships at all → {workstreams: []} with state: "ok"
  test("workstreams widget returns empty list when no parent relationships exist", async () => {
    const tasks = [
      { id: "mt#1", title: "Solo Task A", status: "IN-PROGRESS" },
      { id: "mt#2", title: "Solo Task B", status: "TODO" },
    ];
    // No parent relationships at all
    const widget = createWorkstreamsWidget(async () => makeMockWorkstreamsDeps(tasks, []));
    const url = await server({
      overrideRegistry: { workstreams: widget },
    });
    const res = await fetch(`${url}/api/widget/workstreams/data`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      state: string;
      payload: { workstreams: WorkstreamCard[] };
    };
    expect(body.state).toBe("ok");
    expect(Array.isArray(body.payload.workstreams)).toBe(true);
    expect(body.payload.workstreams.length).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // 11e–11h. Slice/altitude parameterization (mt#2385)
  // ---------------------------------------------------------------------------

  // Shared fixture: parent mt#10 with IN-PROGRESS / DONE / TODO children (all
  // three non-actionable-only parents excluded by "actionable"), and parent
  // mt#30 whose only non-terminal child is TODO (upcoming, not actionable).
  function makeAltitudeFixture() {
    const tasks = [
      { id: "mt#10", title: "Active Parent", status: "IN-PROGRESS" },
      { id: "mt#11", title: "Child In Progress", status: "IN-PROGRESS" },
      { id: "mt#12", title: "Child Done", status: "DONE" },
      { id: "mt#13", title: "Child Todo", status: "TODO" },
      { id: "mt#30", title: "Upcoming Parent", status: "TODO" },
      { id: "mt#31", title: "Upcoming Child", status: "TODO" },
    ];
    const parentRels = [
      { fromTaskId: "mt#11", toTaskId: "mt#10" },
      { fromTaskId: "mt#12", toTaskId: "mt#10" },
      { fromTaskId: "mt#13", toTaskId: "mt#10" },
      { fromTaskId: "mt#31", toTaskId: "mt#30" },
    ];
    return makeMockWorkstreamsDeps(tasks, parentRels);
  }

  // 11e. rollup altitude → cards keep counts but carry no child rows; altitude echoed
  test("workstreams ?altitude=rollup returns header-only cards with counts intact", async () => {
    const widget = createWorkstreamsWidget(async () => makeAltitudeFixture());
    const url = await server({ overrideRegistry: { workstreams: widget } });
    const res = await fetch(`${url}/api/widget/workstreams/data?altitude=rollup`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      state: string;
      payload: { workstreams: WorkstreamCard[]; altitude: string };
    };
    expect(body.state).toBe("ok");
    expect(body.payload.altitude).toBe("rollup");
    // Both active workstreams present, children stripped, counts preserved
    expect(body.payload.workstreams.length).toBe(2);
    for (const card of body.payload.workstreams) {
      expect(card.children.length).toBe(0);
    }
    const active = body.payload.workstreams.find((w) => w.parentId === "mt#10");
    expect(active?.activeChildCount).toBe(2);
    expect(active?.doneChildCount).toBe(1);
  });

  // 11f. actionable altitude → children narrowed to actionable-now statuses;
  // workstreams without any actionable child are dropped entirely
  test("workstreams ?altitude=actionable narrows children and drops non-actionable workstreams", async () => {
    const widget = createWorkstreamsWidget(async () => makeAltitudeFixture());
    const url = await server({ overrideRegistry: { workstreams: widget } });
    const res = await fetch(`${url}/api/widget/workstreams/data?altitude=actionable`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      state: string;
      payload: { workstreams: WorkstreamCard[]; altitude: string };
    };
    expect(body.state).toBe("ok");
    expect(body.payload.altitude).toBe("actionable");
    // mt#30 (only TODO child — upcoming, not actionable) is dropped
    expect(body.payload.workstreams.length).toBe(1);
    const card = body.payload.workstreams[0];
    expect(card?.parentId).toBe("mt#10");
    // Only the IN-PROGRESS child survives the narrowing (DONE + TODO excluded)
    expect(card?.children.length).toBe(1);
    expect(card?.children[0]?.status).toBe("IN-PROGRESS");
    // Counts still describe the COMPLETE child set, not the narrowed rows
    expect(card?.activeChildCount).toBe(2);
    expect(card?.doneChildCount).toBe(1);
  });

  // 11g. unknown altitude value → falls back to the full slice (never an error)
  test("workstreams unknown altitude value falls back to full", async () => {
    const widget = createWorkstreamsWidget(async () => makeAltitudeFixture());
    const url = await server({ overrideRegistry: { workstreams: widget } });
    const res = await fetch(`${url}/api/widget/workstreams/data?altitude=ceo`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      state: string;
      payload: { workstreams: WorkstreamCard[]; altitude: string };
    };
    expect(body.state).toBe("ok");
    expect(body.payload.altitude).toBe("full");
    const card = body.payload.workstreams.find((w) => w.parentId === "mt#10");
    expect(card?.children.length).toBe(3);
  });

  // 11h. acceptance: two distinct altitudes return two distinct slices
  test("workstreams two distinct altitudes return two distinct slices", async () => {
    const widget = createWorkstreamsWidget(async () => makeAltitudeFixture());
    const url = await server({ overrideRegistry: { workstreams: widget } });

    const [rollupRes, actionableRes] = await Promise.all([
      fetch(`${url}/api/widget/workstreams/data?altitude=rollup`),
      fetch(`${url}/api/widget/workstreams/data?altitude=actionable`),
    ]);
    const rollup = (await rollupRes.json()) as {
      payload: { workstreams: WorkstreamCard[]; altitude: string };
    };
    const actionable = (await actionableRes.json()) as {
      payload: { workstreams: WorkstreamCard[]; altitude: string };
    };

    expect(rollup.payload.altitude).not.toBe(actionable.payload.altitude);
    expect(rollup.payload.workstreams.length).not.toBe(actionable.payload.workstreams.length);
  });

  // ---------------------------------------------------------------------------
  // Attention widget tests (mt#1147)
  // ---------------------------------------------------------------------------

  // Shared test constants — avoids magic-string duplication across cases
  const KIND_DIRECTION = "direction.decide" as const;
  const KIND_AUTH = "authorization.approve" as const;
  const REQ_TASK1 = "minsky.native-subagent:task:mt#1" as const;
  const REQ_TASK2 = "minsky.native-subagent:task:mt#2" as const;

  /**
   * Build a FakeAskRepository seeded with the given Asks.
   * Uses _seedAtState to insert pre-built Asks at specific states.
   */
  function makeFakeRepo(
    asks: Array<{
      id: string;
      kind: AttentionAsk["kind"];
      state: "suspended" | "routed";
      title: string;
      question: string;
      requestor: string;
      routingTarget?: string;
      parentTaskId?: string;
      serviceStrategy?: "asap" | "scheduled" | "deadline-bound";
      windowKey?: string;
      windowMissedCount?: number;
      options?: Array<{ label: string; value: unknown; description?: string }>;
      deadline?: string;
      metadata?: Record<string, unknown>;
    }>
  ): FakeAskRepository {
    const repo = new FakeAskRepository();
    const now = new Date().toISOString();
    for (const a of asks) {
      repo._seedAtState({
        id: a.id,
        kind: a.kind,
        state: a.state,
        classifierVersion: "v1",
        title: a.title,
        question: a.question,
        requestor: a.requestor,
        routingTarget: a.routingTarget,
        parentTaskId: a.parentTaskId,
        parentSessionId: undefined,
        options: a.options,
        contextRefs: undefined,
        deadline: a.deadline,
        serviceStrategy: a.serviceStrategy,
        windowKey: a.windowKey,
        windowMissedCount: a.windowMissedCount ?? 0,
        forceImmediate: false,
        metadata: a.metadata ?? {},
        createdAt: now,
      });
    }
    return repo;
  }

  // 12a. Attention widget present in /api/widgets when enabled
  test("attention widget present in /api/widgets when enabled", async () => {
    const repo = makeFakeRepo([]);
    const widget = createAttentionWidget(async () => ({ repo, activeWindowKey: null }));
    const url = await server({
      overrideRegistry: { attention: widget },
    });
    const res = await fetch(`${url}/api/widgets`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string }>;
    expect(body.map((w) => w.id)).toContain("attention");
  });

  // 12b. Empty state — no pending asks → ok payload with cohort: [], totalPending: 0
  test("attention widget returns ok payload with empty cohort when no asks exist", async () => {
    const repo = makeFakeRepo([]);
    const widget = createAttentionWidget(async () => ({ repo, activeWindowKey: null }));
    const url = await server({
      overrideRegistry: { attention: widget },
    });
    const res = await fetch(`${url}/api/widget/attention/data`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { state: string; payload: AttentionPayload };
    expect(body.state).toBe("ok");
    expect(Array.isArray(body.payload.cohort)).toBe(true);
    expect(body.payload.cohort.length).toBe(0);
    expect(body.payload.totalPending).toBe(0);
    expect(body.payload.activeWindow).toBeNull();
  });

  // 12c. direction.decide Ask routed to operator appears in cohort
  test("attention widget returns direction.decide ask in cohort when operator-routed", async () => {
    const repo = makeFakeRepo([
      {
        id: "ask-1",
        kind: KIND_DIRECTION,
        state: "suspended",
        title: "Choose approach",
        question: "Which architectural approach to take?",
        requestor: "minsky.native-subagent:task:mt#1147",
        routingTarget: "operator",
        parentTaskId: "mt#1147",
        options: [
          { label: "Option A", value: "a", description: "Fast approach" },
          { label: "Option B", value: "b", description: "Thorough approach" },
        ],
      },
    ]);
    const widget = createAttentionWidget(async () => ({ repo, activeWindowKey: null }));
    const url = await server({
      overrideRegistry: { attention: widget },
    });
    const res = await fetch(`${url}/api/widget/attention/data`);
    const body = (await res.json()) as { state: string; payload: AttentionPayload };
    expect(body.state).toBe("ok");
    expect(body.payload.cohort.length).toBe(1);
    expect(body.payload.totalPending).toBe(1);

    const ask = body.payload.cohort[0];
    if (!ask) throw new Error("expected one ask in cohort");
    expect(ask.id).toBe("ask-1");
    expect(ask.kind).toBe(KIND_DIRECTION);
    expect(ask.options).toHaveLength(2);
    expect(ask.parentTaskId).toBe("mt#1147");
  });

  // 12d. Policy-resolved asks (routingTarget==="policy" or state==="closed") never appear
  test("attention widget never surfaces policy-resolved or closed asks", async () => {
    const repo = makeFakeRepo([
      {
        id: "ask-good",
        kind: KIND_DIRECTION,
        state: "suspended",
        title: "Visible ask",
        question: "What to do?",
        requestor: REQ_TASK1,
        routingTarget: "operator",
        parentTaskId: "mt#1",
      },
    ]);
    // Also seed a closed ask directly
    repo._seedAtState({
      id: "ask-closed",
      kind: KIND_AUTH,
      state: "closed",
      classifierVersion: "v1",
      title: "Closed ask",
      question: "Approve?",
      requestor: REQ_TASK2,
      routingTarget: "policy",
      parentTaskId: "mt#2",
      parentSessionId: undefined,
      options: undefined,
      contextRefs: undefined,
      deadline: undefined,
      serviceStrategy: undefined,
      windowKey: undefined,
      windowMissedCount: 0,
      forceImmediate: false,
      metadata: {},
      createdAt: new Date().toISOString(),
      closedAt: new Date().toISOString(),
    });

    const widget = createAttentionWidget(async () => ({ repo, activeWindowKey: null }));
    const url = await server({
      overrideRegistry: { attention: widget },
    });
    const res = await fetch(`${url}/api/widget/attention/data`);
    const body = (await res.json()) as { state: string; payload: AttentionPayload };
    expect(body.state).toBe("ok");
    // Only the visible ask appears — closed/policy asks filtered
    const ids = body.payload.cohort.map((a) => a.id);
    expect(ids).toContain("ask-good");
    expect(ids).not.toContain("ask-closed");
  });

  // 12e. Multiple kind asks — priority ordering: stuck.unblock > authorization.approve > direction.decide
  test("attention widget returns asks in priority order across kinds", async () => {
    const baseTime = new Date().toISOString();
    const repo = makeFakeRepo([
      {
        id: "ask-direction",
        kind: KIND_DIRECTION,
        state: "suspended",
        title: "Direction ask",
        question: "Which way?",
        requestor: REQ_TASK1,
        routingTarget: "operator",
        parentTaskId: "mt#1",
      },
      {
        id: "ask-stuck",
        kind: "stuck.unblock",
        state: "suspended",
        title: "Stuck ask",
        question: "I am stuck",
        requestor: REQ_TASK2,
        routingTarget: "operator",
        parentTaskId: "mt#2",
      },
      {
        id: "ask-auth",
        kind: KIND_AUTH,
        state: "suspended",
        title: "Auth ask",
        question: "Can I proceed?",
        requestor: "minsky.native-subagent:task:mt#3",
        routingTarget: "operator",
        parentTaskId: "mt#3",
      },
    ]);
    void baseTime; // suppress unused-var
    const widget = createAttentionWidget(async () => ({ repo, activeWindowKey: null }));
    const url = await server({
      overrideRegistry: { attention: widget },
    });
    const res = await fetch(`${url}/api/widget/attention/data`);
    const body = (await res.json()) as { state: string; payload: AttentionPayload };
    expect(body.state).toBe("ok");
    expect(body.payload.cohort.length).toBe(3);

    const kinds = body.payload.cohort.map((a) => a.kind);
    expect(kinds[0]).toBe("stuck.unblock");
    expect(kinds[1]).toBe(KIND_AUTH);
    expect(kinds[2]).toBe(KIND_DIRECTION);
  });

  // 12f. Resolve endpoint — POST /api/asks/:id/resolve transitions Ask to closed
  test("POST /api/asks/:id/resolve marks ask as closed via FakeAskRepository", async () => {
    const repo = makeFakeRepo([
      {
        id: "ask-to-resolve",
        kind: KIND_DIRECTION,
        state: "suspended",
        title: "Resolve me",
        question: "Pick one",
        requestor: REQ_TASK1,
        routingTarget: "operator",
        options: [{ label: "Yes", value: "yes" }],
      },
    ]);
    const url = await server({
      overrideRegistry: {},
      overrideAskRepository: repo,
    });
    const res = await fetch(`${url}/api/asks/ask-to-resolve/resolve`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        responder: "operator",
        payload: { chosen: "yes" },
        attentionCost: { transport: "inbox", resolvedIn: "inbox" },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; id: string; state: string };
    expect(body.ok).toBe(true);
    expect(body.id).toBe("ask-to-resolve");
    expect(body.state).toBe("closed");

    // Verify state changed in repo
    const updated = await repo.getById("ask-to-resolve");
    expect(updated?.state).toBe("closed");
  });

  // 12f-2. Resolve endpoint — attentionCost is ALWAYS server-computed (mt#2615).
  // A client-supplied attentionCost (however it got there — buggy UI, replay,
  // tampering) must never be persisted; the server's fixed inbox/inbox value
  // wins regardless of what the request body carries.
  test("POST /api/asks/:id/resolve ignores client-supplied attentionCost and always uses the server-computed value", async () => {
    const repo = makeFakeRepo([
      {
        id: "ask-attention-cost-guard",
        kind: KIND_DIRECTION,
        state: "suspended",
        title: "Resolve me",
        question: "Pick one",
        requestor: REQ_TASK1,
        routingTarget: "operator",
        options: [{ label: "Yes", value: "yes" }],
      },
    ]);
    const url = await server({
      overrideRegistry: {},
      overrideAskRepository: repo,
    });
    const res = await fetch(`${url}/api/asks/ask-attention-cost-guard/resolve`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        responder: "operator",
        payload: { chosen: "yes" },
        // Bogus client-supplied attentionCost — must be ignored entirely.
        attentionCost: { transport: "elicitation", resolvedIn: "policy", tokenCost: 999999 },
      }),
    });
    expect(res.status).toBe(200);

    const updated = await repo.getById("ask-attention-cost-guard");
    expect(updated?.state).toBe("closed");
    expect(updated?.response?.attentionCost?.transport).toBe("inbox");
    expect(updated?.response?.attentionCost?.resolvedIn).toBe("inbox");
    expect(updated?.response?.attentionCost?.tokenCost).toBeUndefined();
  });

  // 12f-3. Resolve endpoint — suspended-state validation (mt#2615): resolving
  // an already-closed Ask must return 409, not silently "succeed" or 500.
  test("POST /api/asks/:id/resolve returns 409 when Ask is not in suspended state", async () => {
    const askId = "ask-already-closed";
    const repo = makeFakeRepo([
      {
        id: askId,
        kind: KIND_DIRECTION,
        state: "suspended",
        title: "Already closed",
        question: "Pick one",
        requestor: REQ_TASK1,
        routingTarget: "operator",
        options: [{ label: "Yes", value: "yes" }],
      },
    ]);
    // Walk it to closed via the state machine before the endpoint ever sees it.
    await repo.transition(askId, "responded");
    await repo.transition(askId, "closed");

    const url = await server({
      overrideRegistry: {},
      overrideAskRepository: repo,
    });
    const res = await fetch(`${url}/api/asks/${askId}/resolve`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ responder: "operator", payload: { chosen: "yes" } }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/only "suspended" Asks can be responded to/);
  });

  // 12f-4. Resolve endpoint — concurrent-transition race (mt#2615 R1 review):
  // a concurrent actor transitions the Ask between the route's own
  // routingTarget gate check and respondAndCloseAsk's atomic write. The
  // ConcurrentTransitionError thrown by the FakeAskRepository must be
  // normalized to the SAME "only suspended Asks..." message shape and mapped
  // to 409 — not fall through to 500.
  test("POST /api/asks/:id/resolve returns 409 on a concurrent-transition race", async () => {
    const askId = "ask-race";
    const repo = makeFakeRepo([
      {
        id: askId,
        kind: KIND_DIRECTION,
        state: "suspended",
        title: "Race me",
        question: "Pick one",
        requestor: REQ_TASK1,
        routingTarget: "operator",
        options: [{ label: "Yes", value: "yes" }],
      },
    ]);

    // Call 1 is the route's own routingTarget gate check (must observe
    // "suspended" untouched). Call 2 is respondAndCloseAsk's internal
    // precondition check — race the underlying row to "cancelled" right
    // after it reads (but before) respondAndClose's own atomic read.
    let getByIdCalls = 0;
    const originalGetById = repo.getById.bind(repo);
    repo.getById = async (id: string) => {
      getByIdCalls++;
      const result = await originalGetById(id);
      if (getByIdCalls === 2 && result?.state === "suspended") {
        repo._seedAtState({ ...result, state: "cancelled" });
      }
      return result;
    };

    const url = await server({
      overrideRegistry: {},
      overrideAskRepository: repo,
    });
    const res = await fetch(`${url}/api/asks/${askId}/resolve`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ responder: "operator", payload: { chosen: "yes" } }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/only "suspended" Asks can be responded to/);
    expect(body.error).toMatch(/cancelled/);

    const persisted = await originalGetById(askId);
    expect(persisted?.state).toBe("cancelled");
    expect(persisted?.response).toBeUndefined();
  });

  // 12g. Resolve endpoint — 404 for unknown ask id
  test("POST /api/asks/:id/resolve returns 404 for unknown ask", async () => {
    const repo = makeFakeRepo([]);
    const url = await server({
      overrideRegistry: {},
      overrideAskRepository: repo,
    });
    const res = await fetch(`${url}/api/asks/nonexistent/resolve`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ responder: "operator", payload: {} }),
    });
    expect(res.status).toBe(404);
  });

  // 12h. Degraded state — deps factory throws → degraded with "attention error" reason
  test("attention widget returns degraded when deps factory throws", async () => {
    const widget = createAttentionWidget(async () => {
      throw new Error("DB unavailable");
    });
    const url = await server({
      overrideRegistry: { attention: widget },
    });
    const res = await fetch(`${url}/api/widget/attention/data`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { state: string; reason: string };
    expect(body.state).toBe("degraded");
    expect(body.reason).toMatch(/attention/i);
    expect(body.reason).toMatch(/DB unavailable/i);
  });

  // 12i. Window-cohort mode — asks scheduled for "ask-hours" window appear when activeWindowKey is set
  test("attention widget loads scheduled-window cohort when activeWindowKey provided", async () => {
    const repo = makeFakeRepo([
      {
        id: "ask-windowed",
        kind: KIND_DIRECTION,
        state: "suspended",
        title: "Window ask",
        question: "Decide now",
        requestor: REQ_TASK1,
        routingTarget: "operator",
        serviceStrategy: "scheduled",
        windowKey: "ask-hours",
      },
      {
        id: "ask-other-window",
        kind: "quality.review",
        state: "suspended",
        title: "Other window ask",
        question: "Review this",
        requestor: REQ_TASK2,
        routingTarget: "operator",
        serviceStrategy: "scheduled",
        windowKey: "weekly-review",
      },
    ]);
    const widget = createAttentionWidget(async () => ({ repo, activeWindowKey: "ask-hours" }));
    const url = await server({
      overrideRegistry: { attention: widget },
    });
    const res = await fetch(`${url}/api/widget/attention/data`);
    const body = (await res.json()) as { state: string; payload: AttentionPayload };
    expect(body.state).toBe("ok");

    // Active window info present
    expect(body.payload.activeWindow).not.toBeNull();
    expect(body.payload.activeWindow?.windowKey).toBe("ask-hours");

    // Only the ask-hours window ask appears in cohort
    const ids = body.payload.cohort.map((a) => a.id);
    expect(ids).toContain("ask-windowed");
    expect(ids).not.toContain("ask-other-window");
  });

  // 12j. Resolve endpoint enforces algedonic selection — non-operator-routed
  // asks return 403 and do NOT transition to closed. PR #1125 R1 BLOCKING.
  test("POST /api/asks/:id/resolve returns 403 for non-operator-routed asks", async () => {
    const repo = makeFakeRepo([
      {
        id: "ask-policy-routed",
        kind: KIND_DIRECTION,
        state: "suspended",
        title: "Policy routed",
        question: "Should never reach operator",
        requestor: REQ_TASK1,
        routingTarget: "policy",
      },
      {
        id: "ask-peer-routed",
        kind: KIND_DIRECTION,
        state: "suspended",
        title: "Peer routed",
        question: "Routed to a peer agent",
        requestor: REQ_TASK1,
        routingTarget: "agent:peer-1",
      },
    ]);
    const url = await server({
      overrideRegistry: {},
      overrideAskRepository: repo,
    });

    const policyRes = await fetch(`${url}/api/asks/ask-policy-routed/resolve`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ responder: "operator", payload: {} }),
    });
    expect(policyRes.status).toBe(403);

    const peerRes = await fetch(`${url}/api/asks/ask-peer-routed/resolve`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ responder: "operator", payload: {} }),
    });
    expect(peerRes.status).toBe(403);

    // Neither should have transitioned
    const policyAsk = await repo.getById("ask-policy-routed");
    const peerAsk = await repo.getById("ask-peer-routed");
    expect(policyAsk?.state).toBe("suspended");
    expect(peerAsk?.state).toBe("suspended");
  });

  // ---------------------------------------------------------------------------
  // Credential endpoints (mt#1426)
  // ---------------------------------------------------------------------------

  /**
   * Build a stub CredentialModuleOverride for credential endpoint tests.
   *
   * Provides minimal doubles for getCredentialProvider, addCredential,
   * listCredentials, and removeCredential so tests never touch the real
   * filesystem (config.yaml, credentials-meta.json).
   */
  function makeCredentialModuleStub(
    opts: {
      providerExists?: boolean;
      validateOk?: boolean;
      validateDetail?: string;
      addResult?: import("./server").CredentialModuleOverride["addCredential"] extends (
        ...args: infer _A
      ) => Promise<infer R>
        ? R
        : never;
      listResult?: Array<{
        provider: string;
        displayName: string;
        configPath: string;
        configured: boolean;
        // mt#3569: required on the domain type — a listing entry must always say
        // whether it is manageable. Defaulted in the mapping below so existing
        // fixtures keep their meaning (they were all provider-backed).
        source?: "provider" | "schema";
        lastValidatedAt?: string;
        lastValidationDetail?: string;
      }>;
      removeResult?: { removed: boolean };
    } = {}
  ): CredentialModuleOverride {
    const {
      providerExists = true,
      validateOk = true,
      validateDetail = "ok",
      listResult = [],
      removeResult = { removed: true },
    } = opts;

    return {
      getCredentialProvider: (id: string) => {
        if (!providerExists) return undefined;
        return {
          validate: async (_token: string) => ({
            ok: validateOk,
            detail: validateDetail,
          }),
          id,
          displayName: id,
          configPath: `${id}.token`,
          acquireUrl: `https://example.com/${id}/tokens`,
          scopeGuidance: "test guidance",
          test: async (_token: string) => ({ ok: true, detail: "smoke ok" }),
        };
      },
      addCredential: opts.addResult
        ? async (_provider: string, _token: string) =>
            opts.addResult as Awaited<ReturnType<CredentialModuleOverride["addCredential"]>>
        : async (provider: string, _token: string) => ({
            provider,
            validate: { ok: validateOk, detail: validateDetail },
            stored: validateOk ? { configFilePath: `/mock/config.yaml` } : undefined,
            test: validateOk ? { ok: true, detail: "smoke ok" } : undefined,
          }),
      listCredentials: async () =>
        listResult.map((entry) => ({ source: "provider" as const, ...entry })),
      removeCredential: async (_provider: string) => removeResult,
      listCredentialProviders: () => [
        {
          id: "github",
          displayName: "GitHub",
          acquireUrl: "https://example.com/github/tokens",
          scopeGuidance: "test guidance",
        },
        {
          id: "anthropic",
          displayName: "Anthropic",
          acquireUrl: "https://example.com/anthropic/tokens",
          scopeGuidance: "test guidance",
        },
      ],
    };
  }

  // 13a. GET /api/credentials → 200 + { credentials: [...] }
  test("GET /api/credentials returns credentials list", async () => {
    const credMod = makeCredentialModuleStub({
      listResult: [
        {
          provider: "github",
          displayName: "GitHub",
          configPath: "github.token",
          configured: true,
          lastValidatedAt: new Date().toISOString(),
          lastValidationDetail: "github:octocat",
        },
        {
          provider: "anthropic",
          displayName: "Anthropic",
          configPath: "anthropic.apiKey",
          configured: false,
        },
      ],
    });
    const url = await server({
      overrideCredentialModule: credMod,
    });
    const res = await fetch(`${url}/api/credentials`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { credentials: Array<{ provider: string }> };
    expect(Array.isArray(body.credentials)).toBe(true);
    expect(body.credentials.length).toBe(2);
    const providers = body.credentials.map((c) => c.provider);
    expect(providers).toContain("github");
    expect(providers).toContain("anthropic");
  });

  // 13b. GET /api/credentials — response never includes a token field
  test("GET /api/credentials response never includes token field", async () => {
    const credMod = makeCredentialModuleStub({
      listResult: [
        {
          provider: "github",
          displayName: "GitHub",
          configPath: "github.token",
          configured: true,
        },
      ],
    });
    const url = await server({
      overrideCredentialModule: credMod,
    });
    const res = await fetch(`${url}/api/credentials`);
    const body = (await res.json()) as { credentials: Array<Record<string, unknown>> };
    // Trust-boundary: none of the entries may include a 'token' key
    for (const entry of body.credentials) {
      expect(Object.keys(entry)).not.toContain("token");
    }
  });

  // 13c. POST /api/credentials/validate → 200 + { ok, detail }; never echoes token
  test("POST /api/credentials/validate returns ok result and never echoes token", async () => {
    const credMod = makeCredentialModuleStub({
      validateOk: true,
      validateDetail: "github:octocat",
    });
    const url = await server({
      overrideCredentialModule: credMod,
    });
    const res = await fetch(`${url}/api/credentials/validate`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ provider: "github", token: "secret-token-value" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.detail).toBe("github:octocat");
    // Trust-boundary: response must not echo the token back
    expect(JSON.stringify(body)).not.toContain("secret-token-value");
  });

  // 13d. POST /api/credentials/validate → 200 + { ok: false } on invalid token
  test("POST /api/credentials/validate returns ok:false on validation failure", async () => {
    const credMod = makeCredentialModuleStub({
      validateOk: false,
      validateDetail: "401 Unauthorized",
    });
    const url = await server({
      overrideCredentialModule: credMod,
    });
    const res = await fetch(`${url}/api/credentials/validate`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ provider: "github", token: "bad-token" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(body.detail).toBe("401 Unauthorized");
    expect(JSON.stringify(body)).not.toContain("bad-token");
  });

  // 13e. POST /api/credentials/validate → 400 on unknown provider
  test("POST /api/credentials/validate returns 400 for unknown provider", async () => {
    const credMod = makeCredentialModuleStub({ providerExists: false });
    const url = await server({
      overrideCredentialModule: credMod,
    });
    const res = await fetch(`${url}/api/credentials/validate`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ provider: "nonexistent", token: "tok" }),
    });
    expect(res.status).toBe(400);
    // Normalized error shape per PR #1142 R1: { error: { code, message } }
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe(CRED_ERR_UNKNOWN_PROVIDER);
    expect(body.error.message).toMatch(/unknown credential provider/i);
    expect(JSON.stringify(body)).not.toContain("tok");
  });

  // 13f. POST /api/credentials/validate → 400 when token is missing
  test("POST /api/credentials/validate returns 400 when token is missing", async () => {
    const credMod = makeCredentialModuleStub();
    const url = await server({
      overrideCredentialModule: credMod,
    });
    const res = await fetch(`${url}/api/credentials/validate`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ provider: "github" }), // no token field
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe(CRED_ERR_MISSING_FIELD);
    expect(body.error.message).toMatch(/token/i);
  });

  // 13g. POST /api/credentials/add → 200 + result shape; never echoes token
  test("POST /api/credentials/add returns result and never echoes token", async () => {
    const credMod = makeCredentialModuleStub({
      validateOk: true,
      validateDetail: "github:octocat",
    });
    const url = await server({
      overrideCredentialModule: credMod,
    });
    const res = await fetch(`${url}/api/credentials/add`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ provider: "github", token: "my-secret-token" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.provider).toBe("github");
    // Trust-boundary: response body must not contain the token value at any depth
    expect(JSON.stringify(body)).not.toContain("my-secret-token");
    // Result shape: validate + stored + test present on success
    expect((body.validate as Record<string, unknown>).ok).toBe(true);
    expect(body.stored).toBeDefined();
  });

  // 13h. POST /api/credentials/add → 400 when validation fails (never echoes token)
  test("POST /api/credentials/add returns 400 on validation failure and never echoes token", async () => {
    const credMod = makeCredentialModuleStub({
      validateOk: false,
      validateDetail: "401 bad credentials",
    });
    const url = await server({
      overrideCredentialModule: credMod,
    });
    const res = await fetch(`${url}/api/credentials/add`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ provider: "github", token: "invalid-secret" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    const err = body.error as { code: string; message: string };
    expect(err.code).toBe(CRED_ERR_VALIDATION_FAILED);
    expect(err.message).toMatch(/validation failed/i);
    // Structured validate result rides along per PR #1142 R1
    expect((body.validate as Record<string, unknown>).ok).toBe(false);
    // Trust-boundary: token value must not appear anywhere in the error response
    expect(JSON.stringify(body)).not.toContain("invalid-secret");
  });

  // 13i. POST /api/credentials/add → 400 on unknown provider
  test("POST /api/credentials/add returns 400 for unknown provider", async () => {
    const credMod = makeCredentialModuleStub({ providerExists: false });
    const url = await server({
      overrideCredentialModule: credMod,
    });
    const res = await fetch(`${url}/api/credentials/add`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ provider: "nonexistent", token: "tok" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe(CRED_ERR_UNKNOWN_PROVIDER);
    expect(body.error.message).toMatch(/unknown credential provider/i);
  });

  // 13j. DELETE /api/credentials/:provider → 200 + { removed: true }
  test("DELETE /api/credentials/:provider returns removed:true", async () => {
    const credMod = makeCredentialModuleStub({ removeResult: { removed: true } });
    const url = await server({
      overrideCredentialModule: credMod,
    });
    const res = await fetch(`${url}/api/credentials/github`, {
      method: "DELETE",
      headers: JSON_HEADERS,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { removed: boolean };
    expect(body.removed).toBe(true);
  });

  // 13k. DELETE /api/credentials/:provider → 400 on unknown provider
  test("DELETE /api/credentials/:provider returns 400 for unknown provider", async () => {
    const credMod = makeCredentialModuleStub({ providerExists: false });
    const url = await server({
      overrideCredentialModule: credMod,
    });
    const res = await fetch(`${url}/api/credentials/nonexistent`, {
      method: "DELETE",
      headers: JSON_HEADERS,
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe(CRED_ERR_UNKNOWN_PROVIDER);
    expect(body.error.message).toMatch(/unknown credential provider/i);
  });

  // 13l. credentials widget present in /api/widgets when enabled
  test("credentials widget present in /api/widgets when enabled", async () => {
    const url = await server({});
    const res = await fetch(`${url}/api/widgets`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string }>;
    const ids = body.map((w) => w.id);
    expect(ids).toContain("credentials");
  });

  // 14. Preview-mode guard (mt#2096)
  test("preview mode blocks POST requests with 403", async () => {
    process.env.MINSKY_COCKPIT_PREVIEW = "true";
    try {
      const url = await server();
      const res = await fetch(`${url}/api/asks/fake-id/resolve`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ responder: "operator", payload: {} }),
      });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: string; preview: boolean };
      expect(body.preview).toBe(true);
    } finally {
      delete process.env.MINSKY_COCKPIT_PREVIEW;
    }
  });

  test("preview mode allows GET requests", async () => {
    process.env.MINSKY_COCKPIT_PREVIEW = "true";
    try {
      const url = await server();
      const res = await fetch(`${url}/api/health`);
      expect(res.status).toBe(200);
    } finally {
      delete process.env.MINSKY_COCKPIT_PREVIEW;
    }
  });
});

// describeWidgetDegradedReason (mt#3825) is unit-tested directly in
// db-providers.test.ts alongside its sibling describeFailedPersistenceInit —
// cockpit.test.ts is already at eslint.config.js's max-lines budget, and this
// file's job is exercising widgets through the HTTP surface, not the pure
// classifier function.
