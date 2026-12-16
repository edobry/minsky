import { describe, expect, test } from "bun:test";
import { escapeRegExp } from "./escape-regexp";

describe("escapeRegExp", () => {
  test("escapes every RegExp metacharacter", () => {
    const meta = ".*+?^${}()|[]\\";
    expect(new RegExp(`^${escapeRegExp(meta)}$`).test(meta)).toBe(true);
  });

  test("leaves plain text unchanged", () => {
    expect(escapeRegExp("Context heading_1")).toBe("Context heading_1");
  });

  test("a `$` in an identifier matches literally, not as an anchor", () => {
    const re = new RegExp(`\\b${escapeRegExp("foo$bar")}\\b`);
    expect(re.test("const foo$bar = 1")).toBe(true);
    expect(re.test("const foo = 1")).toBe(false);
  });
});
