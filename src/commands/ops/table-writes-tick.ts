/**
 * `minsky-ops` job `table-writes` (mt#5950): once a day, names the tables whose rows are
 * written again and again while hardly any are added.
 *
 * It reads one Postgres statistics view and keeps the last reading beside the daemon's state
 * file, with the name of the database it came from (mt#6136). In dry-run a finding is a warning in the log. Live, it also becomes a task,
 * unless one is open already. Every completed check logs its outcome.
 *
 * Registered in `start-command.ts`, documented in `./README.md`.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { isSqlCapable } from "@minsky/domain/persistence/types";
import { describePersistenceUnavailability } from "@minsky/domain/persistence/unconfigured-provider";
import {
  compareIndexStats,
  compareReadings,
  parseReading,
  readTableWrites,
  rewrittenTablesTask,
  TABLE_WRITES_TAG,
  type TableWriteReading,
} from "@minsky/domain/storage/table-writes";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import { log } from "@minsky/shared/logger";
import { getMinskyStateDir } from "@minsky/shared/paths";

/** A reading and the database it came from. Readings stored before mt#6136 name none. */
export type StoredReading = TableWriteReading & { database?: string };

export interface TableWritesDeps {
  info(message: string, fields: Record<string, unknown>): void;
  read(): Promise<StoredReading>;
  /** The reading of the last run, as text. Null when there is none. */
  load(): string | null;
  /** When set, refuse to overwrite a file from before the custom suffix was reserved. */
  readingPath?: string;
  save(text: string): void;
  tasks: Pick<TaskServiceInterface, "listTasks" | "createTaskFromTitleAndSpec">;
}

export type TableWritesOutcome =
  | "first-reading"
  | "restarted"
  | "too-early"
  | "nothing-found"
  | "found"
  | "already-open"
  | "filed";

export async function checkTableWrites(
  deps: TableWritesDeps,
  execute: boolean
): Promise<TableWritesOutcome> {
  const reading = await deps.read();
  if (Object.keys(reading.tables).length === 0) {
    throw new Error("table_writes: Postgres listed no tables, so there is nothing to compare");
  }

  const stored = deps.load();
  const before = stored === null ? null : parseReading(stored);
  const from =
    before && stored !== null ? (JSON.parse(stored) as StoredReading).database : undefined;
  const switched = from !== undefined && from !== reading.database;
  // Missing outer IDs are not evidence of an index source change. Reject a
  // baseline if either known table source contradicts its nested database ID.
  const prior = before?.indexStats;
  const retained =
    prior &&
    (from === undefined || from === prior.database) &&
    (reading.database === undefined || reading.database === prior.database)
      ? prior
      : undefined;
  const supplied = reading.indexStats;
  const mismatch =
    supplied && reading.database !== undefined && supplied.database !== reading.database;
  const indexes = supplied && !mismatch ? compareIndexStats(retained, supplied) : undefined;
  const diagnostics = mismatch
    ? { indexes: { compared: 0, noScans: 0, unavailable: true } }
    : indexes
      ? { indexes: indexes.report }
      : {};
  const indexStats = supplied ? indexes?.snapshot : retained;
  const keep = (base: StoredReading = reading) =>
    deps.save(`${JSON.stringify({ ...base, indexStats })}\n`);
  const finish = (outcome: TableWritesOutcome, figures: Record<string, unknown> = {}) => {
    const event = "table_writes.tick_finished";
    deps.info(event, { event, outcome, execute, ...figures, ...diagnostics });
    return outcome;
  };

  if (!before) {
    if (stored !== null && deps.readingPath) {
      throw new Error(`Refusing to replace an unrecognized file at ${deps.readingPath}`);
    }
    keep();
    return finish("first-reading");
  }

  // The counters of two databases have nothing to do with each other: start again.
  const comparison = switched
    ? ({ status: "restarted" } as const)
    : compareReadings(before, reading);
  if (comparison.status === "too-early") {
    // Index and table windows may close on different ticks.
    if (supplied) keep({ ...before, database: from });
    return finish("too-early", { hours: comparison.hours });
  }
  if (comparison.status === "restarted") {
    keep();
    return finish("restarted");
  }

  const { rewritten, hours, tables, highest } = comparison;
  const figures = { hours, tables, highest };
  if (rewritten.length === 0) {
    keep();
    return finish("nothing-found", figures);
  }
  log.warn("table_writes.rewritten_tables", {
    event: "table_writes.rewritten_tables",
    hours: Math.round(hours),
    rewritten,
  });

  let outcome: TableWritesOutcome = "found";
  if (execute) {
    // Finished and closed tasks are left out of the list by default.
    const open = await deps.tasks.listTasks({ tags: [TABLE_WRITES_TAG] });
    outcome = open.length > 0 ? "already-open" : "filed";
    if (outcome === "filed") {
      const { title, spec } = rewrittenTablesTask(rewritten);
      await deps.tasks.createTaskFromTitleAndSpec(title, spec, {
        status: "TODO",
        tags: [TABLE_WRITES_TAG, "database"],
        origin: "automated",
      });
    }
  }
  // Last, so that a task that could not be filed is tried again with the same figures.
  keep();
  return finish(outcome, figures);
}

const SUPERVISED_READING = "ops-table-writes.json";
const CUSTOM_SUFFIX = ".table-writes.json";

/** Reserve both forms even on case-insensitive filesystems. */
export function isTableWritesReadingPath(path: string): boolean {
  const name = basename(path).toLowerCase();
  return name === SUPERVISED_READING || name.endsWith(CUSTOM_SUFFIX);
}

/** Keep the supervised Mac and cluster readings. Custom daemons each own a separate file. */
export function readingFile(stateFile: string | null): string {
  if (!stateFile) return join(getMinskyStateDir(), SUPERVISED_READING);
  if (stateFile === "/state/ops/loops.json") return join(dirname(stateFile), SUPERVISED_READING);
  return `${stateFile}${CUSTOM_SUFFIX}`;
}

/** Which server cluster and which database in it. A restore into a new one changes this. */
async function databaseName(db: Pick<PostgresJsDatabase, "execute">): Promise<string> {
  const rows = await db.execute<{ database: string }>(sql`
    select system_identifier || '/' ||
      (select oid from pg_database where datname = current_database()) as database
    from pg_control_system()
  `);
  const [row] = Array.from(rows);
  if (!row) throw new Error("table_writes: Postgres did not say which database this is");
  return row.database;
}

function loadFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8").toString();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function saveFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const partial = `${path}.${crypto.randomUUID()}.tmp`;
  // A custom path may already have a sibling with this name. Never truncate it.
  writeFileSync(partial, text, { flag: "wx" });
  renameSync(partial, path);
}

export async function tableWritesOpsTick(
  container: AppContainerInterface,
  execute: boolean,
  stateFile: string | null
): Promise<void> {
  const persistence = container.get("persistence");
  const db = isSqlCapable(persistence) ? await persistence.getDatabaseConnection() : null;
  if (!db) {
    throw new Error(`table_writes: ${describePersistenceUnavailability(persistence)}`);
  }
  const path = readingFile(stateFile);
  await checkTableWrites(
    {
      info: (message, fields) => log.info(message, fields),
      read: async () => ({
        ...(await readTableWrites(db, new Date())),
        database: await databaseName(db),
      }),
      readingPath: path.endsWith(CUSTOM_SUFFIX) ? path : undefined,
      load: () => loadFile(path),
      save: (text) => saveFile(path, text),
      tasks: container.get("taskService"),
    },
    execute
  );
}
