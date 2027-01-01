/**
 * Tests for the lenient top-level `configurationSchema` (mt#2161, replaces mt#1612).
 *
 * Validates that unknown top-level keys are STRIPPED (not rejected) and that
 * KNOWN_TOP_LEVEL_KEYS correctly identifies them for the loader's warning.
 * Known keys (including the optional `version` marker) are still accepted
 * and validated.
 */

import { describe, test, expect } from "bun:test";
import { configurationSchema, KNOWN_TOP_LEVEL_KEYS } from "./index";

const UNRECOGNIZED_KEYS = "unrecognized_keys";

describe("configurationSchema — lenient top-level mode (mt#2161, replaces mt#1612)", () => {
  test("strips unknown top-level keys without error", () => {
    const result = configurationSchema.safeParse({ foo: "bar" });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect("foo" in result.data).toBe(false);
  });

  test("strips a typo of a real top-level key without error", () => {
    const result = configurationSchema.safeParse({
      persistance: { backend: "postgres" },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect("persistance" in result.data).toBe(false);
  });

  test("KNOWN_TOP_LEVEL_KEYS detects unknown keys for warning", () => {
    const unknownKeys = ["foo", "persistance"].filter((k) => !KNOWN_TOP_LEVEL_KEYS.has(k));
    expect(unknownKeys).toContain("foo");
    expect(unknownKeys).toContain("persistance");
  });

  test("KNOWN_TOP_LEVEL_KEYS includes all schema keys", () => {
    expect(KNOWN_TOP_LEVEL_KEYS.has("persistence")).toBe(true);
    expect(KNOWN_TOP_LEVEL_KEYS.has("github")).toBe(true);
    expect(KNOWN_TOP_LEVEL_KEYS.has("railway")).toBe(true);
  });

  test("accepts the optional `version` top-level key", () => {
    const result = configurationSchema.safeParse({ version: 1 });
    expect(result.success).toBe(true);
  });

  test("accepts an empty config object (all top-level keys optional or have defaults)", () => {
    const result = configurationSchema.safeParse({});
    expect(result.success).toBe(true);
  });
});

describe("configurationSchema — the packs key", () => {
  const PACKS_KEY = "packs";

  test("is a known top-level key, so the loader does not drop it", () => {
    expect(KNOWN_TOP_LEVEL_KEYS.has(PACKS_KEY)).toBe(true);
  });

  test("keeps a list of names as written, also a name that is not a pack", () => {
    const result = configurationSchema.safeParse({ packs: ["core", "made-up-pack"] });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.packs).toEqual(["core", "made-up-pack"]);
  });

  test("a configuration without the key has no packs value", () => {
    const result = configurationSchema.safeParse({});
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.packs).toBeUndefined();
  });

  // The doctor reports a wrong value. A setting that nothing applies must not
  // stop every command from loading the configuration.
  test("a key left empty still loads, and the empty value is kept", () => {
    const result = configurationSchema.safeParse({ packs: null });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.packs).toBeNull();
  });

  test("a single name in place of a list still loads, and the value is kept", () => {
    const result = configurationSchema.safeParse({ packs: "core" });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.packs).toBe("core");
  });
});

describe("configurationSchema — supabase slot (mt#1633)", () => {
  test("accepts supabase.accessToken as a string", () => {
    const result = configurationSchema.safeParse({
      supabase: { accessToken: "sbp_test123" },
    });
    expect(result.success).toBe(true);
  });

  test("accepts an empty supabase block (accessToken is optional)", () => {
    const result = configurationSchema.safeParse({ supabase: {} });
    expect(result.success).toBe(true);
  });

  test("rejects unknown nested keys under supabase (nested strict)", () => {
    const result = configurationSchema.safeParse({
      supabase: { unknownKey: "x" },
    });

    expect(result.success).toBe(false);
    if (result.success) return;

    const unrecognizedIssues = result.error.issues.filter(
      (issue) => issue.code === UNRECOGNIZED_KEYS
    );
    const allUnrecognizedKeys = unrecognizedIssues.flatMap((issue) =>
      "keys" in issue && Array.isArray(issue.keys) ? issue.keys : []
    );
    expect(allUnrecognizedKeys).toContain("unknownKey");
  });

  test("rejects accessToken typos (e.g., `accesToken`) at the nested level", () => {
    const result = configurationSchema.safeParse({
      supabase: { accesToken: "sbp_test456" },
    });
    expect(result.success).toBe(false);
  });
});

describe("configurationSchema — tailscale slot", () => {
  test("is a known top-level key and keeps oauthClientSecret", () => {
    const tailscale = { oauthClientSecret: "made-up" };
    const result = configurationSchema.safeParse({ tailscale });

    expect(KNOWN_TOP_LEVEL_KEYS.has("tailscale")).toBe(true);
    expect(result.data?.tailscale).toEqual(tailscale);
  });

  test("refuses a misspelled key without repeating its value", () => {
    const result = configurationSchema.safeParse({
      tailscale: { oauthClientSecrt: "made-up-value" },
    });

    expect(result.success).toBe(false);
    expect(result.error?.message).not.toContain("made-up-value");
  });
});

describe("configurationSchema — claudeCloud slot", () => {
  test("is a top-level key of its own, so older code drops it instead of refusing", () => {
    const claudeCloud = {
      workerTag: "tag:made-up",
      enrollment: { enabled: true, actorCheck: "log" as const },
    };
    const result = configurationSchema.safeParse({ claudeCloud });

    expect(KNOWN_TOP_LEVEL_KEYS.has("claudeCloud")).toBe(true);
    expect(result.data?.claudeCloud).toEqual(claudeCloud);
  });

  test("refuses a misspelled key inside it", () => {
    const claudeCloud = { workerTga: "tag:made-up" };
    expect(configurationSchema.safeParse({ claudeCloud }).success).toBe(false);
  });

  // mt#7061: nothing reads `enrollment` any more, and a Mac's configuration may still have it.
  // Until then an unknown name inside it was refused; now whatever it holds loads.
  test("loads settings that still have the removed enrollment key, whatever it holds", () => {
    for (const enrollment of [{ enabled: true }, { enabled: true, madeUp: 1 }, "anything"]) {
      expect(configurationSchema.safeParse({ claudeCloud: { enrollment } }).success).toBe(true);
    }
  });
});
