import { expect, test } from "bun:test";
import { padLeft, truncate } from "../src/format";

test("truncate cuts to the width and marks the cut", () => {
  expect(truncate("release notes", 5)).toBe("rele…");
  expect(truncate("short", 5)).toBe("short");
});

test("padLeft fills up to the width", () => {
  expect(padLeft("7", 3)).toBe("  7");
  expect(padLeft("1234", 3)).toBe("1234");
});
