/**
 * Building blocks for an upsert that skips rows it would not change (mt#5941).
 *
 * `ON CONFLICT DO UPDATE` writes a new version of every conflicting row, also when
 * all values are the same. Two tables that every transcript ingest writes to were
 * rewritten millions of times that way. Both halves of the clause take the same
 * column map, so a column cannot be set without being compared.
 *
 * `turn-writer.ts` has its own guard, because one of its columns is derived.
 */
import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

const excluded = (column: AnyPgColumn): SQL => sql`EXCLUDED.${sql.identifier(column.name)}`;

/** The `set` of an upsert that takes every given column from the incoming row. */
export function setFromExcluded<Key extends string>(
  columns: Record<Key, AnyPgColumn>
): Record<Key, SQL> {
  const entries = Object.entries<AnyPgColumn>(columns).map(([key, column]) => [
    key,
    excluded(column),
  ]);
  return Object.fromEntries(entries) as Record<Key, SQL>;
}

/**
 * The matching `setWhere`: true when the incoming row changes at least one column.
 * `IS DISTINCT FROM`, because `<>` is never true when one side is NULL.
 */
export function anyExcludedDiffers(columns: Record<string, AnyPgColumn>): SQL {
  const clauses = Object.values(columns).map(
    (column) => sql`${column} IS DISTINCT FROM ${excluded(column)}`
  );
  return sql.join(clauses, sql` OR `);
}
