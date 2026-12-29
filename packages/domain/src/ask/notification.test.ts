import { describe, expect, test } from "bun:test";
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
