/** The conditional claim and concurrent edits need a real row, including its jsonb metadata. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { BLOCKING_WAIT_KEY } from "@minsky/domain/ask/edit";
import { claimNextAskNotification } from "@minsky/domain/ask/notification";
import { DrizzleAskRepository, toInsert } from "@minsky/domain/ask/repository";
import { PGVECTOR_DOCKER_IMAGE } from "@minsky/domain/persistence/pgvector-preflight";
import { runPostgresSchemaMigrations } from "@minsky/domain/persistence/postgres-migration-operations";
import { asksTable, type AskInsert } from "@minsky/domain/storage/schemas/ask-schema";
import {
  docker,
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "../../scripts/lib/throwaway-postgres";

const since = new Date("2025-11-23T10:00:00Z");
// A marker between Postgres microseconds 123 and 124 of this millisecond.
const sinceNs = BigInt(since.getTime()) * 1_000_000n + 123_500n;
const input = {
  kind: "direction.decide",
  classifierVersion: "v1",
  title: "Pick a region",
  question: "Which region?",
  requestor: "agent:test",
} as const;

function pending(overrides: Partial<AskInsert>): AskInsert {
  return {
    ...toInsert(input),
    routingTarget: "operator",
    state: "suspended",
    createdAt: new Date(since.getTime() + 1),
    ...overrides,
  };
}

if (process.env.RUN_INTEGRATION_TESTS === "1" && process.env.RUN_TESTCONTAINER_TESTS === "1") {
  describe("one ordinary notification per unanswered Ask", () => {
    const purpose = "ask-notifications";
    const handle = newHandle(purpose);
    let client: postgres.Sql;
    let db: PostgresJsDatabase;
    let repo: DrizzleAskRepository;

    beforeAll(async () => {
      if (process.env.CI) docker(["pull", PGVECTOR_DOCKER_IMAGE]);
      const { port } = await startThrowawayPostgres(handle, purpose, "postgres", docker, {
        image: PGVECTOR_DOCKER_IMAGE,
      });
      const url = `postgresql://postgres@127.0.0.1:${port}/postgres`;
      await runPostgresSchemaMigrations(url, { dryRun: false });
      client = postgres(url, { max: 4, onnotice: () => {} });
      db = drizzle(client);
      repo = new DrizzleAskRepository(db);
    });

    afterAll(async () => {
      await client?.end({ timeout: 5 });
      removeThrowawayPostgres(handle);
    });

    test("only new pending operator decisions qualify, one at a time", async () => {
      await db.insert(asksTable).values([
        pending({ createdAt: new Date(since.getTime() - 1) }),
        {
          ...pending({}),
          createdAt: sql`${since.toISOString()}::timestamptz + interval '123 microseconds'`,
        },
        pending({ routingTarget: "policy" }),
        pending({ routingTarget: null }),
        pending({ state: "detected" }),
        pending({ state: "classified" }),
        pending({ state: "responded" }),
        pending({ state: "closed" }),
        pending({ state: "expired" }),
        pending({ state: "cancelled" }),
        pending({ respondedAt: since }),
        pending({ response: { responder: "operator", payload: "yes" } }),
        pending({ closedAt: since }),
        pending({ severity: "incident" }),
        pending({ principalPagedAt: since }),
        pending({ kind: "coordination.notify" }),
        // The recipient decides whether these are machine work. A missing
        // receipt on an operator handoff no longer disqualifies the Ask.
        pending({ kind: "quality.review", routingTarget: "reviewer" }),
        pending({ kind: "capability.escalate", routingTarget: "subagent" }),
      ]);
      expect(await claimNextAskNotification(db, sinceNs)).toBeNull();

      const rows = await db
        .insert(asksTable)
        .values([
          {
            ...pending({ shortId: "317", state: "routed" }),
            createdAt: sql`${since.toISOString()}::timestamptz + interval '124 microseconds'`,
          },
          pending({ shortId: "318", createdAt: new Date(since.getTime() + 2) }),
          pending({
            shortId: "319",
            kind: "quality.review",
            state: "routed",
            createdAt: new Date(since.getTime() + 3),
          }),
          pending({
            shortId: "320",
            kind: "capability.escalate",
            createdAt: new Date(since.getTime() + 4),
          }),
        ])
        .returning();
      // Assert claim order by creation time, independent of INSERT RETURNING order.
      const expected = ["317", "318", "319", "320"];
      expect(rows).toHaveLength(expected.length);
      for (const shortId of expected) {
        const row = rows.find((item) => item.shortId === shortId);
        if (!row) throw new Error(`Missing pending fixture ${shortId}`);
        expect(await claimNextAskNotification(db, sinceNs)).toEqual({ id: row.id, shortId });
      }
      expect(await claimNextAskNotification(db, sinceNs)).toBeNull();
    });

    test("competing daemons, stale edits and a window opening cannot repeat a claim", async () => {
      const fresh = await repo.create({ ...input, blockingWaitDigest: "before" });
      const ask = await repo.persistRouteOutcome(fresh.id, {
        state: "suspended",
        routingTarget: "operator",
      });
      const from = BigInt(Date.parse(ask.createdAt)) * 1_000_000n;
      const claims = await Promise.all([
        claimNextAskNotification(db, from),
        claimNextAskNotification(db, from),
      ]);
      expect(claims.filter(Boolean)).toEqual([{ id: ask.id, shortId: ask.shortId }]);
      const changed = await repo.updateContentAndReceipt(
        ask.id,
        { metadata: { ...ask.metadata, extra: 1 }, title: "Edited" },
        { expected: "before", next: "after", scope: ask }
      );
      expect(changed?.metadata[BLOCKING_WAIT_KEY]).toBe("after");
      expect(changed?.metadata.extra).toBe(1);
      await repo.updateContent(ask.id, { metadata: { extra: 2 } });
      await repo.repairGraphFields(ask.id, { metadata: { extra: 3 } });
      const routed = await repo.transition(ask.id, "routed");
      expect(routed.principalPagedAt).toBeUndefined();
      expect(routed.metadata[BLOCKING_WAIT_KEY]).toBe("after");
      expect(routed.metadata.extra).toBe(3);
      expect(await claimNextAskNotification(drizzle(client), from)).toBeNull();
    });

    test("an answer that wins the row lock prevents a late notification", async () => {
      const [ask] = await db.insert(asksTable).values(pending({})).returning();
      if (!ask) throw new Error("Missing fixture");
      let lateClaim: ReturnType<typeof claimNextAskNotification> | undefined;
      await db.transaction(async (tx) => {
        await tx
          .update(asksTable)
          .set({ state: "responded", respondedAt: since })
          .where(eq(asksTable.id, ask.id));
        lateClaim = claimNextAskNotification(db, sinceNs);
      });
      expect(await lateClaim).toBeNull();
      expect(await claimNextAskNotification(db, sinceNs)).toBeNull();
    });
  });
}
