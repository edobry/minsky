import { describe, expect, test } from "bun:test";
import { truncateWithMarker } from "./truncate-with-marker";

describe("truncateWithMarker", () => {
  test("returns short strings unchanged", () => {
    expect(truncateWithMarker("abc", 3)).toBe("abc");
  });

  test("cuts and appends the marker when over the limit", () => {
    expect(truncateWithMarker("abcdef", 3)).toBe("abc…[truncated]");
  });

  test("handles an empty string", () => {
    expect(truncateWithMarker("", 0)).toBe("");
  });
});
