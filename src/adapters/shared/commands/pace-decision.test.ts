import { describe, expect, test } from "bun:test";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { asksTable } from "@minsky/domain/storage/schemas/ask-schema";
import { livePaceDecision, readPaceDecision, withPaceDecision } from "./pace-decision";

const ID = "99999999-2222-4333-8444-555555555555";
const PROJECT = "88888888-2222-4333-8444-555555555555";
const ANSWER = "2026-03-10T03:00:00.000Z";
const SHORT = "ask#24";

function database(projectId: string, competing: boolean) {
  const columns = Object.keys(getTableColumns(asksTable));
  const row: Record<string, unknown> = {
    id: ID,
    projectId,
    shortId: SHORT,
    state: "closed",
    kind: "direction.decide",
    routingTarget: "operator",
    createdAt: "2026-03-10T02:00:00.000Z",
    respondedAt: ANSWER,
    closedAt: ANSWER,
    response: {
      responder: "operator",
      answeredVia: "cockpit-remote",
      payload: { chosen: "personal-week", option: "personal-week" },
    },
  };
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const db = drizzle(async (sql, params) => {
    queries.push({ sql, params });
    if (params[0] === ID) return { rows: [columns.map((key) => row[key] ?? null)] };
    return { rows: competing ? [["another-direction"]] : [] };
  });
  return { db, queries };
}

describe("personal pace decision evidence", () => {
  test("confirmation holds the decision through the append and never waits for a writer", async () => {
    const { db, queries } = database(PROJECT, false);
    let active = false;
    const source = {
      transaction: async (work: (tx: typeof db) => Promise<unknown>) => {
        active = true;
        try {
          return await work(db);
        } finally {
          active = false;
        }
      },
    };
    let called = false;
    await withPaceDecision(source as never, PROJECT, ID, (decision) => {
      expect(active).toBe(true);
      expect(queries[0]?.sql).toMatch(/LOCK TABLE .* IN SHARE MODE NOWAIT/);
      expect(queries).toHaveLength(3);
      expect(decision?.ask.id).toBe(ID);
      called = true;
      return null;
    });
    expect(active).toBe(false);
    expect(called).toBe(true);
  });

  test("a missing project cannot read an unscoped decision", async () => {
    expect(await livePaceDecision(undefined, ID)).toBeNull();
  });

  test("a different project cannot offer a decision for this request", async () => {
    const { db, queries } = database("a different project", false);
    expect(await readPaceDecision(db as never, PROJECT, ID)).toBeNull();
    expect(queries).toHaveLength(1);
  });

  test.each([false, true])(
    "reads the stored selection and checks for a competing direction (%s)",
    async (competing) => {
      const { db, queries } = database(PROJECT, competing);
      const evidence = await readPaceDecision(db as never, PROJECT, ID);
      expect(evidence).toMatchObject({
        project: PROJECT,
        superseded: competing,
        ask: { id: ID, respondedAt: ANSWER, response: { payload: { chosen: "personal-week" } } },
      });
      expect(queries).toHaveLength(2);
      const other = queries[1];
      expect(other?.params).toEqual(
        expect.arrayContaining([
          PROJECT,
          ID,
          ANSWER,
          "operator",
          "direction.decide",
          JSON.stringify([{ value: "share-reserve-five" }]),
          JSON.stringify([{ kind: "ask", ref: SHORT }]),
          JSON.stringify([{ kind: "ask", ref: ID }]),
        ])
      );
      expect(other?.sql).toContain('"responded_at" >=');
      expect(other?.sql).toContain('"id" <>');
    }
  );
});
