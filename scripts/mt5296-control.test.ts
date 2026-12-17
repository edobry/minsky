// Throwaway negative control for mt#5296. Removed before merge.
import { expect, test } from "bun:test";

test("mt#5296 control: fails on CI so the sharded step, its leg and build must go red", () => {
  expect(process.env.GITHUB_ACTIONS).toBeUndefined();
});
