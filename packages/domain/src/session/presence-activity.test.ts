/**
 * Tests for the strict presence-liveness lookup (mt#5591): unavailable signals throw,
 * only a successful empty query yields null.
 */
import { describe, expect, test } from "bun:test";
import { resolveLastPresenceActivityAtMsStrict } from "./presence-activity";

describe("resolveLastPresenceActivityAtMsStrict", () => {
  test("every unavailable state throws instead of reading as idle", async () => {
    await expect(resolveLastPresenceActivityAtMsStrict(null, {})).rejects.toThrow(/unavailable/);
    await expect(resolveLastPresenceActivityAtMsStrict("s", undefined)).rejects.toThrow(
      /no persistence provider/
    );
    await expect(resolveLastPresenceActivityAtMsStrict("s", {})).rejects.toThrow(
      /no persistence provider/
    );
    await expect(
      resolveLastPresenceActivityAtMsStrict("s", { getDatabaseConnection: async () => null })
    ).rejects.toThrow(/no database connection/);
    await expect(
      resolveLastPresenceActivityAtMsStrict("s", {
        getDatabaseConnection: async () => {
          throw new Error("db down");
        },
      })
    ).rejects.toThrow("db down");
  });
});
