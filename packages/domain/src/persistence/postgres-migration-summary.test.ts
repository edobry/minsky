import { describe, expect, test } from "bun:test";
import { formatMigrationSummary } from "./postgres-migration-operations";

describe("formatMigrationSummary (mt#3509)", () => {
  test("a fresh database says how many came from the snapshot and how many ran", () => {
    expect(formatMigrationSummary({ fromSnapshot: 116, ran: 12, ms: 45 })).toBe(
      "Applied 12 migration(s) in 45ms. 116 more came from the bootstrap snapshot and were not run."
    );
  });

  test("a snapshot that covers the whole journal reports that none ran", () => {
    expect(formatMigrationSummary({ fromSnapshot: 128, ran: 0, ms: 3 })).toBe(
      "Applied 0 migration(s) in 3ms. 128 more came from the bootstrap snapshot and were not run."
    );
  });

  test("an existing database reports only what ran", () => {
    expect(formatMigrationSummary({ fromSnapshot: 0, ran: 1, ms: 9 })).toBe(
      "Applied 1 migration(s) in 9ms"
    );
  });
});
