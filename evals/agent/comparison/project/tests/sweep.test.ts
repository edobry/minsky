import { expect, test } from "bun:test";
import { sweep, type Entry } from "../src/sweep";

function entries(...list: Entry[]): Map<string, Entry> {
  return new Map(list.map((entry) => [entry.key, entry]));
}

test("expired entries are removed", () => {
  const held = entries({ key: "old", expiresAt: 10 }, { key: "new", expiresAt: 900 });
  expect(sweep(held, 100)).toBe(1);
  expect([...held.keys()]).toEqual(["new"]);
});

test("nothing is removed while nothing has expired", () => {
  const held = entries({ key: "new", expiresAt: 900 });
  expect(sweep(held, 100)).toBe(0);
  expect(held.size).toBe(1);
});
