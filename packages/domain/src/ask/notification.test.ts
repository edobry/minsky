import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { claimNextAskNotification } from "./notification";
import { FakeAskRepository, toInsert, type CreateAskInput } from "./repository";

const input: CreateAskInput = {
  kind: "direction.decide",
  classifierVersion: "v1",
  requestor: "agent:test",
  title: "Choose a region",
  question: "Where should it run?",
};

describe("the notification claim belongs to Cockpit", () => {
  test("a caller cannot pre-claim a new Ask or forge a claim through a later write", async () => {
    const repo = new FakeAskRepository();
    const metadata = { operatorNotificationClaimedAt: "claimed", source: "test" };
    const ask = await repo.create({ ...input, metadata });
    expect(toInsert({ ...input, metadata }).metadata).toEqual({ source: "test" });
    expect(ask.metadata).toEqual({ source: "test" });
    expect(await repo.mergeMetadataKey(ask.id, "operatorNotificationClaimedAt", "claimed")).toBe(
      false
    );
    await repo.updateContent(ask.id, { metadata });
    await repo.repairGraphFields(ask.id, { metadata });
    expect((await repo.getById(ask.id))?.metadata).toEqual({ source: "test" });
  });
});

async function scanStatement(activatedAtNs: bigint) {
  // Capture the statement at the driver boundary. The container tests exercise
  // the rows and locking, but would also pass if a scan fetched the whole inbox.
  const captured = new Error("statement captured");
  let statement = "";
  let parameters: unknown[] = [];
  const db = drizzle.mock({
    logger: {
      logQuery(query, params) {
        statement = query;
        parameters = params;
        throw captured;
      },
    },
  });
  await expect(claimNextAskNotification(db, activatedAtNs)).rejects.toBe(captured);
  return { statement, parameters };
}

const secondNs = BigInt(Date.parse("2026-12-08T00:00:00Z")) * 1_000_000n;

test("each scan requests one candidate without loading the inbox metadata", async () => {
  const { statement, parameters } = await scanStatement(secondNs);
  expect(statement).toMatch(/limit \$\d+$/i);
  expect(parameters.at(-1)).toBe(1);
  expect(statement.split(" from ")[0]).not.toContain("metadata");
});

test("the first eligible Postgres microsecond is never earlier than activation", async () => {
  const exact = await scanStatement(secondNs + 123_456_000n);
  expect(exact.parameters).toContain("2026-12-08T00:00:00.123456Z");
  const partial = await scanStatement(secondNs + 123_456_001n);
  expect(partial.parameters).toContain("2026-12-08T00:00:00.123457Z");
  const carry = await scanStatement(secondNs + 999_999_999n);
  expect(carry.parameters).toContain("2026-12-08T00:00:01.000000Z");
});
