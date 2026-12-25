import { expect, test } from "bun:test";
import { notificationResult, readyBeforeWrite } from "./transcript-notifications";

test("requires the watch, file offset and completed seed to precede each append", () => {
  expect(readyBeforeWrite(100, 90, 91, 92)).toBe(true);
  expect(readyBeforeWrite(100, 101, 91, 92)).toBe(false);
  expect(readyBeforeWrite(100, 90, 100, 101)).toBe(false);
  expect(readyBeforeWrite(100, 90, 91, 100)).toBe(false);
  expect(readyBeforeWrite(100, 90, undefined, 92)).toBe(false);
});

test("reports a missing raw event even when recovery captures the record", () => {
  expect(notificationResult(100, [], 1_000, 1)).toEqual({
    firstCallbackMs: null,
    callbacks: 0,
    captureMs: 900,
    copies: 1,
    passed: true,
  });
});

test("a delayed duplicate callback does not count as an additional copy", () => {
  expect(notificationResult(100, [10, 6_000, 6_100], 2_000, 1)).toEqual({
    firstCallbackMs: 5_900,
    callbacks: 2,
    captureMs: 1_900,
    copies: 1,
    passed: true,
  });
});

test("reports every late, absent or duplicated capture", () => {
  expect(notificationResult(0, [1], 5_001, 1).passed).toBe(false);
  expect(notificationResult(0, [1], undefined, 0).passed).toBe(false);
  expect(notificationResult(0, [1], 10, 2).passed).toBe(false);
});
