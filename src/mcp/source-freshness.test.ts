/**
 * Tests for the loaded-source freshness signal (mt#2335).
 *
 * Exercises the pure `getSourceFreshness` logic with injected env + git deps:
 * bundleFresh match/mismatch, unknown-commit degradation, missing-package-root
 * degradation, runMode normalization, the null-state `note`, and the
 * short-circuit that skips the git call when loadedCommit is unknown (PR #1599 R1).
 */

import { describe, expect, test } from "bun:test";

import {
  getSourceFreshness,
  resolveLoadedBuildCommit,
  type LoadedBuildCommitDeps,
  LOADED_COMMIT_ENV,
  RUN_MODE_ENV,
  PACKAGE_ROOT_ENV,
  type SourceFreshnessDeps,
} from "./source-freshness";

const SHA_A = "3b837462dc28ba0b29a2b63a1372e5f8f0f7797f";
const SHA_B = "137d64025b4b42a5f46203bf9e941baa26c0a85a";

/** Build deps from a fixed env map and a fixed HEAD (null = git failure). */
function deps(env: Record<string, string | undefined>, head: string | null): SourceFreshnessDeps {
  return {
    readEnv: (name) => env[name],
    gitRevParseHead: () => head,
  };
}

/** Deps that record whether gitRevParseHead was invoked (for short-circuit tests). */
function spyDeps(
  env: Record<string, string | undefined>,
  head: string | null
): { deps: SourceFreshnessDeps; gitCalls: () => number } {
  let calls = 0;
  return {
    deps: {
      readEnv: (name) => env[name],
      gitRevParseHead: () => {
        calls += 1;
        return head;
      },
    },
    gitCalls: () => calls,
  };
}

describe("getSourceFreshness (mt#2335)", () => {
  test("bundleFresh=true when loadedCommit matches current HEAD", () => {
    const r = getSourceFreshness(
      deps(
        { [LOADED_COMMIT_ENV]: SHA_A, [RUN_MODE_ENV]: "bundle", [PACKAGE_ROOT_ENV]: "/repo" },
        SHA_A
      )
    );
    expect(r).toEqual({
      loadedCommit: SHA_A,
      currentHead: SHA_A,
      bundleFresh: true,
      runMode: "bundle",
      note: null,
    });
  });

  test("bundleFresh=false when loadedCommit lags HEAD (rebuild pending)", () => {
    const r = getSourceFreshness(
      deps(
        { [LOADED_COMMIT_ENV]: SHA_B, [RUN_MODE_ENV]: "bundle", [PACKAGE_ROOT_ENV]: "/repo" },
        SHA_A
      )
    );
    expect(r.bundleFresh).toBe(false);
    expect(r.loadedCommit).toBe(SHA_B);
    expect(r.currentHead).toBe(SHA_A);
    expect(r.note).toBeNull();
  });

  test("native mode reports the embedded commit without consulting an unrelated checkout", () => {
    const { deps: d, gitCalls } = spyDeps(
      { [RUN_MODE_ENV]: "native", [LOADED_COMMIT_ENV]: SHA_A, [PACKAGE_ROOT_ENV]: "/unrelated" },
      SHA_B
    );
    const result = getSourceFreshness(d);
    expect(result.runMode).toBe("native");
    expect(result.loadedCommit).toBe(SHA_A);
    expect(result.currentHead).toBeNull();
    expect(result.bundleFresh).toBeNull();
    expect(gitCalls()).toBe(0);
  });

  test("source-fallback runMode is preserved", () => {
    const r = getSourceFreshness(
      deps(
        {
          [LOADED_COMMIT_ENV]: SHA_A,
          [RUN_MODE_ENV]: "source-fallback",
          [PACKAGE_ROOT_ENV]: "/repo",
        },
        SHA_A
      )
    );
    expect(r.runMode).toBe("source-fallback");
    expect(r.bundleFresh).toBe(true);
  });

  test("bundleFresh=null with note when loadedCommit is unknown", () => {
    const r = getSourceFreshness(
      deps({ [RUN_MODE_ENV]: "bundle", [PACKAGE_ROOT_ENV]: "/repo" }, SHA_A)
    );
    expect(r.loadedCommit).toBeNull();
    expect(r.bundleFresh).toBeNull();
    expect(r.note).toMatch(/loadedCommit unavailable/i);
  });

  test("does NOT call git when loadedCommit is unknown (short-circuit)", () => {
    const { deps: d, gitCalls } = spyDeps(
      { [RUN_MODE_ENV]: "bundle", [PACKAGE_ROOT_ENV]: "/repo" },
      SHA_A
    );
    const r = getSourceFreshness(d);
    expect(gitCalls()).toBe(0);
    expect(r.currentHead).toBeNull();
  });

  test("calls git exactly once when loadedCommit is known", () => {
    const { deps: d, gitCalls } = spyDeps(
      { [LOADED_COMMIT_ENV]: SHA_A, [PACKAGE_ROOT_ENV]: "/repo" },
      SHA_A
    );
    getSourceFreshness(d);
    expect(gitCalls()).toBe(1);
  });

  test("currentHead=null and note when package root is missing", () => {
    const r = getSourceFreshness(
      deps({ [LOADED_COMMIT_ENV]: SHA_A, [RUN_MODE_ENV]: "bundle" }, SHA_A)
    );
    expect(r.currentHead).toBeNull();
    expect(r.bundleFresh).toBeNull();
    expect(r.loadedCommit).toBe(SHA_A);
    expect(r.note).toMatch(/currentHead unavailable/i);
  });

  test("currentHead=null when git fails, bundleFresh=null with note", () => {
    const r = getSourceFreshness(
      deps(
        { [LOADED_COMMIT_ENV]: SHA_A, [RUN_MODE_ENV]: "bundle", [PACKAGE_ROOT_ENV]: "/repo" },
        null
      )
    );
    expect(r.currentHead).toBeNull();
    expect(r.bundleFresh).toBeNull();
    expect(r.note).toMatch(/currentHead unavailable/i);
  });

  test("unrecognized / missing runMode normalizes to 'unknown'", () => {
    expect(getSourceFreshness(deps({ [RUN_MODE_ENV]: "weird" }, null)).runMode).toBe("unknown");
    expect(getSourceFreshness(deps({}, null)).runMode).toBe("unknown");
  });

  test("blank loadedCommit string is treated as unknown", () => {
    const r = getSourceFreshness(
      deps({ [LOADED_COMMIT_ENV]: "   ", [PACKAGE_ROOT_ENV]: "/repo" }, SHA_A)
    );
    expect(r.loadedCommit).toBeNull();
    expect(r.bundleFresh).toBeNull();
  });
});

describe("resolveLoadedBuildCommit (mt#5336)", () => {
  const STALE_BUNDLE_SHA = "1111111111111111111111111111111111111111";
  const NEW_HEAD_SHA = "2222222222222222222222222222222222222222";

  function deps(
    env: Record<string, string>,
    files: Record<string, string> = {}
  ): LoadedBuildCommitDeps {
    return {
      readEnv: (name) => env[name],
      readFile: (path) => files[path] ?? null,
      gitRevParseHead: () => NEW_HEAD_SHA,
    };
  }

  test("stale bundle after a merge: reports the bundle's build stamp, not the new HEAD", () => {
    const resolved = resolveLoadedBuildCommit(
      "/repo/dist",
      deps({ [RUN_MODE_ENV]: "bundle", [LOADED_COMMIT_ENV]: STALE_BUNDLE_SHA })
    );
    expect(resolved).toBe(STALE_BUNDLE_SHA);
  });

  test("an unstamped launcher bundle is unknown, not HEAD", () => {
    expect(
      resolveLoadedBuildCommit(
        "/repo/dist",
        deps({ [RUN_MODE_ENV]: "bundle", [LOADED_COMMIT_ENV]: "" })
      )
    ).toBeNull();
  });

  test("a bundle started without the launcher reads its own build stamp", () => {
    expect(
      resolveLoadedBuildCommit(
        "/repo/dist",
        deps({}, { "/repo/dist/.build-stamp": STALE_BUNDLE_SHA })
      )
    ).toBe(STALE_BUNDLE_SHA);
    expect(resolveLoadedBuildCommit("/repo/dist", deps({}))).toBeNull();
  });

  test("a direct source launch reports the checkout's HEAD, which is what it loaded", () => {
    expect(resolveLoadedBuildCommit("/repo/src/commands/mcp", deps({}))).toBe(NEW_HEAD_SHA);
  });
});
