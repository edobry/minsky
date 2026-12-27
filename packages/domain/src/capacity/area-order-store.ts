/** One project preference in the same private file as Conductor's pace plans. */
import type { Database } from "bun:sqlite";
import { areaOrderSchema, type AreaOrder } from "./area-priorities";
import { hasTable, privateSqliteFile, type PrivateSqliteFile } from "./private-sqlite-file";
import { PROMOTION_STORE_FILE_NAME } from "./promotion-store";

const TABLE = "area_order_v1";
export const AREA_ORDER_SCHEMA = `
  CREATE TABLE IF NOT EXISTS ${TABLE} (
    project TEXT PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (revision > 0),
    ranking TEXT NOT NULL
  ) STRICT`;

export interface AreaOrderStore {
  read(project: string): Promise<AreaOrder>;
  save(project: string, expected: string, order: readonly string[]): Promise<AreaOrder | null>;
}

function currentOrder(project: string, revision = 0, order: string[] = []): AreaOrder {
  return { order, token: `${project}:${revision}` };
}

function rowFor(db: Database, project: string) {
  return db
    .query<
      { revision: number; ranking: string },
      [string]
    >(`SELECT revision, ranking FROM ${TABLE} WHERE project = ?`)
    .get(project);
}

export function readAreaOrder(db: Database, project: string): AreaOrder {
  const row = hasTable(db, TABLE) ? rowFor(db, project) : null;
  return row
    ? currentOrder(project, row.revision, areaOrderSchema.parse(JSON.parse(row.ranking)))
    : currentOrder(project);
}

/** Return null on a stale edit. Comparing only the order misses clear-and-recreate races. */
export function saveAreaOrder(
  db: Database,
  project: string,
  expected: string,
  order: readonly string[]
): AreaOrder | null {
  const parsed = areaOrderSchema.parse(order);
  let saved: AreaOrder | null = null;
  db.transaction((): void => {
    const row = rowFor(db, project);
    const revision = row?.revision ?? 0;
    if (expected !== currentOrder(project, revision).token) return;
    if (row) areaOrderSchema.parse(JSON.parse(row.ranking));
    db.query(
      `INSERT INTO ${TABLE} (project, revision, ranking) VALUES (?, ?, ?)
       ON CONFLICT(project) DO UPDATE SET revision=excluded.revision, ranking=excluded.ranking`
    ).run(project, revision + 1, JSON.stringify(parsed));
    saved = currentOrder(project, revision + 1, parsed);
  }).immediate();
  return saved;
}

export function areaOrderStore(file: PrivateSqliteFile): AreaOrderStore {
  return {
    async read(project) {
      if (!(await file.exists())) return currentOrder(project);
      const db = file.openReadOnly();
      try {
        return readAreaOrder(db, project);
      } finally {
        db.close(false);
      }
    },
    async save(project, expected, order) {
      await file.prepare();
      await file.exists();
      const db = file.open();
      try {
        return saveAreaOrder(db, project, expected, order);
      } finally {
        db.close(false);
      }
    },
  };
}

export function createFileAreaOrderStore(stateDir: string): AreaOrderStore {
  return areaOrderStore(privateSqliteFile(stateDir, PROMOTION_STORE_FILE_NAME, AREA_ORDER_SCHEMA));
}
