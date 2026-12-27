import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { AREA_ORDER_SCHEMA, readAreaOrder, saveAreaOrder } from "./area-order-store";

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
