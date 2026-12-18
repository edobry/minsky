import { describe, expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { recordRunStateEvent } from "./repository";

/**
 * Captures the insert chain's upsert config so the ordering guard can be
 * asserted without a database. `cwd` is omitted in every event below, so
 * project resolution returns early and never touches `db`.
 */
function fakeDb() {
  const captured: { values?: Record<string, unknown>; conflict?: Record<string, unknown> } = {};
  const db = {
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        captured.values = v;
        return {
          onConflictDoUpdate: async (cfg: Record<string, unknown>) => {
            captured.conflict = cfg;
          },
        };
      },
    }),
  } as unknown as PostgresJsDatabase;
  return { db, captured };
}

describe("recordRunStateEvent ordering (mt#5419)", () => {
  test("upsert only overwrites when the incoming event is not older than the stored heartbeat", async () => {
    const { db, captured } = fakeDb();
    const observedAt = new Date("2026-12-18T17:37:27.000Z");

    const result = await recordRunStateEvent(db, {
      conversationId: "conv-1",
      eventName: "PreToolUse",
      observedAt,
      payload: { tool_name: "Bash" },
    });

    expect(result).toEqual({ applied: true });
    expect(captured.values?.["lastEventAt"]).toEqual(observedAt);

    const setWhere = captured.conflict?.["setWhere"] as SQL | undefined;
    expect(setWhere).toBeDefined();
    const rendered = new PgDialect().sqlToQuery(setWhere as SQL).sql;
    expect(rendered).toBe('"conversation_run_state"."last_event_at" <= excluded.last_event_at');
  });

  test("unmapped events never reach the upsert", async () => {
    const { db, captured } = fakeDb();
    const result = await recordRunStateEvent(db, {
      conversationId: "conv-1",
      eventName: "NotARealHookEvent",
      observedAt: new Date(),
    });
    expect(result).toEqual({ applied: false, reason: "unmapped-event" });
    expect(captured.conflict).toBeUndefined();
  });
});
