/**
 * SQLite `LedgerStore` for the dispatch ledger (mt#5584). I/O edge: the caller
 * opens the `Database` (a private 0600 file in production, `:memory:` in
 * tests). Stores only the validated event JSON, keyed for idempotent replay.
 * Bounded: past `maxEvents` an append is refused rather than pruned, so
 * history is never silently dropped.
 */
import type { Database } from "bun:sqlite";
import type { EventBuilder, LedgerEvent, LedgerStore } from "./dispatch-ledger";

export const DEFAULT_MAX_LEDGER_EVENTS = 50_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS dispatch_ledger_event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL
) STRICT`;

export class SqliteLedgerStore implements LedgerStore {
  constructor(
    private readonly db: Database,
    private readonly maxEvents = DEFAULT_MAX_LEDGER_EVENTS
  ) {
    db.run("PRAGMA busy_timeout = 20");
    db.run(SCHEMA);
  }

  append(key: string, build: EventBuilder): boolean {
    let stored = false;
    this.db
      .transaction(() => {
        // Stamp, guard and insert share one IMMEDIATE transaction, so concurrent writers serialize.
        const event = build(this.all());
        if (event === "skip") return;
        const exists = this.db.query("SELECT 1 FROM dispatch_ledger_event WHERE key = ?").get(key);
        if (exists) return;
        const count = this.db
          .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM dispatch_ledger_event")
          .get();
        if ((count?.n ?? 0) >= this.maxEvents) throw new Error("ledger-full");
        this.db
          .query("INSERT INTO dispatch_ledger_event (key, body) VALUES (?, ?)")
          .run(key, JSON.stringify(event));
        stored = true;
      })
      .immediate();
    return stored;
  }

  all(): readonly LedgerEvent[] {
    return this.db
      .query<{ body: string }, []>("SELECT body FROM dispatch_ledger_event ORDER BY seq")
      .all()
      .map((r) => JSON.parse(r.body) as LedgerEvent);
  }
}
