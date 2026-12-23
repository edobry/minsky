import { describe, test, expect } from "bun:test";
import { mulberry32 } from "./seeded-random";

describe("mulberry32", () => {
  test("produces a pinned golden sequence for a fixed seed", () => {
    const rand = mulberry32(42);
    const seq = [rand(), rand(), rand(), rand(), rand()];
    expect(seq).toEqual(GOLDEN_42);
  });

  test("same seed yields the same sequence; different seeds diverge", () => {
    const a = mulberry32(7);
    const b = mulberry32(7);
    const c = mulberry32(8);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
    expect(mulberry32(7)()).not.toBe(c());
  });

  test("values lie in [0, 1)", () => {
    const rand = mulberry32(123);
    for (let i = 0; i < 1000; i++) {
      const v = rand();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});

const GOLDEN_42: number[] = [
  0.6011037519201636, 0.44829055899754167, 0.8524657934904099, 0.6697340414393693,
  0.17481389874592423,
];
