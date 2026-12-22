import { describe, expect, test } from "bun:test";
import { readBuildCommit } from "@minsky/shared/build-commit";
import { captureRuntimeIdentity, readGitHead } from "./runtime-identity";

describe("captureRuntimeIdentity", () => {
  test("derives startedAt from process uptime, not from the time of the call", () => {
    const identity = captureRuntimeIdentity({
      readHead: () => "a".repeat(40),
      uptimeSeconds: () => 90,
      now: () => Date.parse("2026-12-17T12:00:00.000Z"),
      host: () => "linkslate",
    });
    expect(identity).toEqual({
      commit: "a".repeat(40),
      startedAt: "2026-12-17T11:58:30.000Z",
      host: "linkslate",
    });
  });

  test("reports the commit the image was built from when there is no checkout", () => {
    const commit = "b".repeat(40);
    expect(readBuildCommit({ MINSKY_BUILD_COMMIT: commit })).toBe(commit);
    for (const other of ["", "main", commit.slice(0, 9)])
      expect(readBuildCommit({ MINSKY_BUILD_COMMIT: other })).toBeNull();
    const built = { readHead: () => null, buildCommit: () => commit };
    expect(captureRuntimeIdentity(built).commit).toBe(commit);
  });

  test("reports a null commit when HEAD cannot be read", () => {
    const identity = captureRuntimeIdentity({ readHead: () => null, host: () => "h" });
    expect(identity.commit).toBeNull();
  });
});

describe("readGitHead", () => {
  test("returns a full SHA inside a checkout", () => {
    expect(readGitHead(import.meta.dir)).toMatch(/^[0-9a-f]{40}$/);
  });

  test("returns null outside a checkout", () => {
    expect(readGitHead("/")).toBeNull();
  });
});
