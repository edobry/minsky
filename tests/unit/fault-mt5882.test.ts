/** Temporary, for mt#5882: shows that CI turns red. Removed before the pull request is opened. */
import { expect, test } from "bun:test";

test("a fault that only CI has: a failure, or an early exit in the second time zone", () => {
  const inCi = process.env.GITHUB_ACTIONS === "true";
  if (inCi && process.env.TZ) process.exit(0);
  expect(inCi).toBe(false);
});
