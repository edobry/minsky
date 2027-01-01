/** One project preference in the same private file as Conductor's pace plans. */
import type { Database } from "bun:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { legacyAreaGroups } from "./area-priority-policy";
import { policySchema, type PriorityPolicy } from "./chat-priorities";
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

export interface PrioritySnapshot {
  readonly token: string;
  readonly state: "empty" | "cleared" | "legacy" | "saved";
  readonly policy: PriorityPolicy;
}

export interface PriorityStore {
  read(project: string): Promise<PrioritySnapshot>;
  save(project: string, expected: string, policy: PriorityPolicy): Promise<PrioritySnapshot | null>;
}

export class GroupedPriorityError extends Error {
  constructor() {
    super("An older client cannot represent a grouped priority policy");
  }
}

export interface AreaOrderStore {
  read(project: string): Promise<AreaOrder>;
  save(project: string, expected: string, order: readonly string[]): Promise<AreaOrder | null>;
}

function currentOrder(project: string, revision = 0, order: string[] = []): AreaOrder {
  return { order, token: `${project}:${revision}` };
}

function rowFor(db: Database, project: string) {
  const row = db
    .query<
      { revision: number; ranking: string },
      [string]
    >(`SELECT revision, ranking FROM ${TABLE} WHERE project = ?`)
    .get(project);
  if (row && (!Number.isSafeInteger(row.revision) || row.revision < 1)) {
    throw new RangeError("Invalid priority revision");
  }
  return row;
}

function policyFor(project: string, input: unknown) {
  const result = policySchema.parse(input);
  if (result.projectId !== project) throw new Error("Priority policy belongs to another project");
  return result;
}

function legacyOrder(project: string, ranking: string) {
  const data: unknown = JSON.parse(ranking);
  if (Array.isArray(data)) return areaOrderSchema.parse(data);
  policyFor(project, data);
  throw new GroupedPriorityError();
}

function replaceRanking(db: Database, project: string, revision: number, value: unknown) {
  if (!Number.isSafeInteger(revision)) throw new RangeError("Priority revision exhausted");
  db.query(
    `INSERT INTO ${TABLE} (project, revision, ranking) VALUES (?, ?, ?)
     ON CONFLICT(project) DO UPDATE SET revision=excluded.revision, ranking=excluded.ranking`
  ).run(project, revision, JSON.stringify(value));
}

export function readAreaOrder(db: Database, project: string): AreaOrder {
  const row = hasTable(db, TABLE) ? rowFor(db, project) : null;
  return row
    ? currentOrder(project, row.revision, legacyOrder(project, row.ranking))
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
    if (row && equal(legacyOrder(project, row.ranking), parsed)) {
      saved = currentOrder(project, revision, parsed);
      return;
    }
    replaceRanking(db, project, revision + 1, parsed);
    saved = currentOrder(project, revision + 1, parsed);
  }).immediate();
  return saved;
}

function snapshot(project: string, row: ReturnType<typeof rowFor>): PrioritySnapshot {
  const token = currentOrder(project, row?.revision).token;
  const value: unknown = row ? JSON.parse(row.ranking) : [];
  if (!Array.isArray(value)) return { token, state: "saved", policy: policyFor(project, value) };
  const order = areaOrderSchema.parse(value);
  return {
    token,
    state: !row ? "empty" : order.length === 0 ? "cleared" : "legacy",
    policy: policyFor(project, {
      version: 2,
      projectId: project,
      ...legacyAreaGroups(order),
      chats: [],
    }),
  };
}

export function readPriorityPolicy(db: Database, project: string): PrioritySnapshot {
  return snapshot(project, hasTable(db, TABLE) ? rowFor(db, project) : null);
}

function comparable(policy: PriorityPolicy) {
  return {
    ...policy,
    groups: policy.groups.map(({ areas, unresolved }) => ({
      areas: [...areas].sort(),
      unresolved: [...unresolved].sort(),
    })),
    excluded: [...policy.excluded].sort(),
    chats: [...policy.chats].sort((a, b) => a.conversation.localeCompare(b.conversation)),
  };
}

/** A flat preference stays usable in an old client. Never synthesize an order within a tie. */
function ranking(policy: PriorityPolicy) {
  if (
    policy.chats.length ||
    policy.excluded.length ||
    policy.groups.some((g) => g.areas.length !== 1 || g.unresolved.length)
  )
    return policy;
  return policy.groups.flatMap((g) => g.areas);
}

export function savePriorityPolicy(
  db: Database,
  project: string,
  expected: string,
  input: PriorityPolicy
): PrioritySnapshot | null {
  const policy = policyFor(project, input);
  let saved: PrioritySnapshot | null = null;
  db.transaction((): void => {
    const row = rowFor(db, project);
    const current = snapshot(project, row);
    if (expected !== current.token) return;
    if (row && equal(comparable(current.policy), comparable(policy))) {
      saved = current;
      return;
    }
    replaceRanking(db, project, (row?.revision ?? 0) + 1, ranking(policy));
    saved = snapshot(project, rowFor(db, project));
  }).immediate();
  return saved;
}

export function areaOrderStore(
  file: PrivateSqliteFile
): AreaOrderStore & { priority: PriorityStore } {
  async function read<T>(empty: () => T, use: (db: Database) => T) {
    if (!(await file.exists())) return empty();
    const db = file.openReadOnly();
    try {
      return use(db);
    } finally {
      db.close(false);
    }
  }

  async function save<T>(use: (db: Database) => T) {
    await file.prepare();
    await file.exists();
    const db = file.open();
    try {
      return use(db);
    } finally {
      db.close(false);
    }
  }

  return {
    read: (project) =>
      read(
        () => currentOrder(project),
        (db) => readAreaOrder(db, project)
      ),
    save: (project, expected, order) => save((db) => saveAreaOrder(db, project, expected, order)),
    priority: {
      read: (project) =>
        read(
          () => snapshot(project, null),
          (db) => readPriorityPolicy(db, project)
        ),
      save: (project, expected, next) =>
        save((db) => savePriorityPolicy(db, project, expected, next)),
    },
  };
}

export function createFileAreaOrderStore(stateDir: string) {
  return areaOrderStore(privateSqliteFile(stateDir, PROMOTION_STORE_FILE_NAME, AREA_ORDER_SCHEMA));
}
