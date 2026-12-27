/**
 * Tests for GET /api/cockpit/session-film/events and
 * GET /api/cockpit/session-film/sessions (mt#3184).
 */
import { describe, test, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/postgres-js";
import { clock, pass } from "@minsky/shared/test-support/fake-clock";
import type { Server } from "http";
import express from "express";
import {
  assembleFilmEvents,
  filmPickerQuery,
  filmSpawnLinkQuery,
  mountSessionFilmRoutes,
  filterAdmissiblePickerRows,
  type SessionFilmRouteOptions,
  type SessionFilmPickerRow,
} from "./session-film";
import type { SemanticEvent } from "@minsky/domain/transcripts/event-schema";
import type { SessionContextSnapshotBlock } from "@minsky/domain/context/types";
import { looksLikeConversationId } from "../conversation-id-space";

const servers: Server[] = [];

async function makeHarness(opts: SessionFilmRouteOptions = {}): Promise<{ url: string }> {
  const app = express();
  mountSessionFilmRoutes(app, opts);
  return listen(app);
}

async function listen(app: express.Express): Promise<{ url: string }> {
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no ephemeral port");
  return { url: `http://127.0.0.1:${address.port}` };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
  );
});

const VALID_ID = "12345678-1234-1234-1234-123456789012";
const AGENT_ID = "agent-a1000000000000001";

describe("film picker query", () => {
  const pageSize = 50;
  const stored = JSON.stringify([{ type: "user" }]);
  const project = "north";
  const earlier = "2026-01-01T00:00:00.000Z";
  const later = "2026-01-02T00:00:00.000Z";

  function pickerFixture() {
    const fixture = new Database(":memory:");
    fixture.exec(`CREATE TABLE agent_transcripts (
      agent_session_id TEXT PRIMARY KEY, project_id TEXT, started_at TEXT,
      cwd TEXT, ingested_at TEXT, last_ingested_jsonl_timestamp TEXT, transcript TEXT
    )`);
    return fixture;
  }

  // SQLite returns SQL NULLs in these raw rows even though values() omits them in its type.
  function pick(fixture: Database, projectId?: string): unknown[][] {
    const { sql, params } = filmPickerQuery(drizzle.mock(), projectId).toSQL();
    if (!params.every((param) => typeof param === "string" || typeof param === "number")) {
      throw new TypeError("Expected only project and limit bindings");
    }
    // Synthetic JSON text and UTC timestamps only. SQLite also accepts non-arrays in
    // json_array_length, so a PostgreSQL run must check the CASE guard and index plan.
    const query = sql
      .replaceAll("jsonb_typeof", "json_type")
      .replaceAll("jsonb_array_length", "json_array_length");
    return fixture.query(query).values(...params);
  }

  const insert = `INSERT INTO agent_transcripts VALUES (?, ?, ?, NULL, ?, ?, ?)`;
  const id = (n: number) => `agent-a${n.toString(16).padStart(16, "0")}`;

  test("looks past a page without turns and returns only picker metadata in scope", () => {
    using fixture = pickerFixture();
    const rows = fixture.query(insert);
    const unavailable = [null, "null", "[]", "{}", '"text"', "7"];
    for (let i = 0; i < pageSize; i++) {
      rows.run(id(i), project, later, later, later, unavailable[i % unavailable.length] ?? null);
    }
    rows.run(VALID_ID, project, earlier, earlier, null, stored);
    rows.run(AGENT_ID, "south", later, later, null, stored);

    expect(pick(fixture, project)).toEqual([[VALID_ID, earlier, null, earlier]]);
    expect(pick(fixture)).toEqual([
      [AGENT_ID, later, null, later],
      [VALID_ID, earlier, null, earlier],
    ]);
  });

  test("only a strictly newer pending batch can admit a row without stored turns", () => {
    using fixture = pickerFixture();
    const rows = fixture.query(insert);
    rows.run(id(1), project, later, earlier, later, null);
    rows.run(id(2), project, earlier, earlier, later, "[]");
    rows.run(id(3), project, later, later, later, null);
    rows.run(id(4), project, later, later, earlier, "[]");
    rows.run(id(5), project, later, null, later, "[]");
    rows.run(id(6), project, later, later, null, null);
    rows.run(id(7), "south", later, earlier, later, null);

    expect(pick(fixture, project).map(([key]) => key)).toEqual([id(1), id(2)]);
  });

  test("keeps undated films last and caps the newest eligible rows", () => {
    using fixture = pickerFixture();
    const rows = fixture.query(insert);
    rows.run(VALID_ID, project, null, later, null, stored);
    rows.run(AGENT_ID, project, earlier, earlier, null, stored);
    expect(pick(fixture).map(([key]) => key)).toEqual([AGENT_ID, VALID_ID]);

    for (let i = 0; i < pageSize; i++) {
      rows.run(id(i), project, later, later, null, stored);
    }

    const page = pick(fixture);
    expect(page).toHaveLength(pageSize);
    expect(page.every(([, startedAt]) => startedAt === later)).toBe(true);
  });

  test("returns an empty list for an empty database", () => {
    using fixture = pickerFixture();
    expect(pick(fixture)).toEqual([]);
  });

  test("reports an unavailable database instead of claiming there are no films", () => {
    expect(() => filmPickerQuery(null)).toThrow("Film picker database unavailable");
  });
});

describe("film spawn projection", () => {
  test("requires a known project shared by the parent and child", () => {
    using fixture = new Database(":memory:");
    fixture.exec(`
      CREATE TABLE agent_transcripts (agent_session_id TEXT PRIMARY KEY, project_id TEXT);
      CREATE TABLE agent_spawns (
        parent_agent_session_id TEXT, parent_tool_use_id TEXT, child_agent_session_id TEXT
      );
    `);
    const unknownParent = "30000000-0000-4000-8000-000000000000";
    const sameProject = "40000000-0000-4000-8000-000000000001";
    const otherProject = "40000000-0000-4000-8000-000000000002";
    const sameChild = "agent-a2000000000000001";
    const otherChild = "agent-a2000000000000002";
    const unknownChild = "agent-a2000000000000003";
    const insertTranscript = fixture.query("INSERT INTO agent_transcripts VALUES (?, ?)");
    insertTranscript.run(VALID_ID, sameProject);
    insertTranscript.run(unknownParent, null);
    insertTranscript.run(sameChild, sameProject);
    insertTranscript.run(otherChild, otherProject);
    insertTranscript.run(unknownChild, null);
    const insertSpawn = fixture.query("INSERT INTO agent_spawns VALUES (?, ?, ?)");
    insertSpawn.run(VALID_ID, "same-project-call", sameChild);
    insertSpawn.run(VALID_ID, "other-project-call", otherChild);
    insertSpawn.run(VALID_ID, "unknown-project-call", unknownChild);
    insertSpawn.run(unknownParent, "unattributed-call", unknownChild);
    const db = drizzle.mock();

    function findChildren(parentId: string) {
      // Equality and NULL use the same comparison semantics in both SQL engines.
      const { sql, params } = filmSpawnLinkQuery(db, parentId).toSQL();
      if (!params.every((param) => typeof param === "string")) {
        throw new TypeError("Expected text bindings for the parent conversation");
      }
      return fixture.query(sql).values(...params);
    }

    expect(findChildren(VALID_ID)).toEqual([["same-project-call", sameChild]]);
    expect(findChildren(unknownParent)).toEqual([]);
  });
});

describe("film event assembly", () => {
  afterEach(() => clock.useRealTimers());

  test("a stalled spawn projection still emits a kind target at the enrichment deadline", async () => {
    clock.useFakeTimers();
    const lookupBudgetMs = 5;
    const inputs = Promise.resolve({
      transcript: [
        {
          type: "assistant" as const,
          role: "assistant" as const,
          timestamp: "2026-12-25T10:00:00.000Z",
          content: [
            {
              type: "tool_use",
              id: "synthetic-spawn",
              name: "Agent",
              input: { subagent_type: "Explore" },
            },
          ],
        },
      ],
      context: { agentSessionId: VALID_ID, userTurnActor: { kind: "principal" as const } },
      ingestedAt: null,
    });

    const film = assembleFilmEvents(
      inputs,
      () => new Promise<ReadonlyMap<string, string>>(() => {}),
      lookupBudgetMs
    );
    await pass(lookupBudgetMs);

    expect((await film)?.events.map((event) => event.target.id)).toEqual(["agents:Explore"]);
  });
});

function fakeEvent(overrides: Partial<SemanticEvent> = {}): SemanticEvent {
  return {
    schemaVersion: "v0",
    tStart: "2026-07-24T00:00:00.000Z",
    actor: { kind: "agent", agentSessionId: VALID_ID },
    verb: "read",
    target: { realm: "repo", id: "file:workspace:foo.ts" },
    outcome: "ok",
    weight: 1,
    adapterVersion: "test",
    ...overrides,
  };
}

describe("GET /api/cockpit/session-film/events", () => {
  test("400s when conversationId is missing", async () => {
    const { url } = await makeHarness();
    const res = await fetch(`${url}/api/cockpit/session-film/events`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("missing_field");
  });

  test("404s (invalid_id) when conversationId isn't UUID-shaped", async () => {
    const { url } = await makeHarness();
    const res = await fetch(`${url}/api/cockpit/session-film/events?conversationId=not-a-uuid`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("invalid_id");
  });

  test("404s (session_not_found) when the adapter has no transcript", async () => {
    const { url } = await makeHarness({
      overrideFetchEvents: async () => null,
    });
    const res = await fetch(`${url}/api/cockpit/session-film/events?conversationId=${VALID_ID}`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("session_not_found");
  });

  test("returns the ordered event array + ingestedAt for a scrubbed (post-cutoff) session", async () => {
    const events = [fakeEvent()];
    const { url } = await makeHarness({
      overrideFetchEvents: async () => ({
        events,
        ingestedAt: "2026-07-20T00:00:00.000Z", // after the 2026-07-18 cutoff
      }),
    });
    const res = await fetch(`${url}/api/cockpit/session-film/events?conversationId=${VALID_ID}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events: SemanticEvent[]; ingestedAt: string | null };
    expect(body.events).toEqual(events);
    expect(body.ingestedAt).toBe("2026-07-20T00:00:00.000Z");
  });

  // mt#3225 AT2: the operator-reported failure — an ingested agent-*
  // subagent transcript must return its ordered events, not `invalid_id`.
  test("returns ordered events for an agent-prefixed subagent-transcript id (mt#3225 AT2)", async () => {
    const events = [
      fakeEvent({ actor: { kind: "agent", agentSessionId: AGENT_ID } }),
      fakeEvent({
        tStart: "2026-07-24T00:00:01.000Z",
        actor: { kind: "agent", agentSessionId: AGENT_ID },
        target: { realm: "repo", id: "second" },
      }),
    ];
    let seenConversationId: string | undefined;
    const { url } = await makeHarness({
      overrideFetchEvents: async (conversationId) => {
        seenConversationId = conversationId;
        return { events, ingestedAt: "2026-07-20T00:00:00.000Z" };
      },
    });
    const res = await fetch(`${url}/api/cockpit/session-film/events?conversationId=${AGENT_ID}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events: SemanticEvent[]; ingestedAt: string | null };
    expect(body.events).toEqual(events);
    expect(seenConversationId).toBe(AGENT_ID);
  });

  test("stable-sorts a transposed adjacent pair by tStart (mt#3188 AT1)", async () => {
    const early = fakeEvent({
      tStart: "2026-07-24T00:00:00.010Z",
      target: { realm: "repo", id: "early" },
    });
    const late = fakeEvent({
      tStart: "2026-07-24T00:00:00.020Z",
      target: { realm: "repo", id: "late" },
    });
    // Adapter emits them transposed (late before early), mirroring the
    // mt#3184 outcome's exact 14ms adjacent-`ask`-event inversion.
    const events = [late, early];
    const { url } = await makeHarness({
      overrideFetchEvents: async () => ({
        events,
        ingestedAt: "2026-07-20T00:00:00.000Z",
      }),
    });
    const res = await fetch(`${url}/api/cockpit/session-film/events?conversationId=${VALID_ID}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events: SemanticEvent[] };
    expect(body.events.map((e) => e.target.id)).toEqual(["early", "late"]);
  });

  test("preserves relative emission order within a shared-tStart batch (mt#3188 AT1)", async () => {
    const before = fakeEvent({
      tStart: "2026-07-24T00:00:00.000Z",
      target: { realm: "repo", id: "before" },
    });
    const batchA = fakeEvent({
      tStart: "2026-07-24T00:00:01.000Z",
      batchId: "b1",
      target: { realm: "repo", id: "batch-a" },
    });
    const batchB = fakeEvent({
      tStart: "2026-07-24T00:00:01.000Z",
      batchId: "b1",
      target: { realm: "repo", id: "batch-b" },
    });
    const batchC = fakeEvent({
      tStart: "2026-07-24T00:00:01.000Z",
      batchId: "b1",
      target: { realm: "repo", id: "batch-c" },
    });
    const after = fakeEvent({
      tStart: "2026-07-24T00:00:02.000Z",
      target: { realm: "repo", id: "after" },
    });
    // All three batch members share an exact tStart — the sort must be
    // stable so their relative (emission) order is preserved, never
    // inventing an intra-batch order, while still ordering around them.
    const events = [before, batchA, batchB, batchC, after];
    const { url } = await makeHarness({
      overrideFetchEvents: async () => ({
        events,
        ingestedAt: "2026-07-20T00:00:00.000Z",
      }),
    });
    const res = await fetch(`${url}/api/cockpit/session-film/events?conversationId=${VALID_ID}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events: SemanticEvent[] };
    expect(body.events.map((e) => e.target.id)).toEqual([
      "before",
      "batch-a",
      "batch-b",
      "batch-c",
      "after",
    ]);
  });

  // ADR-040 / mt#3268: this endpoint is UNGATED, by decision. It used to 422
  // a pre-cutoff conversation while `routes/context-inspector.ts` rendered
  // that same transcript in full one route over. The gate now binds only
  // where transcript bytes CROSS the operator's trust boundary — a file
  // export, an anonymous share link — not on the operator's own
  // authenticated read. If this test starts failing with a 422, someone
  // re-added the gate here without revisiting the ADR.
  test("200s for a pre-cutoff session — the scrub gate does not bind here (ADR-040)", async () => {
    const { url } = await makeHarness({
      overrideFetchEvents: async () => ({
        events: [fakeEvent()],
        ingestedAt: "2026-01-01T00:00:00.000Z", // before the 2026-07-18 cutoff
      }),
    });
    const res = await fetch(`${url}/api/cockpit/session-film/events?conversationId=${VALID_ID}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events: SemanticEvent[]; ingestedAt: string | null };
    expect(body.events).toHaveLength(1);
    expect(body.ingestedAt).toBe("2026-01-01T00:00:00.000Z");
  });
});

describe("GET /api/cockpit/session-film/content (mt#3262 SC 5 / AT 5)", () => {
  function fakeBlock(turnIndex: number): SessionContextSnapshotBlock {
    return {
      id: `${VALID_ID}:turn:${turnIndex}`,
      type: "assistant-text",
      source: "observed",
      content: { role: "assistant", content: "hi" },
      timestamp: "2026-07-24T00:00:00.000Z",
      turnIndex,
      rawJsonlType: "assistant",
    };
  }

  test("400s when conversationId is missing", async () => {
    const { url } = await makeHarness();
    const res = await fetch(`${url}/api/cockpit/session-film/content`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("missing_field");
  });

  test("404s (invalid_id) when conversationId isn't UUID-shaped", async () => {
    const { url } = await makeHarness();
    const res = await fetch(`${url}/api/cockpit/session-film/content?conversationId=not-a-uuid`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("invalid_id");
  });

  test("404s (session_not_found) when the fetcher has no transcript", async () => {
    const { url } = await makeHarness({
      overrideFetchContent: async () => null,
    });
    const res = await fetch(`${url}/api/cockpit/session-film/content?conversationId=${VALID_ID}`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("session_not_found");
  });

  test("returns the blocks + ingestedAt for a scrubbed (post-cutoff) session", async () => {
    const blocks = [fakeBlock(0), fakeBlock(1)];
    const { url } = await makeHarness({
      overrideFetchContent: async () => ({
        blocks,
        ingestedAt: "2026-07-20T00:00:00.000Z", // after the 2026-07-18 cutoff
      }),
    });
    const res = await fetch(`${url}/api/cockpit/session-film/content?conversationId=${VALID_ID}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { blocks: unknown[]; ingestedAt: string | null };
    expect(body.blocks).toEqual(blocks);
    expect(body.ingestedAt).toBe("2026-07-20T00:00:00.000Z");
  });

  // mt#3262 AT5 originally required this endpoint to MIRROR the /events
  // scrub-gate refusal. ADR-040 / mt#3268 removed the gate from both, so the
  // mirroring requirement is preserved with its verdict inverted: same
  // decision, same code path, both ungated. See the /events counterpart above.
  test("200s for a pre-cutoff session — the scrub gate does not bind here (ADR-040)", async () => {
    const { url } = await makeHarness({
      overrideFetchContent: async () => ({
        blocks: [fakeBlock(0)],
        ingestedAt: "2026-01-01T00:00:00.000Z", // before the 2026-07-18 cutoff
      }),
    });
    const res = await fetch(`${url}/api/cockpit/session-film/content?conversationId=${VALID_ID}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { blocks: unknown[]; ingestedAt: string | null };
    expect(body.blocks).toHaveLength(1);
    expect(body.ingestedAt).toBe("2026-01-01T00:00:00.000Z");
  });
});

describe("Film verifier selection", () => {
  const requested = "agent-a1111111111111111";
  const other = "agent-a2222222222222222";

  const marker = "invented-private-value";
  const timestamp = "2026-07-25T12:34:56Z";
  const earlier = "2026-07-23T00:00:00Z";
  const first = { agentSessionId: requested, label: marker, ingestedAt: timestamp };
  const second = { agentSessionId: other, label: marker, ingestedAt: null };
  const event = { ...fakeEvent(), tStart: timestamp, payload: marker };
  const validList = { sessions: [first] };
  const validEvents = { events: [event], ingestedAt: marker };
  const empty = { events: [] };

  // Both streams are captured independently. Never put a raw stream into an assertion:
  // even a failing disclosure check should report only which contract failed.
  async function runVerifier(url: string, extra: string[] = []) {
    const script = `${import.meta.dir}/../../../scripts/verify-session-film-endpoint.ts`;
    const args = [process.execPath, script, "--base-url", url, ...extra];
    const child = Bun.spawn(args, {
      env: { NODE_ENV: "test" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const privateValues = [requested, other, marker, timestamp, earlier, VALID_ID, event.target.id];
    const disclosed = privateValues.some(
      (value) => stdout.includes(value) || stderr.includes(value)
    );
    const reports = (...facts: string[]) => facts.every((fact) => stderr.includes(fact));
    return { exitCode, disclosed, reports };
  }

  // The command owns the exit status. Run it against only the in-process fixture
  // so an empty-list skip cannot be mistaken for successful explicit verification.
  async function verify(listed: string[], target?: string) {
    let lists = 0;
    const events: string[] = [];
    const { url } = await makeHarness({
      overrideListSessions: async () => {
        lists++;
        return listed.map((agentSessionId) => ({
          agentSessionId,
          label: marker,
          startedAt: null,
          cwd: null,
          ingestedAt: null,
        }));
      },
      overrideFetchEvents: async (key) => {
        events.push(key);
        return { events: [fakeEvent()], ingestedAt: null };
      },
    });
    const result = await runVerifier(url, target ? [target] : []);
    if (listed.length === 0 && !target) {
      expect(result.reports("SKIP:", "picker is empty")).toBe(true);
    } else if (target && !listed.includes(target)) {
      expect(
        result.reports("FAIL: Requested recording unavailable", `${listed.length} listed`)
      ).toBe(true);
    }
    return { exitCode: result.exitCode, lists, events, disclosedId: result.disclosed };
  }

  test("fails an explicit request when the filtered picker is empty", async () => {
    const result = await verify([], requested);
    expect(result).toEqual({ exitCode: 1, lists: 1, events: [], disclosedId: false });
  });

  test("skips an empty automatic selection without fetching events", async () => {
    const result = await verify([]);
    expect(result).toEqual({ exitCode: 0, lists: 1, events: [], disclosedId: false });
  });

  test("never substitutes an unrelated recording for a missing target", async () => {
    const result = await verify([other], requested);
    expect(result).toEqual({ exitCode: 1, lists: 1, events: [], disclosedId: false });
  });

  test("checks exactly the requested recording when it is listed", async () => {
    const result = await verify([other, requested], requested);
    expect(result.exitCode).toBe(0);
    expect(result.events).toEqual([requested]);
    expect(result.disclosedId).toBe(false);
  });

  // Exercise malformed wire responses the typed route fakes cannot produce.
  async function probe({
    list = validList,
    responses = [validEvents],
    listStatus = 200,
    eventsStatus = 200,
    args = [],
  }: {
    list?: unknown;
    responses?: readonly unknown[];
    listStatus?: number;
    eventsStatus?: number;
    args?: string[];
  } = {}) {
    const app = express();
    const keys: string[] = [];
    app.get("/api/cockpit/session-film/sessions", (_req, res) => {
      res.statusMessage = marker;
      res.status(listStatus).send(list);
    });
    app.get("/api/cockpit/session-film/events", (req, res) => {
      keys.push(String(req.query.conversationId));
      res.statusMessage = marker;
      res.status(eventsStatus).send(responses[keys.length - 1] ?? validEvents);
    });
    const { url } = await listen(app);
    const result = await runVerifier(url, args);
    expect(result.disclosed).toBe(false);
    return { ...result, keys };
  }

  test("reports the event count without exposing the recording or ingestion time", async () => {
    const result = await probe();
    expect(result.exitCode).toBe(0);
    expect(result.keys).toEqual([requested]);
    expect(result.reports("PASS: 1 ordered SemanticEvent", "candidate 1/1")).toBe(true);
  });

  test("advances in ingest order only after an empty response", async () => {
    const result = await probe({
      list: { sessions: [second, first] },
      responses: [empty, { events: [event, event] }],
    });
    expect(result.exitCode).toBe(0);
    expect(result.keys).toEqual([requested, other]);
    expect(result.reports("candidate 1/2", "candidate 2/2", "PASS: 2 ordered SemanticEvent")).toBe(
      true
    );
  });

  test("fails an all-empty selection with counts and no list of identifiers", async () => {
    const result = await probe({ list: { sessions: [first, second] }, responses: [empty, empty] });
    expect(result.exitCode).toBe(1);
    expect(result.keys).toEqual([requested, other]);
    expect(result.reports("FAIL: none of the 2", "listed 2")).toBe(true);
  });

  test.each(["unrelated", "requested"])(
    "ignores the %s recording's sort key when checking an explicit ID",
    async (invalid) => {
      const sessions = [
        invalid === "requested" ? { ...first, ingestedAt: 1 } : first,
        invalid === "unrelated" ? { ...second, ingestedAt: 1 } : second,
      ];

      const result = await probe({ list: { sessions }, args: [requested] });

      expect(result.exitCode).toBe(0);
      expect(result.keys).toEqual([requested]);
      expect(result.reports("PASS: 1 ordered SemanticEvent")).toBe(true);
    }
  );

  test("does not advance past an explicitly requested empty recording", async () => {
    const result = await probe({
      list: { sessions: [first, second] },
      args: [other],
      responses: [empty],
    });
    expect(result.exitCode).toBe(1);
    expect(result.keys).toEqual([other]);
    expect(result.reports("FAIL: none of the 1", "listed 2")).toBe(true);
  });

  const invalidKeyField = "sessions[0].agentSessionId";
  test.each([
    ["missing", {}, "sessions array"],
    ["non-array", { sessions: marker }, "sessions array"],
    ["null row", { sessions: [null] }, "sessions[0]"],
    ["missing key", { sessions: [{ label: marker }] }, invalidKeyField],
    ["blank key", { sessions: [{ agentSessionId: " " }] }, invalidKeyField],
    ["numeric key", { sessions: [{ agentSessionId: 1 }] }, invalidKeyField],
    ["bad sort key", { sessions: [{ ...first, ingestedAt: {} }] }, "sessions[0].ingestedAt"],
    ["invalid JSON", marker, "invalid JSON"],
  ] as const)(
    "rejects a malformed picker (%s) before requesting events",
    async (_, list, field) => {
      const result = await probe({ list });
      expect(result.exitCode).toBe(1);
      expect(result.keys).toEqual([]);
      expect(result.reports("FAIL:", "/sessions", field)).toBe(true);
    }
  );

  test.each([
    ["picker", { listStatus: 503, list: marker }, "/sessions returned HTTP 503"],
    ["events", { eventsStatus: 502, responses: [marker] }, "/events returned HTTP 502"],
    ["bad JSON", { responses: [marker] }, "/events returned invalid JSON"],
    ["missing events", { responses: [{}] }, "events array"],
    ["non-array events", { responses: [{ events: marker }] }, "events array"],
  ] as const)("reports the failure category without the %s response", async (_, options, fact) => {
    const result = await probe(options);
    expect(result.exitCode).toBe(1);
    expect(result.reports("FAIL:", fact)).toBe(true);
  });

  test.each([
    [null, "event[1]"],
    [{ ...event, schemaVersion: null }, "event[1].schemaVersion"],
    [{ ...event, verb: 1 }, "event[1].verb"],
    [{ ...event, actor: null }, "event[1].actor.kind"],
    [{ ...event, adapterVersion: null }, "event[1].adapterVersion"],
    [{ ...event, target: null }, "event[1].target.realm"],
    [{ ...event, target: { realm: marker } }, "event[1].target.id"],
    [{ ...event, tStart: marker }, "event[1].tStart"],
    [{ ...event, tStart: [timestamp] }, "event[1].tStart"],
    [{ ...event, tStart: earlier }, "not ordered"],
  ] as const)("identifies the bad event without echoing its value (%#)", async (bad, field) => {
    const result = await probe({
      list: { sessions: [first, second] },
      responses: [{ events: [event, bad] }],
    });
    expect(result.exitCode).toBe(1);
    expect(result.keys).toEqual([requested]);
    expect(result.reports("FAIL:", "event[1]", field)).toBe(true);
  });

  test.each([
    ["--port", marker],
    ["--base-url", marker],
    ["--base-url", `file:///${marker}`],
  ])("reports the malformed option without repeating its value (%s)", async (flag, value) => {
    const result = await probe({ args: [flag, value] });
    expect(result.exitCode).toBe(2);
    expect(result.reports("USAGE ERROR:", flag)).toBe(true);
  });

  test("fails when the event request disconnects without echoing the request or exception", async () => {
    const app = express();
    app.get("/api/cockpit/session-film/sessions", (_req, res) => res.json(validList));
    app.use((req) => req.socket.destroy());
    const { url } = await listen(app);
    const result = await runVerifier(url);
    expect(result.exitCode).toBe(1);
    expect(result.disclosed).toBe(false);
    expect(result.reports("FAIL:", "/events request failed")).toBe(true);
  });

  test("distinguishes an unreachable picker from a failed assertion", async () => {
    const app = express();
    app.use((req) => req.socket.destroy());
    const { url } = await listen(app);
    const base = new URL(url);
    base.username = marker;
    base.password = marker;
    const result = await runVerifier(base.href);
    expect(result.exitCode).toBe(0);
    expect(result.disclosed).toBe(false);
    expect(result.reports("SKIP:", "could not reach")).toBe(true);
  });
});

describe("GET /api/cockpit/session-film/sessions", () => {
  test("returns the picker rows verbatim from the injected lister", async () => {
    const { url } = await makeHarness({
      overrideListSessions: async () => [
        {
          agentSessionId: VALID_ID,
          label: "test session",
          startedAt: "2026-07-20T00:00:00.000Z",
          cwd: "/repo",
          ingestedAt: "2026-07-20T00:00:00.000Z",
        },
      ],
    });
    const res = await fetch(`${url}/api/cockpit/session-film/sessions`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sessions: Array<{ agentSessionId: string }> };
    expect(body.sessions).toHaveLength(1);
    expect(body.sessions[0]?.agentSessionId).toBe(VALID_ID);
  });

  test("500s cleanly when the lister throws", async () => {
    const { url } = await makeHarness({
      overrideListSessions: async () => {
        throw new Error("boom");
      },
    });
    const res = await fetch(`${url}/api/cockpit/session-film/sessions`);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("internal");
  });

  // mt#4727: two-project-fixture wiring test. `overrideListSessions` receives
  // whatever `projectId` the route resolved from `?project=` — an unresolvable
  // slug (no live DB in this test process) fails open to ALL_PROJECTS
  // (`undefined`), proving the route's own resolution + passthrough without
  // needing a real Postgres connection. The underlying
  // `eq(agentTranscriptsTable.projectId, ...)` filter this `projectId` drives
  // in `defaultListSessions` is the identical, already project-scope-tested
  // pattern used throughout this codebase (e.g. `asks.ts`).
  test("?project=<unresolvable slug> fails open to ALL_PROJECTS (projectId: undefined) reaching the lister", async () => {
    let capturedProjectId: string | undefined;
    const { url } = await makeHarness({
      overrideListSessions: async (projectId) => {
        capturedProjectId = projectId;
        return [];
      },
    });
    const res = await fetch(
      `${url}/api/cockpit/session-film/sessions?project=${encodeURIComponent("unknown/repo")}`
    );
    expect(res.status).toBe(200);
    expect(capturedProjectId).toBeUndefined();
  });

  test("no ?project= resolves to ALL_PROJECTS (projectId: undefined) reaching the lister", async () => {
    let capturedProjectId: string | undefined;
    const { url } = await makeHarness({
      overrideListSessions: async (projectId) => {
        capturedProjectId = projectId;
        return [];
      },
    });
    const res = await fetch(`${url}/api/cockpit/session-film/sessions`);
    expect(res.status).toBe(200);
    expect(capturedProjectId).toBeUndefined();
  });

  // Two-project fixture (mt#4727): a `getProjectScopeDb` fake resolving the
  // requested slug to a real project uuid, proving the route's ?project=
  // resolution reaches the lister as the CORRECT uuid — not just "some
  // truthy value" or the fail-open default.
  test("?project=<project A slug> resolves to project A's uuid, reaching the lister verbatim", async () => {
    const PROJECT_A_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const PROJECT_A_SLUG = "edobry/minsky";
    let capturedProjectId: string | undefined;
    const { url } = await makeHarness({
      overrideListSessions: async (projectId) => {
        capturedProjectId = projectId;
        return [];
      },
      getProjectScopeDb: async () => ({
        select() {
          return {
            from() {
              return {
                where() {
                  return {
                    limit() {
                      return Promise.resolve([{ id: PROJECT_A_ID, slug: PROJECT_A_SLUG }]);
                    },
                  };
                },
              };
            },
          };
        },
      }),
    });
    const res = await fetch(
      `${url}/api/cockpit/session-film/sessions?project=${encodeURIComponent(PROJECT_A_SLUG)}`
    );
    expect(res.status).toBe(200);
    expect(capturedProjectId).toBe(PROJECT_A_ID);
  });
});

// mt#3225 SC3/SC4/AT3: the picker and the events endpoint must share one
// admissibility predicate — `defaultListSessions` filters its DB rows
// through `filterAdmissiblePickerRows`, which is exported specifically so
// this structural anti-drift check doesn't need a live DB.
describe("filterAdmissiblePickerRows (mt#3225 SC3/SC4/AT3)", () => {
  function pickerRow(agentSessionId: string): SessionFilmPickerRow {
    return {
      agentSessionId,
      label: agentSessionId,
      startedAt: "2026-07-20T00:00:00.000Z",
      cwd: "/repo",
      ingestedAt: "2026-07-20T00:00:00.000Z",
    };
  }

  test("keeps only validator-admissible rows given all three observed id classes", () => {
    // The live mt#3225 breakdown: UUID rows, agent-* subagent-transcript
    // rows, and a diagnostic row that was never a real conversation.
    const rows = [pickerRow(VALID_ID), pickerRow(AGENT_ID), pickerRow("probe-mt3120-diagnostic")];

    const filtered = filterAdmissiblePickerRows(rows);

    expect(filtered.map((r) => r.agentSessionId)).toEqual([VALID_ID, AGENT_ID]);
    // Anti-drift assertion: every row this function returns is, by
    // construction, a subset of what looksLikeConversationId admits — this
    // is the structural guarantee SC4 asks for (picker output ⊆ validator-
    // admissible ids), not just a fixed-example check.
    for (const row of filtered) {
      expect(looksLikeConversationId(row.agentSessionId)).toBe(true);
    }
  });

  test("returns an empty array when no row is admissible", () => {
    const rows = [pickerRow("probe-mt3120-diagnostic"), pickerRow("not-a-real-id")];
    expect(filterAdmissiblePickerRows(rows)).toEqual([]);
  });
});
