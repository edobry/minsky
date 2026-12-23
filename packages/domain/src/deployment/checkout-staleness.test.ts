/**
 * Tests for "is the running service behind its checkout" (mt#5483), on fake
 * git answers: no repository, no process.
 */
import { describe, expect, test } from "bun:test";
import { assessCheckoutStaleness, type CheckoutStalenessInput } from "./checkout-staleness";

const MCP_SOURCE_FILE = "src/mcp/server.ts";
const RUNNING = "d3d368d81c11b0c25a9b71e8215428574ce24d3f";
const HEAD = "1057e11bff4e18b224f2d272c9e8e0daaf2b189e";

function input(over: Partial<CheckoutStalenessInput> = {}): CheckoutStalenessInput {
  return {
    service: "minsky-mcp",
    runningCommit: RUNNING,
    checkoutHead: HEAD,
    contains: async () => false,
    changedFiles: async () => [],
    ...over,
  };
}

describe("assessCheckoutStaleness", () => {
  test("running commit equals HEAD: current, and git is not asked", async () => {
    let asked = 0;
    const result = await assessCheckoutStaleness(
      input({
        checkoutHead: RUNNING,
        contains: async () => {
          asked++;
          return false;
        },
        changedFiles: async () => {
          asked++;
          return [MCP_SOURCE_FILE];
        },
      })
    );
    expect(result).toEqual({ state: "current" });
    expect(asked).toBe(0);
  });

  test("an abbreviated running commit matches the full HEAD", async () => {
    const result = await assessCheckoutStaleness(input({ runningCommit: HEAD.slice(0, 9) }));
    expect(result).toEqual({ state: "current" });
  });

  test("older than HEAD with only docs commits in between: not behind", async () => {
    const result = await assessCheckoutStaleness(
      input({ changedFiles: async () => ["docs/architecture/cockpit.md", "README.md"] })
    );
    expect(result).toEqual({ state: "current" });
  });

  test("older than a commit touching the service's deploy surface: behind, naming the files", async () => {
    const result = await assessCheckoutStaleness(
      input({ changedFiles: async () => ["docs/notes.md", MCP_SOURCE_FILE] })
    );
    expect(result).toEqual({ state: "behind", files: [MCP_SOURCE_FILE] });
  });

  test("a change to another service's surface does not put this one behind", async () => {
    const files = ["services/reviewer/src/server.ts"];
    expect(await assessCheckoutStaleness(input({ changedFiles: async () => files }))).toEqual({
      state: "current",
    });
    expect(
      await assessCheckoutStaleness(input({ service: "reviewer", changedFiles: async () => files }))
    ).toEqual({ state: "behind", files });
  });

  test("a running commit that already contains HEAD is current without a diff", async () => {
    let diffed = false;
    const asked: string[][] = [];
    const result = await assessCheckoutStaleness(
      input({
        contains: async (ancestor, descendant) => {
          asked.push([ancestor, descendant]);
          return true;
        },
        changedFiles: async () => {
          diffed = true;
          return [MCP_SOURCE_FILE];
        },
      })
    );
    expect(result).toEqual({ state: "current" });
    expect(asked).toEqual([[HEAD, RUNNING]]);
    expect(diffed).toBe(false);
  });

  test("unknown when the service reports no commit, HEAD is unreadable, or git cannot diff", async () => {
    expect((await assessCheckoutStaleness(input({ runningCommit: null }))).state).toBe("unknown");
    expect((await assessCheckoutStaleness(input({ checkoutHead: null }))).state).toBe("unknown");
    expect((await assessCheckoutStaleness(input({ changedFiles: async () => null }))).state).toBe(
      "unknown"
    );
  });
});
