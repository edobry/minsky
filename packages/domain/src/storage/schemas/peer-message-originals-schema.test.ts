import { describe, expect, test } from "bun:test";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { peerMessageOriginalsTable } from "./peer-message-originals-schema";
import { projectsTable } from "./projects-schema";

const archive = getTableConfig(peerMessageOriginalsTable);
const PROJECT = "project_id";
const DELIVERY = "request_id";
const ATTEMPT = "attempt_id";
const ORIGINAL = "original";
const EVIDENCE = "evidence";
const TABLE = "peer_message_originals";
const columns = (fields: ReadonlyArray<{ name: string }>) => fields.map((field) => field.name);

describe("protected delivery archive", () => {
  test("exposes only three UUIDs and the two sealed values, with pending evidence nullable", () => {
    expect(archive.name).toBe(TABLE);
    expect(archive.columns.map((c) => [c.name, c.getSQLType(), c.notNull, c.hasDefault])).toEqual([
      [PROJECT, "uuid", true, false],
      [DELIVERY, "uuid", true, false],
      [ATTEMPT, "uuid", true, false],
      [ORIGINAL, "text", true, false],
      [EVIDENCE, "text", false, false],
    ]);
  });

  test("binds the row only to an existing project and leaves projection tables independent", () => {
    expect(archive.foreignKeys).toHaveLength(1);
    const link = archive.foreignKeys[0]?.reference();
    if (!link) throw new Error("Missing project link");
    expect(columns(link.columns)).toEqual([PROJECT]);
    expect(link.foreignTable).toBe(projectsTable);
    expect(link.foreignColumns).toHaveLength(1);
    expect(link.foreignColumns[0]).toBe(projectsTable.id);
  });

  test("enforces separate project keys and exposes the exact delivery-attempt pair as a target", () => {
    expect(archive.primaryKeys.map((key) => columns(key.columns))).toEqual([[PROJECT, DELIVERY]]);
    const unique = archive.uniqueConstraints.map((key) => columns(key.columns));
    expect(unique).toHaveLength(2);
    expect(unique).toContainEqual([PROJECT, ATTEMPT]);
    // Separate uniqueness alone would let a later link cross two existing pairs.
    expect(unique).toContainEqual([PROJECT, DELIVERY, ATTEMPT]);
  });

  test("applies independent encoding checks to each sealed value without query parameters", () => {
    const dialect = new PgDialect();
    expect(archive.checks).toHaveLength(2);
    for (const column of [ORIGINAL, EVIDENCE]) {
      const constraint = archive.checks.find((entry) => entry.name === `${TABLE}_${column}`);
      if (!constraint) throw new Error("Missing encoding check");
      const query = dialect.sqlToQuery(constraint.value);
      expect(query.params).toHaveLength(0);
      expect(query.sql).toContain(`"${column}"`);
      expect(query.sql).not.toContain(`"${column === ORIGINAL ? EVIDENCE : ORIGINAL}"`);
    }
  });
});
