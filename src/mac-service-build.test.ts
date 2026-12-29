import { describe, expect, test } from "bun:test";
import { resolveMacServiceCommit } from "./mac-service-build";

const commit = "c".repeat(40);
const stamped = { MINSKY_RUN_MODE: "bundle", MINSKY_LOADED_COMMIT: commit };

describe("Mac service provenance", () => {
  test("the embedded commit must match the launcher's installed stamp", () => {
    expect(resolveMacServiceCommit(commit, stamped)).toBe(commit);
    expect(resolveMacServiceCommit(commit, { ...stamped, MINSKY_BUILD_COMMIT: commit })).toBe(
      commit
    );
    for (const env of [
      {},
      { ...stamped, MINSKY_RUN_MODE: "source-fallback" },
      { ...stamped, MINSKY_BUILD_COMMIT: "a".repeat(40) },
      { ...stamped, MINSKY_LOADED_COMMIT: "" },
      { ...stamped, MINSKY_LOADED_COMMIT: "b".repeat(40), MINSKY_BUILD_COMMIT: commit },
    ])
      expect(() => resolveMacServiceCommit(commit, env)).toThrow("Mac build");
    expect(() =>
      resolveMacServiceCommit("short", { ...stamped, MINSKY_LOADED_COMMIT: "short" })
    ).toThrow("Mac build");
  });

  test("an ordinary stamped bundle cannot opt into release mode via its environment", () => {
    expect(resolveMacServiceCommit(null, { ...stamped, MINSKY_BUILD_COMMIT: commit })).toBeNull();
  });
});
