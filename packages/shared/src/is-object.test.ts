import { describe, expect, test } from "bun:test";
import { isObject } from "./is-object";

describe("isObject", () => {
  test("accepts plain objects and arrays", () => {
    expect(isObject({ a: 1 })).toBe(true);
    expect(isObject([])).toBe(true);
  });

  test("rejects null, undefined, and primitives", () => {
    expect(isObject(null)).toBe(false);
    expect(isObject(undefined)).toBe(false);
    expect(isObject("x")).toBe(false);
    expect(isObject(1)).toBe(false);
  });
});
