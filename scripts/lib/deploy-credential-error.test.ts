import { describe, expect, test } from "bun:test";
import { isRailwayCredentialError } from "./deploy-credential-error";

describe("isRailwayCredentialError (mt#5336)", () => {
  // A stale local daemon's restart error, naming commits that contain "401".
  const localStaleError = new Error(
    "The local instance started at 2026-12-17T21:36:13.266Z on commit 4401ab0c9e, " +
      "before 2026-12-17T21:50:00Z, so it is not running this change (expected 401cafe). " +
      "Restart it with `minsky mcp restart --execute`."
  );

  test("a local target's error is never a credentials problem, even with 401 in a SHA", () => {
    expect(isRailwayCredentialError("local", localStaleError)).toBe(false);
  });

  test("a Railway auth failure is recognised", () => {
    expect(
      isRailwayCredentialError("railway", new Error("Railway GraphQL errors: Not Authorized"))
    ).toBe(true);
    expect(isRailwayCredentialError("railway", new Error("HTTP 401 from backboard"))).toBe(true);
  });

  test("on Railway, 401 inside a hex string is not a status code", () => {
    expect(
      isRailwayCredentialError("railway", new Error("deployment for commit a401bc failed"))
    ).toBe(false);
  });
});
