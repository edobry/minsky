import { expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import { createPostgresHistoryStore } from "./postgres-history-store";
import { migrateIdentity, sessionEvidence } from "./subscriptions";

function recordThroughFirstSelect() {
  const statements: string[] = [];
  const db = drizzle.mock();
  const tx = {
    execute(query: SQL) {
      statements.push(new PgDialect().sqlToQuery(query).sql);
    },
    select() {
      throw new Error("first-select");
    },
  };
  Object.assign(db, {
    transaction: (work: (connection: typeof tx) => Promise<unknown>) => work(tx),
  });
  return { db, statements };
}

test("sampler and import serialize before checking identities", async () => {
  const { db, statements } = recordThroughFirstSelect();
  await expect(createPostgresHistoryStore(db).appendQuota([])).rejects.toThrow("first-select");
  expect(statements).toHaveLength(1);
  expect(statements[0]).toContain("public.capacity_lock_quota()");
});

test("identity apply takes the same token before any table lock, preview stays read-only", async () => {
  const key = new Uint8Array(32);
  for (const apply of [false, true]) {
    const { db, statements } = recordThroughFirstSelect();
    await expect(migrateIdentity(db, sessionEvidence([], key), key, apply)).rejects.toThrow(
      "first-select"
    );
    if (apply) {
      expect(statements).toHaveLength(2);
      expect(statements[0]).toContain("public.capacity_lock_quota()");
      expect(statements[1]).toContain("lock table capacity_quota_history");
    } else {
      expect(statements).toEqual([]);
    }
  }
});
