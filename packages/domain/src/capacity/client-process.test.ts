import { describe, expect, test } from "bun:test";
import { decideHolder } from "./client-process";

const RESERVED = Date.parse("2026-12-30T22:36:21Z");
const LIMIT = 58_000;
const seconds = (n: number) => RESERVED + n * 1000;
const holder = (startedAt: number | null, now: number) =>
  decideHolder({ answer: "own", startedAt, reservedAt: RESERVED, now, limitMs: LIMIT });

describe("who holds the PID a check recorded", () => {
  test("nobody, or another user's process, is not the client", () => {
    const rest = { startedAt: null, reservedAt: RESERVED, now: seconds(5), limitMs: LIMIT };
    expect(decideHolder({ answer: "none", ...rest })).toBe("other");
    expect(decideHolder({ answer: "foreign", ...rest })).toBe("other");
  });

  test("a process that started with the reservation is the client", () => {
    expect(holder(seconds(1), seconds(20))).toBe("running");
    expect(holder(seconds(1), seconds(58))).toBe("running");
    expect(holder(seconds(1), seconds(59))).toBe("overdue");
  });

  test("a process that started well after the reservation reuses the PID", () => {
    expect(holder(seconds(10), seconds(3600))).toBe("overdue");
    expect(holder(seconds(11), seconds(3600))).toBe("other");
  });

  test("an unreadable or impossible start time decides nothing", () => {
    expect(holder(null, seconds(3600))).toBe("unclear");
    expect(holder(seconds(-3), seconds(3600))).toBe("unclear");
    // `ps` reports whole seconds, so a start may read slightly early.
    expect(holder(seconds(-2), seconds(3600))).toBe("overdue");
  });
});
