/**
 * SQLite `WorkerEventStore` for worker lifecycle intervals (mt#5631). A separate table in a
 * separate private file from the decision telemetry (`sqlite-ledger-store.ts`), so the two
 * event families never share a schema or a write transaction. Bounded like its sibling:
 * past `maxEvents` an append is refused, never pruned.
 */
import type { Database } from "bun:sqlite";
import {
  WorkerIntervalError,
  type WorkerEvent,
  type WorkerEventBuilder,
  type WorkerEventStore,
} from "./worker-intervals";

export const DEFAULT_MAX_WORKER_EVENTS = 50_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS worker_interval_event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL
) STRICT`;

export class SqliteWorkerEventStore implements WorkerEventStore {
  constructor(
    private readonly db: Database,
    private readonly maxEvents = DEFAULT_MAX_WORKER_EVENTS
  ) {
    db.run("PRAGMA busy_timeout = 20");
    db.run(SCHEMA);
  }

  append(key: string, build: WorkerEventBuilder): boolean {
    let stored = false;
    this.db
      .transaction(() => {
        const event = build(this.all());
        if (event === "skip") return;
        if (this.db.query("SELECT 1 FROM worker_interval_event WHERE key = ?").get(key)) return;
        const count = this.db
          .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM worker_interval_event")
          .get();
        if ((count?.n ?? 0) >= this.maxEvents) throw new WorkerIntervalError("ledger-full");
        this.db
          .query("INSERT INTO worker_interval_event (key, body) VALUES (?, ?)")
          .run(key, JSON.stringify(event));
        stored = true;
      })
      .immediate();
    return stored;
  }

  all(): readonly WorkerEvent[] {
    return this.db
      .query<{ body: string }, []>("SELECT body FROM worker_interval_event ORDER BY seq")
      .all()
      .map((r) => JSON.parse(r.body) as WorkerEvent);
  }
}
