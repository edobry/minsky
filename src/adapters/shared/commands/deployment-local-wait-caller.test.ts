/**
 * Which callers of `deployment.wait-for-latest` may wait out a local service's
 * self-restart (mt#5382). The answer is passed to the adapter as
 * `callerOutlivesRestart`; the adapter's own tests cover what it does with it.
 */
import { describe, expect, test } from "bun:test";
import { createGitCommitContains, type LocalTargetConfig } from "@minsky/domain/deployment";
import { LocalDeploymentAdapter } from "@minsky/domain/deployment/local/adapter";
import { callerOutlivesLocalRestart, waitForLatestAndAssess } from "./deployment";

describe("callerOutlivesLocalRestart", () => {
  test("a CLI run is its own process and may wait", () => {
    expect(callerOutlivesLocalRestart("cli")).toBe(true);
  });

  test("an MCP call is hosted by the daemon and may not", () => {
    expect(callerOutlivesLocalRestart("mcp")).toBe(false);
  });

  test("an unknown or missing interface is treated like MCP", () => {
    expect(callerOutlivesLocalRestart(undefined)).toBe(false);
    expect(callerOutlivesLocalRestart("")).toBe(false);
    expect(callerOutlivesLocalRestart("CLI")).toBe(false);
    expect(callerOutlivesLocalRestart("http")).toBe(false);
  });
});

describe("waitForLatestAndAssess: the wait and the identity verdict share one containment answer", () => {
  const MERGE_SHA = "d3d368d81c11b0c25a9b71e8215428574ce24d3f";
  const OLD_SHA = "e6abd4983d6974e721abd50f37dcbc04123ce1b0";
  const LATER_SHA = "1057e11bff4e18b224f2d272c9e8e0daaf2b189e";
  const MERGED_AT = "2026-12-19T17:24:38Z";
  const CONFIG: LocalTargetConfig = {
    platform: "local",
    healthUrl: "http://127.0.0.1:48765/health",
    local: {
      startCommand: "minsky mcp restart --execute",
      workingDirectory: ".",
      port: 48765,
      publicUrl: "http://127.0.0.1:48765",
      selfRestart: { how: "on a tool call after HEAD moved", expectWithinSeconds: 120 },
    },
  };

  test("a later commit that qualifies near the bound is confirmed without a second git run", async () => {
    // One fake clock for the sleeps, the health reads and git. git takes 9s:
    // asked at 5s with 10s left it answers at 14s, one second inside the 15s
    // bound. A second, unbounded ask after the wait would run to 23s.
    let clock = 0;
    let reads = 0;
    const gitRuns: number[] = [];
    const contains = createGitCommitContains(async (_args, timeoutMs) => {
      gitRuns.push(timeoutMs);
      if (timeoutMs < 9_000) {
        clock += timeoutMs;
        return { exitCode: null, stdout: "", stderr: "" };
      }
      clock += 9_000;
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const adapter = new LocalDeploymentAdapter(
      CONFIG,
      async () => {
        reads += 1;
        return reads === 1
          ? { ok: true, status: 200, body: { commit: OLD_SHA, startedAt: "2026-12-19T16:34:09Z" } }
          : {
              ok: true,
              status: 200,
              body: { commit: LATER_SHA, startedAt: "2026-12-19T17:25:22Z" },
            };
      },
      () => new Date("2026-12-19T17:25:00Z"),
      contains,
      {
        pid: 1,
        checkoutHead: async () => null,
        sleep: async (ms) => {
          clock += ms;
        },
        nowMs: () => clock,
      }
    );

    const { result, identity } = await waitForLatestAndAssess(
      adapter,
      "local",
      {
        notBefore: MERGED_AT,
        expectCommitSha: MERGE_SHA,
        callerOutlivesRestart: true,
        timeoutSeconds: 15,
        pollIntervalSeconds: 5,
      },
      contains
    );

    expect(result).toMatchObject({ status: "SUCCESS", commitHash: LATER_SHA });
    expect(identity.identity).toBe("confirmed");
    // git ran once, with the 10s the wait had left; the verdict reused its answer.
    expect(gitRuns).toEqual([10_000]);
    expect(clock).toBe(14_000);
  });

  test("a platform target's verdict does not ask for containment at all", async () => {
    const asked: string[] = [];
    const { identity } = await waitForLatestAndAssess(
      {
        waitForLatestDeployment: async () => ({
          id: "dep-1",
          status: "SUCCESS",
          commitHash: MERGE_SHA,
          commitMessage: null,
          imageDigest: null,
          createdAt: "2026-12-19T17:25:22Z",
          finishedAt: "2026-12-19T17:26:00Z",
          durationMs: 38_000,
          url: "https://example.invalid",
        }),
      },
      "railway",
      { expectCommitSha: MERGE_SHA },
      async (ancestor) => {
        asked.push(ancestor);
        return true;
      }
    );
    expect(identity.identity).toBe("confirmed");
    expect(asked).toEqual([]);
  });
});
