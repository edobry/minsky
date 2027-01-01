import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  AREA_ORDER_SCHEMA,
  readAreaOrder,
  saveAreaOrder,
  readPriorityPolicy,
  savePriorityPolicy,
} from "./area-order-store";

const FIRST = "project-one";
const SECOND = "project-two";
const CORE = "core";
const ORDER = [CORE, "web"];

describe("current area order", () => {
  test("a missing table or row means an empty order, isolated by project", () => {
    using db = new Database(":memory:");
    const empty = readAreaOrder(db, FIRST);
    expect(empty.order).toEqual([]);
    db.run(AREA_ORDER_SCHEMA);
    const saved = saveAreaOrder(db, FIRST, empty.token, ORDER);
    expect(saved?.order).toEqual(ORDER);
    expect(saved).toEqual(readAreaOrder(db, FIRST));
    expect(readAreaOrder(db, SECOND).order).toEqual([]);
    expect(saveAreaOrder(db, SECOND, empty.token, ORDER)).toBeNull();
    expect(readAreaOrder(db, SECOND).order).toEqual([]);
  });

  test("a stale tab cannot overwrite a change even if the list has been cleared again", () => {
    using db = new Database(":memory:");
    db.run(AREA_ORDER_SCHEMA);
    const { token } = readAreaOrder(db, FIRST);
    saveAreaOrder(db, FIRST, token, ORDER);
    expect(saveAreaOrder(db, FIRST, token, [])).toBeNull();
    const current = readAreaOrder(db, FIRST);
    saveAreaOrder(db, FIRST, current.token, []);
    expect(saveAreaOrder(db, FIRST, token, [CORE])).toBeNull();
    expect(readAreaOrder(db, FIRST).order).toEqual([]);
  });

  test("invalid writes and damaged saved data never become an empty list", () => {
    using db = new Database(":memory:");
    db.run(AREA_ORDER_SCHEMA);
    const { token } = readAreaOrder(db, FIRST);
    expect(() => saveAreaOrder(db, FIRST, token, [CORE, CORE])).toThrow();
    saveAreaOrder(db, FIRST, token, ORDER);
    db.run("UPDATE area_order_v1 SET ranking = ?", [JSON.stringify([""])]);
    expect(() => readAreaOrder(db, FIRST)).toThrow();
  });
});

const PROJECT = "2a343824-e953-4099-8aaa-889c50ea7395";
const rich = () => ({
  version: 2 as const,
  projectId: PROJECT,
  groups: [{ areas: [...ORDER], unresolved: ["pending"] }],
  chats: [],
  excluded: ["private"],
});

describe("versioned project preferences", () => {
  test("legacy order survives a read, then a tie, a stale writer and a peer rearrangement", () => {
    using db = new Database(":memory:");
    const initial = readPriorityPolicy(db, PROJECT);
    expect(initial.state).toBe("empty");
    db.run(AREA_ORDER_SCHEMA);
    const legacy = saveAreaOrder(db, PROJECT, initial.token, ORDER);
    if (!legacy) throw new Error("Expected the initial legacy save to succeed");
    const prior = readPriorityPolicy(db, PROJECT);
    expect(prior).toMatchObject({
      state: "legacy",
      token: legacy.token,
      policy: { groups: ORDER.map((key) => ({ areas: [key], unresolved: [] })) },
    });
    expect(readAreaOrder(db, PROJECT)).toEqual(legacy);
    const saved = savePriorityPolicy(db, PROJECT, prior.token, rich());
    if (!saved) throw new Error("Expected the grouped save to succeed");
    expect(saved).toMatchObject({ state: "saved", policy: rich() });
    const current = readPriorityPolicy(db, PROJECT);
    expect(current).toEqual(saved);
    expect(() => readAreaOrder(db, PROJECT)).toThrow("grouped");
    expect(() => saveAreaOrder(db, PROJECT, current.token, ORDER)).toThrow();
    expect(savePriorityPolicy(db, PROJECT, prior.token, rich())).toBeNull();
    const reorder = rich();
    reorder.groups = [{ areas: [...ORDER].reverse(), unresolved: ["pending"] }];
    expect(savePriorityPolicy(db, PROJECT, current.token, reorder)).toEqual(current);
    expect(readPriorityPolicy(db, PROJECT)).toEqual(saved);
    using reopened = Database.deserialize(db.serialize());
    expect(readPriorityPolicy(reopened, PROJECT)).toEqual(current);
    expect(readPriorityPolicy(reopened, PROJECT).policy.groups).toEqual(rich().groups);
  });

  test("a deliberate clear, including an initial empty clear, is distinct and idempotent", () => {
    using db = new Database(":memory:");
    db.run(AREA_ORDER_SCHEMA);
    const empty = readPriorityPolicy(db, PROJECT);
    const clear = { ...rich(), groups: [], excluded: [] };
    savePriorityPolicy(db, PROJECT, empty.token, clear);
    const cleared = readPriorityPolicy(db, PROJECT);
    expect(cleared.state).toBe("cleared");
    expect(cleared.token).not.toEqual(empty.token);
    expect(savePriorityPolicy(db, PROJECT, cleared.token, clear)).toEqual(cleared);
    expect(savePriorityPolicy(db, PROJECT, empty.token, rich())).toBeNull();
    expect(readAreaOrder(db, PROJECT)).toEqual({ order: [], token: cleared.token });
    savePriorityPolicy(db, PROJECT, cleared.token, rich());
    const later = readPriorityPolicy(db, PROJECT);
    savePriorityPolicy(db, PROJECT, later.token, clear);
    expect(savePriorityPolicy(db, PROJECT, cleared.token, rich())).toBeNull();
    expect(readPriorityPolicy(db, PROJECT).state).toBe("cleared");
  });

  test("corruption, unknown versions and project mismatches are never cleared by saving", () => {
    using db = new Database(":memory:");
    db.run(AREA_ORDER_SCHEMA);
    const empty = readPriorityPolicy(db, PROJECT);
    const foreign = { ...rich(), projectId: "ff10f84a-9ae9-404f-8f86-31a3cde60ccb" };
    expect(() => savePriorityPolicy(db, PROJECT, empty.token, foreign)).toThrow();
    savePriorityPolicy(db, PROJECT, empty.token, rich());
    const { token } = readPriorityPolicy(db, PROJECT);
    for (const ranking of [
      "{",
      "[0]",
      JSON.stringify({ ...rich(), version: 3 }),
      JSON.stringify(foreign),
    ]) {
      db.run("UPDATE area_order_v1 SET ranking = ?", [ranking]);
      expect(() => readPriorityPolicy(db, PROJECT)).toThrow();
      expect(() => savePriorityPolicy(db, PROJECT, token, rich())).toThrow();
      expect(db.query("SELECT ranking FROM area_order_v1").get()).toEqual({ ranking });
    }
  });
});
