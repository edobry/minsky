/**
 * mt#5945: the list of places that store chat text, checked against the Drizzle schema.
 *
 * Fails when somebody adds a table, or a column that can hold words to a chat table.
 * To fix it, decide in `stored-chat-places.ts` whether it holds words of a chat.
 */
import { describe, expect, test } from "bun:test";
import { is } from "drizzle-orm";
import { getTableConfig, PgEnumColumn, PgTable } from "drizzle-orm/pg-core";
import { detectorDismissalsTable } from "@minsky/domain/detectors/dismissal-store";
import { auditPlaces, CHAT_TABLES, type StoredColumn } from "./stored-chat-places";

const SCHEMAS = `${import.meta.dir}/../packages/domain/src/storage/schemas`;
const files = [...new Bun.Glob("*.ts").scanSync(SCHEMAS)].filter((f) => !f.endsWith(".test.ts"));
const modules: unknown[] = files.map((file) => require(`${SCHEMAS}/${file}`));

const columns: StoredColumn[] = modules
  .flatMap((exports) => Object.values(Object(exports)))
  .concat(detectorDismissalsTable)
  .filter((value): value is PgTable => is(value, PgTable))
  .flatMap((table) => {
    const { name, columns: found } = getTableConfig(table);
    return found
      .filter((column) => !is(column, PgEnumColumn))
      .map((column) => ({ table: name, column: column.name, type: column.getSQLType() }));
  });

const TURNS = "agent_transcript_turns";

describe("the list of places that store chat text", () => {
  test("covers the Drizzle schema, and names nothing that is not in it", () => {
    expect(new Set(columns.map(({ table }) => table)).size).toBeGreaterThan(50);
    expect(auditPlaces(columns)).toEqual({ unknown: [], absent: [] });
  });

  test("no column is both cleaned and left alone", () => {
    for (const { clean, leave } of Object.values(CHAT_TABLES)) {
      expect(Object.keys(clean?.columns ?? {}).filter((column) => column in leave)).toEqual([]);
    }
  });

  test("reports a new column that can hold words, in a chat table only", () => {
    const added = (table: string, type: string) =>
      auditPlaces([...columns, { table, column: "added", type }]).unknown;
    for (const type of ["text", "jsonb", "text[]", "varchar(255)", "a_type_nobody_knows"]) {
      expect(added(TURNS, type)).toEqual([`${TURNS}.added`]);
    }
    for (const type of ["integer", "boolean", "uuid", "timestamp with time zone"]) {
      expect(added(TURNS, type)).toEqual([]);
    }
    expect(added("asks", "text")).toEqual([]);
  });

  test("leaves sealed deliveries alone and still reports any new text column", () => {
    const table = "peer_message_originals";
    const archive = CHAT_TABLES[table];
    expect(archive?.clean).toBeUndefined();
    expect(Object.keys(archive?.leave ?? {}).sort()).toEqual(["evidence", "original"]);
    const added = { table, column: "added", type: "text" };
    expect(auditPlaces([...columns, added]).unknown).toEqual([`${table}.added`]);
  });

  test("reports a new table that can hold words", () => {
    const added = (type: string) =>
      auditPlaces([...columns, { table: "new_chats", column: "added", type }]).unknown;
    expect(added("text")).toEqual(["new_chats"]);
    expect(added("integer")).toEqual([]);
  });

  test("reports a listed column that the database does not have", () => {
    const without = columns.filter(
      ({ table, column }) => table !== TURNS || column !== "user_text"
    );
    expect(auditPlaces(without)).toEqual({ unknown: [], absent: [`${TURNS}.user_text`] });
  });
});
