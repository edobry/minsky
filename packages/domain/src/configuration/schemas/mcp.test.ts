/**
 * Tests for the `mcp.entityLinks` configuration keys.
 *
 * The keys hold the origins a tool result's `link` field is built on. They are a
 * convenience, so no value of them may fail configuration load: an unusable base is
 * handled where the link is built (it yields no link).
 */
import { describe, test, expect } from "bun:test";
import { configurationSchema } from "./index";
import { mcpConfigSchema } from "./mcp";

describe("mcp.entityLinks", () => {
  test("both origins are optional and round-trip when set", () => {
    const parsed = mcpConfigSchema.parse({
      entityLinks: {
        cockpitUrl: "http://my-node.tail1234.ts.net:3737",
        bridgeUrl: "https://mcp.example.com",
      },
    });
    expect(parsed?.entityLinks).toEqual({
      cockpitUrl: "http://my-node.tail1234.ts.net:3737",
      bridgeUrl: "https://mcp.example.com",
    });
    expect(mcpConfigSchema.parse({})?.entityLinks).toBeUndefined();
    expect(mcpConfigSchema.parse({ entityLinks: {} })?.entityLinks).toEqual({});
  });

  // An empty or malformed base is an unusable base, not a broken configuration.
  test("an empty or malformed origin loads; it does not fail configuration", () => {
    for (const value of ["", "   ", "not a url", "ftp://host.example"]) {
      const result = configurationSchema.safeParse({
        mcp: { entityLinks: { cockpitUrl: value, bridgeUrl: value } },
      });
      expect(result.success).toBe(true);
      if (!result.success) continue;
      expect(result.data.mcp?.entityLinks).toEqual({ cockpitUrl: value, bridgeUrl: value });
    }
  });

  // Why the keys live under `mcp`: a machine-scope key set in user config is read by
  // every checkout on the machine, including ones that predate the key. Under `mcp`
  // such a checkout drops a key it does not know; under the strict `cockpit` section
  // it would fail to load.
  test("an unknown key under `mcp` is dropped, while one under `cockpit` is rejected", () => {
    const underMcp = configurationSchema.safeParse({ mcp: { notAKeyYet: { a: 1 } } });
    expect(underMcp.success).toBe(true);
    if (underMcp.success) {
      expect("notAKeyYet" in (underMcp.data.mcp ?? {})).toBe(false);
    }
    expect(configurationSchema.safeParse({ cockpit: { notAKeyYet: "x" } }).success).toBe(false);
  });
});
