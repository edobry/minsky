/**
 * Which callers of `deployment.wait-for-latest` may wait out a local service's
 * self-restart (mt#5382). The answer is passed to the adapter as
 * `callerOutlivesRestart`; the adapter's own tests cover what it does with it.
 */
import { describe, expect, test } from "bun:test";
import { callerOutlivesLocalRestart } from "./deployment";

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
