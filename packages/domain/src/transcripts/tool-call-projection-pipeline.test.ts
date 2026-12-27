/**
 * Tests for ToolCallProjectionPipeline + projectToolCallsForAllTranscripts.
 *
 * Uses in-memory fakes for the DB — no real Postgres (mirrors
 * agent-spawns-pipeline.test.ts's precedent). Tests cover:
 *  - AT1: ingesting a conversation's turns (driven through the REAL
 *    `extractTurns` extractor, not a hand-rolled shape) produces projection
 *    rows matching its tool_use blocks, in order.
 *  - tool_name/server splitting for MCP vs. built-in tools.
 *  - ordinal restarts per turn; multiple turns compose without collision.
 *  - idempotent upsert (re-running does not duplicate rows).
 *  - graceful handling of turns with no tool calls / malformed blocks.
 *  - projectToolCallsForAllTranscripts: batched, resumable session-id
 *    pagination via the injectable `fetchPage` seam.
 *
 * @see mt#3329 — tool-call-projection-pipeline.ts
 */

import { describe, test, expect } from "bun:test";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import { extractTurns } from "./turn-extractor";
import type { RawTurnLine } from "./transcript-source";
import { computeArgFingerprint } from "./tool-call-projection-fields";
import {
  ToolCallProjectionPipeline,
  projectToolCallsForAllTranscripts,
  fetchPendingSessionIdPage,
} from "./tool-call-projection-pipeline";

// ── Fixture: a realistic transcript with tool_use blocks ─────────────────────

const STORED_READ_FAILURE = "simulated stored-rows read failure";
const SESSION_A = "aaaaaaaa-0000-0000-0000-000000000001";
const TS1 = "2026-01-01T10:00:00.000Z";
const TS2 = "2026-01-01T10:01:00.000Z";

function userLine(ts: string, text: string): RawTurnLine {
  return {
    type: "user",
    timestamp: ts,
    message: { role: "user", content: text },
  } as unknown as RawTurnLine;
}

function assistantLineWithTools(
  ts: string,
  blocks: Array<{ type: string; name?: string; input?: unknown; text?: string }>
): RawTurnLine {
  return {
    type: "assistant",
    timestamp: ts,
    message: { role: "assistant", content: blocks },
  } as unknown as RawTurnLine;
}

/**
 * A realistic two-turn fixture transcript: turn 0 has a single tool call,
 * turn 1 has two parallel tool calls (a batch) — proving ordinal ordering
 * within a turn and turn_index separation across turns.
 */
function buildFixtureTranscript(): RawTurnLine[] {
  return [
    userLine(TS1, "read the file"),
    assistantLineWithTools(TS1, [
      { type: "text", text: "Reading now." },
      {
        type: "tool_use",
        name: "mcp__minsky__session_read_file",
        input: { path: "/Users/x/.local/state/minsky/sessions/abc/src/foo.ts" },
      },
    ]),
    userLine(TS2, "now run the tests"),
    assistantLineWithTools(TS2, [
      { type: "tool_use", name: "Bash", input: { command: "bun test" } },
      {
        type: "tool_use",
        name: "mcp__minsky__validate_typecheck",
        input: { task: "mt#3329" },
      },
    ]),
  ];
}

// ── Fake DB ───────────────────────────────────────────────────────────────────

interface FakeProjectionRow {
  agentSessionId: string;
  turnIndex: number;
  ordinal: number;
  toolName: string;
  server: string | null;
  argFingerprint: string;
  timestamp: Date | null;
}

interface FakeTurnRow {
  turnIndex: number;
  toolCalls: unknown;
  startedAt: Date | null;
  endedAt: Date | null;
}

function projectionKey(row: {
  agentSessionId: string;
  turnIndex: number;
  ordinal: number;
}): string {
  return `${row.agentSessionId}:${row.turnIndex}:${row.ordinal}`;
}

function asDb(db: unknown): PostgresJsDatabase {
  return db as unknown as PostgresJsDatabase;
}

/**
 * Which `(turn_index, ordinal)` keys the CURRENT derivation still emits, for
 * one session's turn fixture — the fake's stand-in for the orphan DELETE's
 * `NOT EXISTS (... AND ordinal < jsonb_array_length(t.tool_calls))` predicate
 * (mt#3978).
 *
 * This simulates the predicate's INTENT, and is deliberately NOT evidence
 * that the SQL is right: a fake evaluating drizzle's `sql` chunks would be
 * pretending to implement Postgres, and a test passing against that pretence
 * is evidence about the fake (the same reasoning `verify-turn-orphan-removal.ts`
 * records for mt#3514). What the tests below DO establish is the surrounding
 * behavior no live check covers cheaply: whether the delete is issued at all,
 * under which conditions it is skipped, and whether its outcome reaches the
 * result counters. The predicate itself is verified against real Postgres by
 * `scripts/verify-projection-orphan-removal.ts`.
 *
 * Note it keys on the tool_calls array LENGTH, matching
 * `jsonb_array_length`, not on how many blocks the upsert found writable — a
 * malformed block still occupies its ordinal, so a row there is not an orphan.
 */
function liveProjectionKeys(sessionId: string, turnRows: FakeTurnRow[]): Set<string> {
  const keys = new Set<string>();
  for (const turn of turnRows) {
    if (!Array.isArray(turn.toolCalls)) continue;
    for (let ordinal = 0; ordinal < turn.toolCalls.length; ordinal++) {
      keys.add(projectionKey({ agentSessionId: sessionId, turnIndex: turn.turnIndex, ordinal }));
    }
  }
  return keys;
}

/**
 * Apply the simulated orphan delete to the fake store; returns the removed rows.
 *
 * `unreadableTurnIndexes` models the second NOT EXISTS (PR #2887 R1): turns
 * whose `tool_calls` is the double-encoded jsonb STRING shape. They cannot
 * appear in `turnRows` — production's main SELECT filters
 * `jsonb_typeof = 'array'`, so the pipeline never fetches them — which is
 * exactly why they need to be modelled separately here, and exactly how the
 * defect hid: invisible to the derivation, visible to the DELETE.
 */
function deleteOrphansFromStore(
  projectionStore: Map<string, FakeProjectionRow>,
  sessionId: string,
  turnRows: FakeTurnRow[],
  unreadableTurnIndexes: readonly number[] = []
): FakeProjectionRow[] {
  const live = liveProjectionKeys(sessionId, turnRows);
  const protectedTurns = new Set(unreadableTurnIndexes);
  const removed: FakeProjectionRow[] = [];
  for (const [key, row] of [...projectionStore.entries()]) {
    if (row.agentSessionId !== sessionId) continue;
    if (live.has(key)) continue;
    if (protectedTurns.has(row.turnIndex)) continue;
    projectionStore.delete(key);
    removed.push(row);
  }
  return removed;
}

interface FakeDbOptions {
  /** Session this fake's turn fixture belongs to. Defaults to SESSION_A. */
  sessionId?: string;
  /** Appends the session id of every orphan DELETE the pipeline issues. */
  deleteLog?: string[];
  /** Make the orphan DELETE reject (drives orphanDeleteFailed). */
  failDelete?: boolean;
  /** Make the turn-row presence probe reject (must fail CLOSED — no delete). */
  failTurnRowCountQuery?: boolean;
  /** Turn index whose upsert rejects (drives turnsErrored > 0). */
  failInsertForTurnIndex?: number;
  /**
   * Turn indexes whose `tool_calls` is the double-encoded jsonb STRING shape —
   * present in the table, absent from the pipeline's filtered SELECT, and
   * protected from the DELETE (PR #2887 R1).
   */
  unreadableTurnIndexes?: readonly number[];
  /** Make the read of the stored rows reject. */
  failStoredRowsQuery?: boolean;
  /** Appends one entry per statement; an insert's entry is its number of rows. */
  statementLog?: Array<number | "select" | "delete">;
}

/**
 * Minimal fake mimicking drizzle's fluent surface for
 * ToolCallProjectionPipeline.runForSession's queries:
 *   (1) select({turnIndex, toolCalls, startedAt, endedAt}).from(turns).where(...)
 *       — production filters `jsonb_typeof(tool_calls) = 'array'` (mt#3360),
 *       so `turnRows` here should already be shaped as what THAT filter would
 *       let through (i.e. tests feed only array/null tool_calls, not string).
 *   (2) select({n: count(*)}).from(turns).where(...) — countSkippedNonArray
 *       (mt#3360) — `skippedNonArrayCount` is the canned answer.
 *   (3) select({turnRowCount: count(*)}).from(turns).where(...) — the
 *       zero-yield safety probe (mt#3978), answered from `turnRows` itself.
 *       It is distinguishable from (2) only by its projection alias, which is
 *       why production names that field for what it counts.
 *   (4) select({..., argFingerprint}).from(projection).where(...) — the stored
 *       rows the derivation is compared with, answered from the store.
 *   (4b) insert(projection).values(...).onConflictDoUpdate(...)
 *   (5) delete(projection).where(...).returning(...) — orphan removal (mt#3978),
 *       simulated per `deleteOrphansFromStore` above.
 *
 * The where-clause condition is intentionally NOT introspected (matching
 * agent-spawns-pipeline.test.ts's precedent) — each test scopes turnRows to
 * exactly one session, so the fake can return them unconditionally.
 */
function makeDb(
  turnRows: FakeTurnRow[],
  projectionStore: Map<string, FakeProjectionRow>,
  skippedNonArrayCount = 0,
  options: FakeDbOptions = {}
) {
  const sessionId = options.sessionId ?? SESSION_A;
  return {
    select(fields?: Record<string, unknown>) {
      const isTurnsQuery = !!fields && "toolCalls" in fields;
      const isSkippedCountQuery = !!fields && "n" in fields;
      const isTurnRowCountQuery = !!fields && "turnRowCount" in fields;
      const isStoredRowsQuery = !!fields && "argFingerprint" in fields;
      options.statementLog?.push("select");
      return {
        from: (_table: unknown) => ({
          where: (_cond: unknown): Promise<unknown[]> => {
            if (isTurnsQuery) return Promise.resolve(turnRows);
            if (isStoredRowsQuery) {
              return options.failStoredRowsQuery
                ? Promise.reject(new Error(STORED_READ_FAILURE))
                : Promise.resolve([...projectionStore.values()].map((row) => ({ ...row })));
            }
            if (isSkippedCountQuery) return Promise.resolve([{ n: skippedNonArrayCount }]);
            if (isTurnRowCountQuery) {
              return options.failTurnRowCountQuery
                ? Promise.reject(new Error("simulated turn-row presence probe failure"))
                : Promise.resolve([{ turnRowCount: turnRows.length }]);
            }
            return Promise.resolve([]);
          },
        }),
      };
    },
    insert(_table: unknown) {
      return {
        values(values: FakeProjectionRow | FakeProjectionRow[]) {
          const rows = Array.isArray(values) ? values : [values];
          options.statementLog?.push(rows.length);
          return {
            onConflictDoUpdate(_opts: unknown): Promise<void> {
              if (
                options.failInsertForTurnIndex !== undefined &&
                rows.some((r) => r.turnIndex === options.failInsertForTurnIndex)
              ) {
                return Promise.reject(new Error("simulated upsert failure"));
              }
              for (const row of rows) {
                projectionStore.set(projectionKey(row), { ...row });
              }
              return Promise.resolve();
            },
          };
        },
      };
    },
    delete(_table: unknown) {
      return {
        where: (_cond: unknown) => ({
          returning: (_fields: unknown): Promise<Array<{ turnIndex: number }>> => {
            options.deleteLog?.push(sessionId);
            options.statementLog?.push("delete");
            if (options.failDelete) {
              return Promise.reject(new Error("simulated orphan delete failure"));
            }
            const removed = deleteOrphansFromStore(
              projectionStore,
              sessionId,
              turnRows,
              options.unreadableTurnIndexes
            );
            return Promise.resolve(removed.map((r) => ({ turnIndex: r.turnIndex })));
          },
        }),
      };
    },
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("ToolCallProjectionPipeline", () => {
  test("AT1: projects tool_use blocks from a real extractTurns() run, in order", async () => {
    const transcript = buildFixtureTranscript();
    const turns = extractTurns(transcript);

    // Sanity: the fixture actually produced the two turns we expect, each
    // carrying its tool_use blocks (proves this test exercises real
    // extraction, not a hand-shaped double of it).
    expect(turns).toHaveLength(2);
    expect(turns[0]?.toolCalls).toHaveLength(1);
    expect(turns[1]?.toolCalls).toHaveLength(2);

    const turnRows: FakeTurnRow[] = turns.map((t) => ({
      turnIndex: t.turnIndex,
      toolCalls: t.toolCalls,
      startedAt: t.startedAt,
      endedAt: t.endedAt,
    }));

    const store = new Map<string, FakeProjectionRow>();
    const db = makeDb(turnRows, store);
    const pipeline = new ToolCallProjectionPipeline(asDb(db));

    const result = await pipeline.runForSession(SESSION_A);

    expect(result.turnsErrored).toBe(0);
    expect(result.toolCallsProjected).toBe(3); // 1 + 2 tool_use blocks total
    expect(store.size).toBe(3);

    // Turn 0, ordinal 0: the single tool call.
    const row0 = store.get(projectionKey({ agentSessionId: SESSION_A, turnIndex: 0, ordinal: 0 }));
    expect(row0?.toolName).toBe("session_read_file");
    expect(row0?.server).toBe("minsky");

    // Turn 1, ordinal 0 and 1: the parallel batch, IN ARRAY ORDER.
    const row1_0 = store.get(
      projectionKey({ agentSessionId: SESSION_A, turnIndex: 1, ordinal: 0 })
    );
    const row1_1 = store.get(
      projectionKey({ agentSessionId: SESSION_A, turnIndex: 1, ordinal: 1 })
    );
    expect(row1_0?.toolName).toBe("Bash");
    expect(row1_0?.server).toBeNull(); // non-MCP tool: no server column value
    expect(row1_1?.toolName).toBe("validate_typecheck");
    expect(row1_1?.server).toBe("minsky");

    // arg_fingerprints are present and distinct per distinct input.
    expect(row0?.argFingerprint).toBeTruthy();
    expect(row1_0?.argFingerprint).toBeTruthy();
    expect(row0?.argFingerprint).not.toBe(row1_0?.argFingerprint);
  });

  test("idempotent: re-running does not duplicate rows", async () => {
    const transcript = buildFixtureTranscript();
    const turns = extractTurns(transcript);
    const turnRows: FakeTurnRow[] = turns.map((t) => ({
      turnIndex: t.turnIndex,
      toolCalls: t.toolCalls,
      startedAt: t.startedAt,
      endedAt: t.endedAt,
    }));

    const store = new Map<string, FakeProjectionRow>();
    const db = makeDb(turnRows, store);
    const pipeline = new ToolCallProjectionPipeline(asDb(db));

    await pipeline.runForSession(SESSION_A);
    const sizeAfterFirst = store.size;
    await pipeline.runForSession(SESSION_A);

    expect(store.size).toBe(sizeAfterFirst);
  });

  test("a turn with null tool_calls contributes zero rows", async () => {
    const turnRows: FakeTurnRow[] = [
      { turnIndex: 0, toolCalls: null, startedAt: null, endedAt: new Date(TS1) },
    ];
    const store = new Map<string, FakeProjectionRow>();
    const db = makeDb(turnRows, store);
    const pipeline = new ToolCallProjectionPipeline(asDb(db));

    const result = await pipeline.runForSession(SESSION_A);

    expect(result.toolCallsProjected).toBe(0);
    expect(store.size).toBe(0);
  });

  test("mt#3360: string-typed (double-encoded) tool_calls turns are excluded from the main query and reported via a separate skipped count", async () => {
    // Simulates the Apr-2026 ingest artifact: `tool_calls` is a jsonb STRING
    // (double-encoded JSON of an otherwise-valid tool_use array), not a jsonb
    // array. Production's main query now filters
    // `jsonb_typeof(tool_calls) = 'array'`, so a string-typed row is never
    // FETCHED by it (unlike this fixture's turnRows, which therefore only
    // contains the one genuine array turn) — the separate
    // countSkippedNonArray query is how the pipeline still learns "1 turn
    // was excluded", instead of that turn silently contributing 0 rows
    // indistinguishable from a genuinely-empty turn.
    const turnRows: FakeTurnRow[] = [
      {
        turnIndex: 1,
        toolCalls: [{ type: "tool_use", name: "Bash", input: {} }],
        startedAt: null,
        endedAt: new Date(TS1),
      },
    ];
    const store = new Map<string, FakeProjectionRow>();
    const db = makeDb(turnRows, store, /* skippedNonArrayCount */ 1);
    const pipeline = new ToolCallProjectionPipeline(asDb(db));

    const result = await pipeline.runForSession(SESSION_A);

    expect(result.turnsErrored).toBe(0);
    expect(result.skippedNonArray).toBe(1);
    // Only turn 1's real array is projected; the double-encoded turn was
    // never returned by the (now-filtered) main query at all.
    expect(result.toolCallsProjected).toBe(1);
    expect(store.size).toBe(1);
    expect(
      store.get(projectionKey({ agentSessionId: SESSION_A, turnIndex: 0, ordinal: 0 }))
    ).toBeUndefined();
  });

  test("mt#3360: a failing skipped-count query degrades to 0 rather than crashing the session", async () => {
    const turnRows: FakeTurnRow[] = [
      {
        turnIndex: 0,
        toolCalls: [{ type: "tool_use", name: "Bash", input: {} }],
        startedAt: null,
        endedAt: new Date(TS1),
      },
    ];
    const store = new Map<string, FakeProjectionRow>();
    const throwingDb = {
      select(fields?: Record<string, unknown>) {
        const isTurnsQuery = !!fields && "toolCalls" in fields;
        const isSkippedCountQuery = !!fields && "n" in fields;
        const isTurnRowCountQuery = !!fields && "turnRowCount" in fields;
        return {
          from: (_table: unknown) => ({
            where: (_cond: unknown): Promise<unknown[]> => {
              if (isTurnsQuery) return Promise.resolve(turnRows);
              if (isSkippedCountQuery) throw new Error("simulated skipped-count query failure");
              // Only the skipped-count query fails here — the presence probe
              // answers truthfully, so the orphan delete still runs and this
              // test isolates the diagnostic-count failure it is about.
              if (isTurnRowCountQuery) return Promise.resolve([{ turnRowCount: turnRows.length }]);
              return Promise.resolve([]);
            },
          }),
        };
      },
      insert(_table: unknown) {
        return {
          values(values: FakeProjectionRow | FakeProjectionRow[]) {
            const rows = Array.isArray(values) ? values : [values];
            return {
              onConflictDoUpdate(_opts: unknown): Promise<void> {
                for (const row of rows) {
                  store.set(projectionKey(row), { ...row });
                }
                return Promise.resolve();
              },
            };
          },
        };
      },
      delete(_table: unknown) {
        return {
          where: (_cond: unknown) => ({
            returning: (_fields: unknown): Promise<Array<{ turnIndex: number }>> =>
              Promise.resolve(
                deleteOrphansFromStore(store, SESSION_A, turnRows).map((r) => ({
                  turnIndex: r.turnIndex,
                }))
              ),
          }),
        };
      },
    };
    const pipeline = new ToolCallProjectionPipeline(asDb(throwingDb));

    const result = await pipeline.runForSession(SESSION_A);

    expect(result.skippedNonArray).toBe(0);
    // The main projection still succeeds — a diagnostic-only count failure
    // must not take down the real work.
    expect(result.toolCallsProjected).toBe(1);
    expect(result.turnsErrored).toBe(0);
  });

  test("a malformed block (no name) is skipped without throwing", async () => {
    const turnRows: FakeTurnRow[] = [
      {
        turnIndex: 0,
        toolCalls: [{ type: "tool_use" /* missing name */ }, { type: "tool_use", name: "Bash" }],
        startedAt: null,
        endedAt: new Date(TS1),
      },
    ];
    const store = new Map<string, FakeProjectionRow>();
    const db = makeDb(turnRows, store);
    const pipeline = new ToolCallProjectionPipeline(asDb(db));

    const result = await pipeline.runForSession(SESSION_A);

    expect(result.turnsErrored).toBe(0);
    expect(result.toolCallsProjected).toBe(1);
    // The malformed block's ordinal (0) is skipped; the valid block keeps its
    // true array position (ordinal 1), not renumbered to 0.
    const row = store.get(projectionKey({ agentSessionId: SESSION_A, turnIndex: 0, ordinal: 1 }));
    expect(row?.toolName).toBe("Bash");
  });

  test("timestamp falls back to startedAt when endedAt is absent", async () => {
    const started = new Date(TS1);
    const turnRows: FakeTurnRow[] = [
      {
        turnIndex: 0,
        toolCalls: [{ type: "tool_use", name: "Bash", input: {} }],
        startedAt: started,
        endedAt: null,
      },
    ];
    const store = new Map<string, FakeProjectionRow>();
    const db = makeDb(turnRows, store);
    const pipeline = new ToolCallProjectionPipeline(asDb(db));

    await pipeline.runForSession(SESSION_A);

    const row = store.get(projectionKey({ agentSessionId: SESSION_A, turnIndex: 0, ordinal: 0 }));
    expect(row?.timestamp).toEqual(started);
  });
});

// ── Orphan removal (mt#3978) ────────────────────────────────────────────────

describe("orphan removal (mt#3978)", () => {
  /** A row an EARLIER derivation wrote, seeded directly into the store. */
  function priorDerivationRow(turnIndex: number, ordinal: number): FakeProjectionRow {
    return {
      agentSessionId: SESSION_A,
      turnIndex,
      ordinal,
      toolName: "Bash",
      server: null,
      argFingerprint: computeArgFingerprint({ from: "an earlier derivation" }),
      timestamp: null,
    };
  }

  function seedPriorDerivation(
    store: Map<string, FakeProjectionRow>,
    keys: Array<[turnIndex: number, ordinal: number]>
  ): void {
    for (const [turnIndex, ordinal] of keys) {
      store.set(
        projectionKey({ agentSessionId: SESSION_A, turnIndex, ordinal }),
        priorDerivationRow(turnIndex, ordinal)
      );
    }
  }

  /** One turn carrying `count` well-formed tool_use blocks. */
  function turnWithToolCalls(turnIndex: number, count: number): FakeTurnRow {
    return {
      turnIndex,
      toolCalls: Array.from({ length: count }, (_, i) => ({
        type: "tool_use",
        name: "Bash",
        input: { i },
      })),
      startedAt: null,
      endedAt: new Date(TS1),
    };
  }

  test("AT1: a re-derivation emitting fewer keys leaves no rows at the dropped ones", async () => {
    // Prior derivation: turn 0 had 3 tool calls, and a turn 5 existed at all.
    // Current derivation: turn 0 has 2 tool calls, turn 5 is gone entirely —
    // covering BOTH orphan classes (a vanished turn, and an ordinal past a
    // surviving turn's current tool-call count).
    const store = new Map<string, FakeProjectionRow>();
    seedPriorDerivation(store, [
      [0, 0],
      [0, 1],
      [0, 2],
      [5, 0],
      [5, 1],
    ]);
    expect(store.size).toBe(5);

    const deleteLog: string[] = [];
    const turnRows = [turnWithToolCalls(0, 2)];
    const db = makeDb(turnRows, store, 0, { deleteLog });
    const pipeline = new ToolCallProjectionPipeline(asDb(db));

    const result = await pipeline.runForSession(SESSION_A);

    expect(deleteLog).toEqual([SESSION_A]);
    expect(result.orphansDeleted).toBe(3);
    expect(result.orphanDeleteFailed).toBe(false);

    // Exactly the two keys the current derivation emits survive.
    expect([...store.keys()].sort()).toEqual(
      [
        projectionKey({ agentSessionId: SESSION_A, turnIndex: 0, ordinal: 0 }),
        projectionKey({ agentSessionId: SESSION_A, turnIndex: 0, ordinal: 1 }),
      ].sort()
    );
    // And they hold THIS derivation's content, not the earlier one's.
    const survivor = store.get(
      projectionKey({ agentSessionId: SESSION_A, turnIndex: 0, ordinal: 0 })
    );
    expect(survivor?.argFingerprint).toBe(computeArgFingerprint({ i: 0 }));
  });

  test("AT2: a derivation that errors mid-write issues NO delete", async () => {
    const store = new Map<string, FakeProjectionRow>();
    seedPriorDerivation(store, [[9, 0]]); // stale: turn 9 no longer exists

    const deleteLog: string[] = [];
    const turnRows = [turnWithToolCalls(0, 1), turnWithToolCalls(1, 1)];
    const db = makeDb(turnRows, store, 0, { deleteLog, failInsertForTurnIndex: 1 });
    const pipeline = new ToolCallProjectionPipeline(asDb(db));

    const result = await pipeline.runForSession(SESSION_A);

    // Both turns are in the one statement that failed.
    expect(result.turnsErrored).toBe(2);
    // The degraded write is not compounded by a delete...
    expect(deleteLog).toEqual([]);
    expect(result.orphansDeleted).toBe(0);
    expect(result.orphanDeleteFailed).toBe(false);
    // ...so the stale row survives for a later clean run to remove.
    expect(store.has(projectionKey({ agentSessionId: SESSION_A, turnIndex: 9, ordinal: 0 }))).toBe(
      true
    );
  });

  test("AT3: a session with NO turn rows keeps its whole projection", async () => {
    // Turns have not been extracted yet, or were wiped upstream. Deleting here
    // would destroy history on the strength of an upstream gap.
    const store = new Map<string, FakeProjectionRow>();
    seedPriorDerivation(store, [
      [0, 0],
      [1, 0],
    ]);

    const deleteLog: string[] = [];
    const db = makeDb([], store, 0, { deleteLog });
    const pipeline = new ToolCallProjectionPipeline(asDb(db));

    const result = await pipeline.runForSession(SESSION_A);

    expect(deleteLog).toEqual([]);
    expect(result.orphansDeleted).toBe(0);
    expect(result.orphanDeleteFailed).toBe(false);
    expect(store.size).toBe(2);
  });

  test("turns exist but none carry tool calls: the projection IS emptied", async () => {
    // The discriminator for AT3's guard: it keys on turn-row ABSENCE, not on a
    // zero-row derivation. A session whose turns genuinely carry no tool calls
    // has correctly derived an empty projection, and its stale rows must go.
    const store = new Map<string, FakeProjectionRow>();
    seedPriorDerivation(store, [
      [0, 0],
      [0, 1],
    ]);

    const deleteLog: string[] = [];
    const turnRows: FakeTurnRow[] = [
      { turnIndex: 0, toolCalls: null, startedAt: null, endedAt: new Date(TS1) },
    ];
    const db = makeDb(turnRows, store, 0, { deleteLog });
    const pipeline = new ToolCallProjectionPipeline(asDb(db));

    const result = await pipeline.runForSession(SESSION_A);

    expect(deleteLog).toEqual([SESSION_A]);
    expect(result.orphansDeleted).toBe(2);
    expect(store.size).toBe(0);
  });

  test("a turn whose tool_calls is UNREADABLE keeps its rows, while real orphans still go (PR #2887 R1)", async () => {
    // The double-encoded jsonb STRING shape (mt#3360). Production's main SELECT
    // filters `jsonb_typeof = 'array'`, so such a turn never reaches the
    // derivation — and on the live-slot predicate alone every projection row it
    // owns reads as an orphan. It is not one: a NULL tool_calls is a derivation
    // RESULT, an unreadable one is an upstream DATA problem, and deleting
    // against it destroys rows the current derivation cannot re-emit.
    const store = new Map<string, FakeProjectionRow>();
    seedPriorDerivation(store, [
      [0, 0], // live
      [3, 0], // owned by the unreadable turn 3
      [3, 1],
      [9, 0], // a genuine orphan: turn 9 does not exist at all
    ]);

    const deleteLog: string[] = [];
    const turnRows = [turnWithToolCalls(0, 1)];
    const db = makeDb(turnRows, store, /* skippedNonArrayCount */ 1, {
      deleteLog,
      unreadableTurnIndexes: [3],
    });
    const pipeline = new ToolCallProjectionPipeline(asDb(db));

    const result = await pipeline.runForSession(SESSION_A);

    // The delete DOES run — one malformed turn must not make a session
    // unreconcilable — and removes only the genuine orphan.
    expect(deleteLog).toEqual([SESSION_A]);
    expect(result.skippedNonArray).toBe(1);
    expect(result.orphansDeleted).toBe(1);
    expect(result.orphanDeleteFailed).toBe(false);
    expect([...store.keys()].sort()).toEqual(
      [
        projectionKey({ agentSessionId: SESSION_A, turnIndex: 0, ordinal: 0 }),
        projectionKey({ agentSessionId: SESSION_A, turnIndex: 3, ordinal: 0 }),
        projectionKey({ agentSessionId: SESSION_A, turnIndex: 3, ordinal: 1 }),
      ].sort()
    );
  });

  test("a failing DELETE is reported as orphanDeleteFailed, not swallowed as a clean no-op", async () => {
    const store = new Map<string, FakeProjectionRow>();
    seedPriorDerivation(store, [[9, 0]]);

    const turnRows = [turnWithToolCalls(0, 1)];
    const db = makeDb(turnRows, store, 0, { failDelete: true });
    const pipeline = new ToolCallProjectionPipeline(asDb(db));

    const result = await pipeline.runForSession(SESSION_A);

    expect(result.orphanDeleteFailed).toBe(true);
    expect(result.orphansDeleted).toBe(0);
    // The upsert half still succeeded — a failed cleanup must not take the
    // projection write down with it.
    expect(result.toolCallsProjected).toBe(1);
    expect(result.turnsErrored).toBe(0);
    expect(store.has(projectionKey({ agentSessionId: SESSION_A, turnIndex: 9, ordinal: 0 }))).toBe(
      true
    );
  });

  test("a failing turn-row presence probe fails CLOSED, and says so", async () => {
    const store = new Map<string, FakeProjectionRow>();
    seedPriorDerivation(store, [[9, 0]]);

    const deleteLog: string[] = [];
    const turnRows = [turnWithToolCalls(0, 1)];
    const db = makeDb(turnRows, store, 0, { deleteLog, failTurnRowCountQuery: true });
    const pipeline = new ToolCallProjectionPipeline(asDb(db));

    const result = await pipeline.runForSession(SESSION_A);

    // No delete on an unknown state...
    expect(deleteLog).toEqual([]);
    expect(store.has(projectionKey({ agentSessionId: SESSION_A, turnIndex: 9, ordinal: 0 }))).toBe(
      true
    );
    // ...but it is NOT reported as a clean no-op, which would be
    // indistinguishable from "the delete ran and found nothing".
    expect(result.orphanDeleteFailed).toBe(true);
    expect(result.orphansDeleted).toBe(0);
  });
});

describe("writes only what differs from the stored rows (mt#5941)", () => {
  type StatementLog = NonNullable<FakeDbOptions["statementLog"]>;
  const T0 = Date.parse("2026-01-01T10:00:00.000Z");

  /** One turn with `calls` tool calls; `label` makes its content its own. */
  const turn = (turnIndex: number, label: string, calls = 1): FakeTurnRow => ({
    turnIndex,
    toolCalls: Array.from({ length: calls }, (_, i) => ({
      type: "tool_use",
      name: "mcp__made_up__read",
      input: { path: `${label}-${i}` },
    })),
    startedAt: new Date(T0),
    endedAt: new Date(T0 + turnIndex * 1_000),
  });
  const chat = (labels: string[]): FakeTurnRow[] => labels.map((label, i) => turn(i, label));

  const project = async (
    store: Map<string, FakeProjectionRow>,
    turnRows: FakeTurnRow[],
    statementLog: StatementLog = []
  ) =>
    new ToolCallProjectionPipeline(
      asDb(makeDb(turnRows, store, 0, { statementLog }))
    ).runForSession(SESSION_A);

  const sorted = (store: Map<string, FakeProjectionRow>) =>
    [...store.entries()].sort(([a], [b]) => a.localeCompare(b));

  const inserts = (log: StatementLog) =>
    log.filter((entry): entry is number => typeof entry === "number");

  test("one more turn in a chat of 2,000 writes one row, in as many statements as in a short chat", async () => {
    const run = async (turns: number) => {
      const store = new Map<string, FakeProjectionRow>();
      const turnRows = chat(Array.from({ length: turns }, (_, i) => `t${i}`));
      await project(store, turnRows);
      const log: StatementLog = [];
      const result = await project(store, [...turnRows, turn(turns, "new")], log);
      return { log, result, size: store.size };
    };

    const long = await run(2_000);
    const short = await run(3);

    expect(inserts(long.log)).toEqual([1]);
    expect(long.log).toEqual(short.log);
    expect(long.size).toBe(2_001);
    expect(long.result).toMatchObject({ toolCallsProjected: 2_001, rowsWritten: 1 });
  });

  test("a run with nothing new writes nothing", async () => {
    const store = new Map<string, FakeProjectionRow>();
    const turnRows = chat(["a", "b", "c"]);
    await project(store, turnRows);
    const log: StatementLog = [];
    await project(store, turnRows, log);

    expect(inserts(log)).toEqual([]);
  });

  test("a first import is written in bulk", async () => {
    const log: StatementLog = [];
    await project(new Map(), chat(Array.from({ length: 1_200 }, (_, i) => `t${i}`)), log);

    expect(inserts(log)).toEqual([500, 500, 200]);
  });

  const before = chat(["a", "b", "c", "d"]);
  const cases: Array<[string, FakeTurnRow[]]> = [
    ["lines were appended", [...before, turn(4, "e", 3)]],
    [
      "a tool result arrived after its call and moved the turn's end",
      before.map((t) => (t.turnIndex === 3 ? { ...t, endedAt: new Date(T0 + 99_000) } : t)),
    ],
    ["the turns lost their times", before.map((t) => ({ ...t, endedAt: null, startedAt: null }))],
    ["the chat was rewritten", chat(["w", "x", "y", "z"])],
    ["the chat was cut short", before.slice(0, 2)],
    [
      "an early turn was inserted and later turns got new numbers",
      chat(["a", "new", "b", "c", "d"]),
    ],
    ["a turn lost a call", [turn(0, "a", 2), ...before.slice(1)]],
  ];
  for (const [what, after] of cases) {
    test(`the table equals a full rebuild after ${what}`, async () => {
      const store = new Map<string, FakeProjectionRow>();
      await project(store, [turn(0, "a", 3), ...before.slice(1)]);
      await project(store, after);

      const rebuilt = new Map<string, FakeProjectionRow>();
      await project(rebuilt, after);

      expect(sorted(store)).toEqual(sorted(rebuilt));
    });
  }

  test("a stored row that describes another turn's call is put right (mt#4892)", async () => {
    const store = new Map<string, FakeProjectionRow>();
    const turnRows = chat(["a", "b", "c"]);
    await project(store, turnRows);
    const correct = sorted(store);
    const at = (turnIndex: number) =>
      projectionKey({ agentSessionId: SESSION_A, turnIndex, ordinal: 0 });
    const neighbour = store.get(at(2));
    if (!neighbour) throw new Error("the fixture has no turn 2");
    store.set(at(1), { ...neighbour, turnIndex: 1 });

    const log: StatementLog = [];
    await project(store, turnRows, log);

    expect(sorted(store)).toEqual(correct);
    expect(inserts(log)).toEqual([1]);
  });

  test.each([
    ["failDelete", "simulated orphan delete failure"],
    ["failTurnRowCountQuery", "simulated turn-row presence probe failure"],
  ])("a failed orphan cleanup carries its cause (%s)", async (option, message) => {
    const store = new Map<string, FakeProjectionRow>();
    await project(store, chat(["a", "b"]));
    // A stored row whose call is gone: the second turn has no row in the chat any more.
    const db = makeDb(chat(["a"]), store, 0, { [option]: true });

    const result = await new ToolCallProjectionPipeline(asDb(db)).runForSession(SESSION_A);

    expect(result.orphanDeleteFailed).toBe(true);
    expect(result.firstError).toEqual(new Error(message));
  });

  test("a malformed turn read cannot look like an empty successful projection", async () => {
    const db = makeDb(undefined as unknown as FakeTurnRow[], new Map());
    const result = await new ToolCallProjectionPipeline(asDb(db)).runForSession(SESSION_A);
    expect(result.turnsErrored).toBe(1);
    expect(result.firstError).toBeInstanceOf(Error);
  });

  test("a failed projection read counts as an error even when no calls remain", async () => {
    const db = makeDb([], new Map(), 0, { failStoredRowsQuery: true });
    const result = await new ToolCallProjectionPipeline(asDb(db)).runForSession(SESSION_A);
    expect(result.turnsErrored).toBe(1);
    expect(result.firstError).toEqual(new Error(STORED_READ_FAILURE));
  });

  test("when the stored rows cannot be read, nothing is written or deleted, and the run says so", async () => {
    const store = new Map<string, FakeProjectionRow>();
    const log: StatementLog = [];
    const db = makeDb(chat(["a", "b"]), store, 0, { failStoredRowsQuery: true, statementLog: log });

    const result = await new ToolCallProjectionPipeline(asDb(db)).runForSession(SESSION_A);

    expect(result).toMatchObject({ turnsErrored: 2, toolCallsProjected: 0, rowsWritten: 0 });
    expect(result.firstError).toEqual(new Error(STORED_READ_FAILURE));
    expect(log).not.toContain("delete");
    expect(inserts(log)).toEqual([]);
  });
});

describe("projectToolCallsForAllTranscripts", () => {
  test("paginates across batches and reports an accurate aggregate", async () => {
    const pages = [
      [{ agentSessionId: "s1" }, { agentSessionId: "s2" }],
      [{ agentSessionId: "s3" }],
    ];
    let call = 0;
    const seenAfterIds: Array<string | null> = [];

    // An always-empty select/insert-free db — this test isolates the
    // batching/pagination logic from runForSession's own query behavior
    // (covered separately above).
    const emptyDb = {
      select() {
        return { from: () => ({ where: () => Promise.resolve([]) }) };
      },
      insert() {
        return { values: () => ({ onConflictDoUpdate: () => Promise.resolve() }) };
      },
    };

    const fetchPage = async (
      _db: PostgresJsDatabase,
      afterId: string | null,
      _batchSize: number
    ): Promise<Array<{ agentSessionId: string }>> => {
      seenAfterIds.push(afterId);
      const page = pages[call] ?? [];
      call++;
      return page;
    };

    const batchCompletions: Array<{ lastId: string; sessionsScanned: number }> = [];

    const result = await projectToolCallsForAllTranscripts(asDb(emptyDb), {
      batchSize: 2,
      fetchPage,
      onBatchComplete: (partial, lastId) => {
        batchCompletions.push({ lastId, sessionsScanned: partial.sessionsScanned });
      },
    });

    expect(result.sessionsScanned).toBe(3);
    expect(result.sessionsProcessed).toBe(3);
    expect(result.sessionsErrored).toBe(0);
    // First call has no cursor; the second call resumes from the last id of
    // the first batch (s2) — proving the sweep is resumable via afterId.
    expect(seenAfterIds).toEqual([null, "s2"]);
    expect(batchCompletions.map((b) => b.lastId)).toEqual(["s2", "s3"]);
  });

  test("a session whose runForSession errors is counted, not thrown", async () => {
    const throwingDb = {
      select() {
        return {
          from: () => ({
            where: () => {
              throw new Error("simulated query failure");
            },
          }),
        };
      },
      insert() {
        return { values: () => ({ onConflictDoUpdate: () => Promise.resolve() }) };
      },
    };

    const fetchPage = async (
      _db: PostgresJsDatabase,
      _afterId: string | null,
      _batchSize: number
    ): Promise<Array<{ agentSessionId: string }>> => [{ agentSessionId: "s1" }];

    const result = await projectToolCallsForAllTranscripts(asDb(throwingDb), {
      fetchPage,
    });

    expect(result.sessionsScanned).toBe(1);
    expect(result.sessionsErrored).toBe(1);
    expect(result.sessionsProcessed).toBe(0);
  });

  test("aggregates orphansDeleted across sessions and counts failed deletes separately (mt#3978)", async () => {
    // Two sessions with orphans and one whose DELETE throws. The aggregate is
    // what the reconciliation run reports as its before/after delta, so a
    // failed delete must not disappear into an otherwise-clean total.
    const SESSION_ONE = "11111111-0000-0000-0000-000000000001";
    const SESSION_TWO = "22222222-0000-0000-0000-000000000002";
    const SESSION_FAILING = "33333333-0000-0000-0000-000000000003";

    const turnsBySession: Record<string, FakeTurnRow[]> = {
      [SESSION_ONE]: [
        {
          turnIndex: 0,
          toolCalls: [{ type: "tool_use", name: "Bash", input: {} }],
          startedAt: null,
          endedAt: new Date(TS1),
        },
      ],
      [SESSION_TWO]: [
        {
          turnIndex: 0,
          toolCalls: [{ type: "tool_use", name: "Bash", input: {} }],
          startedAt: null,
          endedAt: new Date(TS1),
        },
      ],
      [SESSION_FAILING]: [
        {
          turnIndex: 0,
          toolCalls: [{ type: "tool_use", name: "Bash", input: {} }],
          startedAt: null,
          endedAt: new Date(TS1),
        },
      ],
    };

    const store = new Map<string, FakeProjectionRow>();
    // Each session carries stale rows at a turn index its derivation no longer
    // emits: 2 for SESSION_ONE, 1 for SESSION_TWO, 1 for the failing one.
    const stale: Array<[string, number, number]> = [
      [SESSION_ONE, 7, 0],
      [SESSION_ONE, 7, 1],
      [SESSION_TWO, 4, 0],
      [SESSION_FAILING, 4, 0],
    ];
    for (const [agentSessionId, turnIndex, ordinal] of stale) {
      store.set(projectionKey({ agentSessionId, turnIndex, ordinal }), {
        agentSessionId,
        turnIndex,
        ordinal,
        toolName: "Bash",
        server: null,
        argFingerprint: computeArgFingerprint({}),
        timestamp: null,
      });
    }

    const routeSession = (cond: unknown): string | undefined =>
      extractRawScalars(cond).find((v) => typeof v === "string" && v in turnsBySession) as
        | string
        | undefined;

    const db = {
      select(fields?: Record<string, unknown>) {
        const isTurnsQuery = !!fields && "toolCalls" in fields;
        const isSkippedCountQuery = !!fields && "n" in fields;
        const isTurnRowCountQuery = !!fields && "turnRowCount" in fields;
        const isStoredRowsQuery = !!fields && "argFingerprint" in fields;
        return {
          from: (_table: unknown) => ({
            where: (cond: unknown): Promise<unknown[]> => {
              const sessionId = routeSession(cond);
              if (isTurnsQuery) {
                return Promise.resolve(sessionId ? (turnsBySession[sessionId] ?? []) : []);
              }
              if (isSkippedCountQuery) return Promise.resolve([{ n: 0 }]);
              if (isTurnRowCountQuery) {
                return Promise.resolve([
                  { turnRowCount: sessionId ? (turnsBySession[sessionId]?.length ?? 0) : 0 },
                ]);
              }
              if (isStoredRowsQuery) {
                return Promise.resolve(
                  [...store.values()].filter((row) => row.agentSessionId === sessionId)
                );
              }
              return Promise.resolve([]);
            },
          }),
        };
      },
      insert(_table: unknown) {
        return {
          values(values: FakeProjectionRow | FakeProjectionRow[]) {
            const rows = Array.isArray(values) ? values : [values];
            return {
              onConflictDoUpdate(_opts: unknown): Promise<void> {
                for (const row of rows) store.set(projectionKey(row), { ...row });
                return Promise.resolve();
              },
            };
          },
        };
      },
      delete(_table: unknown) {
        return {
          where: (cond: unknown) => ({
            returning: (_fields: unknown): Promise<Array<{ turnIndex: number }>> => {
              const sessionId = routeSession(cond);
              if (!sessionId) return Promise.resolve([]);
              if (sessionId === SESSION_FAILING) {
                return Promise.reject(new Error("simulated delete failure"));
              }
              return Promise.resolve(
                deleteOrphansFromStore(store, sessionId, turnsBySession[sessionId] ?? []).map(
                  (r) => ({ turnIndex: r.turnIndex })
                )
              );
            },
          }),
        };
      },
    };

    const fetchPage = async () => [
      { agentSessionId: SESSION_ONE },
      { agentSessionId: SESSION_TWO },
      { agentSessionId: SESSION_FAILING },
    ];

    const result = await projectToolCallsForAllTranscripts(asDb(db), { fetchPage });

    expect(result.orphansDeleted).toBe(3); // 2 + 1 + 0 (the failing one deleted none)
    expect(result.orphanDeletesFailed).toBe(1);
    // The failed delete is NOT an errored session: that session's upserts
    // succeeded, it is merely still holding a stale row.
    expect(result.sessionsErrored).toBe(0);
    expect(result.sessionsProcessed).toBe(3);
    expect(
      store.has(projectionKey({ agentSessionId: SESSION_FAILING, turnIndex: 4, ordinal: 0 }))
    ).toBe(true);
  });
});

// ── fetchPendingSessionIdPage (mt#3395) ──────────────────────────────────────

/**
 * Recursively walk a drizzle `SQL` (or expression-builder) object and
 * collect every RAW interpolated scalar it carries — i.e. the actual values
 * passed via `${...}` template interpolation (a plain string/number pushed
 * directly into `queryChunks`, per drizzle-orm's `sql` tag implementation),
 * skipping the literal `StringChunk` text segments themselves. Verified
 * empirically against drizzle-orm's actual `SQL`/`Column`/`eq`/`and` shapes
 * (not merely assumed) before writing the tests below: `and(eq(col, "x"),
 * sql\`...\`)` correctly yields `["x"]`, nothing more and nothing less.
 *
 * This is a test-only introspection helper — it does NOT prove the query is
 * valid Postgres (that's the live check per this task's AT3); it proves the
 * function wires its `afterId`/`batchSize` PARAMETERS into the query object
 * it builds, which a hardcoded-response mock alone cannot demonstrate.
 */
function extractRawScalars(chunk: unknown, out: unknown[] = [], depth = 0): unknown[] {
  if (depth > 25 || chunk === null || chunk === undefined) return out;
  if (typeof chunk !== "object") {
    out.push(chunk);
    return out;
  }
  const c = chunk as Record<string, unknown>;
  if (Array.isArray(c.queryChunks)) {
    for (const sub of c.queryChunks as unknown[]) extractRawScalars(sub, out, depth + 1);
    return out;
  }
  if (Array.isArray(c.value) && (c.value as unknown[]).every((v) => typeof v === "string")) {
    return out; // StringChunk: literal SQL text, not an interpolated param
  }
  if ("value" in c) out.push((c as { value: unknown }).value);
  return out;
}

describe("fetchPendingSessionIdPage (mt#3395)", () => {
  test("maps raw agent_session_id rows to the {agentSessionId} page contract via exactly one query", async () => {
    const calls: unknown[] = [];
    const db = {
      execute: async (query: unknown) => {
        calls.push(query);
        return [{ agent_session_id: "s-partial" }, { agent_session_id: "s-absent" }];
      },
    };

    const page = await fetchPendingSessionIdPage(asDb(db), null, 100);

    expect(calls.length).toBe(1);
    expect(page).toEqual([{ agentSessionId: "s-partial" }, { agentSessionId: "s-absent" }]);
  });

  test("wires a non-null afterId into the query as a keyset cursor (resumable --pending-only)", async () => {
    let captured: unknown;
    const db = {
      execute: async (query: unknown) => {
        captured = query;
        return [];
      },
    };

    await fetchPendingSessionIdPage(asDb(db), "cursor-id", 50);

    const scalars = extractRawScalars(captured);
    expect(scalars).toContain("cursor-id");
    expect(scalars).toContain(50);
  });

  test("omits the afterId filter when afterId is null (first page of a fresh run)", async () => {
    let captured: unknown;
    const db = {
      execute: async (query: unknown) => {
        captured = query;
        return [];
      },
    };

    await fetchPendingSessionIdPage(asDb(db), null, 50);

    const scalars = extractRawScalars(captured);
    expect(scalars).not.toContain("cursor-id");
    expect(scalars).toContain(50);
  });
});

// ── --pending-only target selection + repair (mt#3395, AT1) ─────────────────

describe("--pending-only target selection + repair (mt#3395, AT1)", () => {
  const SESSION_COMPLETE = "cccccccc-0000-0000-0000-000000000001";
  const SESSION_PARTIAL = "dddddddd-0000-0000-0000-000000000002";
  const SESSION_ABSENT = "eeeeeeee-0000-0000-0000-000000000003";

  // Fixture: per-session turn definitions. SESSION_COMPLETE is fully
  // projected already (never re-selected, never re-queried); SESSION_PARTIAL
  // has one turn already projected and a second turn (2 blocks) entirely
  // missing — the killed-run "large session lost mid-batch" shape; SESSION_
  // ABSENT has zero projected rows at all.
  const turnsBySession: Record<string, FakeTurnRow[]> = {
    [SESSION_COMPLETE]: [
      {
        turnIndex: 0,
        toolCalls: [{ type: "tool_use", name: "Bash", input: {} }],
        startedAt: null,
        endedAt: new Date(TS1),
      },
    ],
    [SESSION_PARTIAL]: [
      {
        turnIndex: 0,
        toolCalls: [{ type: "tool_use", name: "Bash", input: { a: 1 } }],
        startedAt: null,
        endedAt: new Date(TS1),
      },
      {
        turnIndex: 1,
        toolCalls: [
          {
            type: "tool_use",
            name: "mcp__minsky__session_read_file",
            input: { path: "/x" },
          },
          { type: "tool_use", name: "Bash", input: { b: 2 } },
        ],
        startedAt: null,
        endedAt: new Date(TS2),
      },
    ],
    [SESSION_ABSENT]: [
      {
        turnIndex: 0,
        toolCalls: [
          { type: "tool_use", name: "Bash", input: {} },
          { type: "tool_use", name: "Bash", input: { c: 3 } },
        ],
        startedAt: null,
        endedAt: new Date(TS1),
      },
    ],
  };

  /** Mirrors the anti-join's "expected rows" side: sum of block counts across array-typed turns. */
  function expectedRowCount(turns: FakeTurnRow[]): number {
    return turns.reduce((sum, t) => sum + (Array.isArray(t.toolCalls) ? t.toolCalls.length : 0), 0);
  }

  /**
   * Fake db supporting MULTIPLE sessions (unlike `makeDb` above, which is
   * unconditional and scoped to exactly one session per its own doc
   * comment): introspects the `where` condition via `extractRawScalars` to
   * find which session's turns are being requested — the same technique
   * verified against real drizzle `eq`/`and` shapes above — and routes to
   * that session's fixture rows.
   */
  function makeMultiSessionDb(
    byId: Record<string, FakeTurnRow[]>,
    projectionStore: Map<string, FakeProjectionRow>,
    onQueriedSession?: (sessionId: string) => void,
    failDeleteFor?: (sessionId: string) => boolean
  ) {
    const routeSession = (cond: unknown): string | undefined =>
      extractRawScalars(cond).find((v) => typeof v === "string" && v in byId) as string | undefined;

    return {
      select(fields?: Record<string, unknown>) {
        const isTurnsQuery = !!fields && "toolCalls" in fields;
        const isSkippedCountQuery = !!fields && "n" in fields;
        const isTurnRowCountQuery = !!fields && "turnRowCount" in fields;
        return {
          from: (_table: unknown) => ({
            where: (cond: unknown): Promise<unknown[]> => {
              const sessionId = routeSession(cond);
              if (isTurnsQuery) {
                if (sessionId) onQueriedSession?.(sessionId);
                return Promise.resolve(sessionId ? (byId[sessionId] ?? []) : []);
              }
              if (isSkippedCountQuery) return Promise.resolve([{ n: 0 }]);
              if (isTurnRowCountQuery) {
                return Promise.resolve([
                  { turnRowCount: sessionId ? (byId[sessionId]?.length ?? 0) : 0 },
                ]);
              }
              return Promise.resolve([]);
            },
          }),
        };
      },
      insert(_table: unknown) {
        return {
          values(values: FakeProjectionRow | FakeProjectionRow[]) {
            const rows = Array.isArray(values) ? values : [values];
            return {
              onConflictDoUpdate(_opts: unknown): Promise<void> {
                for (const row of rows) {
                  projectionStore.set(projectionKey(row), { ...row });
                }
                return Promise.resolve();
              },
            };
          },
        };
      },
      delete(_table: unknown) {
        return {
          where: (cond: unknown) => ({
            returning: (_fields: unknown): Promise<Array<{ turnIndex: number }>> => {
              const sessionId = routeSession(cond);
              if (!sessionId) return Promise.resolve([]);
              if (failDeleteFor?.(sessionId)) {
                return Promise.reject(new Error(`simulated delete failure for ${sessionId}`));
              }
              return Promise.resolve(
                deleteOrphansFromStore(projectionStore, sessionId, byId[sessionId] ?? []).map(
                  (r) => ({ turnIndex: r.turnIndex })
                )
              );
            },
          }),
        };
      },
    };
  }

  test("target selection identifies exactly the holey sessions (partial + absent), never the complete one", () => {
    // Pre-existing projection state: SESSION_COMPLETE fully projected;
    // SESSION_PARTIAL only its turn-0 row survives (turn 1's 2 blocks are
    // the killed-run hole); SESSION_ABSENT has nothing.
    const actualCounts = new Map<string, number>([
      [SESSION_COMPLETE, 1],
      [SESSION_PARTIAL, 1],
    ]);

    // Reference computation mirroring fetchPendingSessionIdPage's documented
    // anti-join semantics (expected > actual, per session). The real SQL's
    // syntactic validity + behavior against live jsonb data is proven by the
    // AT3 live check (this file's established convention — see makeDb's own
    // comment — is that jsonb query semantics are verified live, not faked).
    const pendingSessionIds = Object.keys(turnsBySession).filter((sessionId) => {
      const expected = expectedRowCount(turnsBySession[sessionId] ?? []);
      const actual = actualCounts.get(sessionId) ?? 0;
      return expected > actual;
    });

    expect(pendingSessionIds.sort()).toEqual([SESSION_ABSENT, SESSION_PARTIAL].sort());
    expect(pendingSessionIds).not.toContain(SESSION_COMPLETE);
  });

  test("driving the sweep with the pending page repairs both holey sessions via the SAME per-session pure helpers, and never touches the complete session", async () => {
    const store = new Map<string, FakeProjectionRow>();
    // Pre-load SESSION_PARTIAL's surviving turn-0 row and SESSION_COMPLETE's
    // row (SESSION_COMPLETE must remain byte-for-byte untouched — the
    // fetchPage below deliberately excludes it, exactly as the real
    // anti-join would).
    store.set(projectionKey({ agentSessionId: SESSION_PARTIAL, turnIndex: 0, ordinal: 0 }), {
      agentSessionId: SESSION_PARTIAL,
      turnIndex: 0,
      ordinal: 0,
      toolName: "Bash",
      server: null,
      argFingerprint: computeArgFingerprint({ a: 1 }),
      timestamp: null,
    });
    store.set(projectionKey({ agentSessionId: SESSION_COMPLETE, turnIndex: 0, ordinal: 0 }), {
      agentSessionId: SESSION_COMPLETE,
      turnIndex: 0,
      ordinal: 0,
      toolName: "Bash",
      server: null,
      argFingerprint: computeArgFingerprint({}),
      timestamp: null,
    });

    const queriedSessions: string[] = [];
    const db = makeMultiSessionDb(turnsBySession, store, (sessionId) =>
      queriedSessions.push(sessionId)
    );

    // Stands in for fetchPendingSessionIdPage's real anti-join query,
    // returning exactly the holey ids from the selection test above.
    const fetchPage = async () => [
      { agentSessionId: SESSION_PARTIAL },
      { agentSessionId: SESSION_ABSENT },
    ];

    const result = await projectToolCallsForAllTranscripts(asDb(db), { fetchPage });

    expect(result.sessionsProcessed).toBe(2);
    expect(result.sessionsErrored).toBe(0);

    // SESSION_PARTIAL: turn 0 preserved (idempotent re-upsert) + turn 1's 2
    // newly-written blocks = 3 rows total.
    const partialRows = [...store.keys()].filter((k) => k.startsWith(`${SESSION_PARTIAL}:`));
    expect(partialRows.length).toBe(3);

    // SESSION_ABSENT: both of turn 0's blocks newly written.
    const absentRows = [...store.keys()].filter((k) => k.startsWith(`${SESSION_ABSENT}:`));
    expect(absentRows.length).toBe(2);

    // SESSION_COMPLETE was never in the fetchPage output: runForSession was
    // never invoked for it, and its pre-existing row is untouched.
    expect(queriedSessions).not.toContain(SESSION_COMPLETE);
    const completeRows = [...store.keys()].filter((k) => k.startsWith(`${SESSION_COMPLETE}:`));
    expect(completeRows.length).toBe(1);
  });
});
