import { describe, test, expect } from "bun:test";
import { planShortIdBackfill } from "./short-id-backfill";

describe("planShortIdBackfill", () => {
  test("assigns missing ids oldest-first, continuing after the highest live id", () => {
    const plan = planShortIdBackfill(
      [
        { id: "a", shortId: "x#5", createdAt: "2026-01-01T00:00:00Z" },
        { id: "b", shortId: null, createdAt: "2026-03-01T00:00:00Z" },
        { id: "c", shortId: null, createdAt: "2026-02-01T00:00:00Z" },
      ],
      "x",
      "id"
    );
    expect(plan.total).toBe(3);
    expect(plan.alreadyAssigned).toBe(1);
    expect(plan.assignments).toEqual([
      { id: "c", shortId: "x#6" },
      { id: "b", shortId: "x#7" },
    ]);
  });

  test("copies the key field under the configured name", () => {
    const plan = planShortIdBackfill(
      [{ sessionId: "s1", shortId: null, createdAt: new Date("2026-01-01T00:00:00Z") }],
      "ws",
      "sessionId"
    );
    expect(plan.assignments).toEqual([{ sessionId: "s1", shortId: "ws#1" }]);
  });

  test("is a no-op when every row already has a short id", () => {
    const plan = planShortIdBackfill(
      [{ id: "a", shortId: "x#1", createdAt: "2026-01-01T00:00:00Z" }],
      "x",
      "id"
    );
    expect(plan.assignments).toEqual([]);
    expect(plan.alreadyAssigned).toBe(1);
  });
});
