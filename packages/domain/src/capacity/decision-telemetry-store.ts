/**
 * Private local store and opt-in switch for decision telemetry (mt#5644).
 *
 * Events go to their own table, `decision_telemetry_event`, in the same private owner-only SQLite
 * file the dispatch ledger uses (directory 0700, file 0600), so the ledger's table and history are
 * untouched. Opt-in is explicit and local:
 *
 * - a marker file `decision-telemetry.enabled` in the private state dir (persistent; created and
 *   removed by `scripts/decision-telemetry.ts --enable` / `--disable`, which never delete data), or
 * - `MINSKY_DECISION_TELEMETRY=1` for one process. `MINSKY_DECISION_TELEMETRY=0` forces it off.
 *
 * The store is bounded: past `maxEvents` an append is refused rather than pruned.
 */
import { Database } from "bun:sqlite";
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import {
  eventKey,
  telemetryEventSchema,
  type Observation,
  type TelemetryEvent,
} from "./decision-telemetry";
import { defaultCapacityStateDir, ensurePrivateDir, ensurePrivateFile } from "./live";
import { LEDGER_FILE_NAME } from "./dispatch-ledger-recorder";

export const TELEMETRY_ENV = "MINSKY_DECISION_TELEMETRY";
export const TELEMETRY_MARKER_FILE = "decision-telemetry.enabled";
export const DEFAULT_MAX_TELEMETRY_EVENTS = 20_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS decision_telemetry_event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL
) STRICT`;

export type AppendResult =
  | { readonly status: "recorded"; readonly attempt: number | null }
  | { readonly status: "duplicate"; readonly attempt: number | null }
  | { readonly status: "refused"; readonly reason: "unknown-decision" | "store-full" };

/** What the recommendation command writes to; the SQLite store below is the live implementation. */
export interface TelemetrySink {
  /** Observations get their attempt number stamped here, inside the write transaction. */
  append(event: TelemetryEvent): AppendResult;
  all(): readonly TelemetryEvent[];
  close(): void;
}

export class SqliteTelemetryStore implements TelemetrySink {
  constructor(
    private readonly db: Database,
    private readonly maxEvents = DEFAULT_MAX_TELEMETRY_EVENTS,
    private readonly onClose: () => void = () => {}
  ) {
    db.run("PRAGMA busy_timeout = 20");
    db.run(SCHEMA);
  }

  append(event: TelemetryEvent): AppendResult {
    const key = eventKey(event);
    let result: AppendResult = { status: "duplicate", attempt: null };
    this.db
      .transaction(() => {
        const existing = this.db
          .query<
            { body: string },
            [string]
          >("SELECT body FROM decision_telemetry_event WHERE key = ?")
          .get(key);
        if (existing) {
          const prior = JSON.parse(existing.body) as TelemetryEvent;
          result = {
            status: "duplicate",
            attempt: prior.kind === "observation" ? prior.attempt : null,
          };
          return;
        }
        const known = this.all().filter((e) => e.decisionId === event.decisionId);
        if (event.kind !== "observation" && known.length === 0) {
          result = { status: "refused", reason: "unknown-decision" };
          return;
        }
        const count = this.db
          .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM decision_telemetry_event")
          .get();
        if ((count?.n ?? 0) >= this.maxEvents) {
          result = { status: "refused", reason: "store-full" };
          return;
        }
        const stamped: TelemetryEvent =
          event.kind === "observation"
            ? { ...event, attempt: known.filter((e) => e.kind === "observation").length + 1 }
            : event;
        this.db
          .query("INSERT INTO decision_telemetry_event (key, body) VALUES (?, ?)")
          .run(key, JSON.stringify(stamped));
        result = {
          status: "recorded",
          attempt: stamped.kind === "observation" ? stamped.attempt : null,
        };
      })
      .immediate();
    return result;
  }

  /** Rows that no longer parse against the current schema are skipped, never repaired or deleted. */
  all(): readonly TelemetryEvent[] {
    const out: TelemetryEvent[] = [];
    for (const row of this.db
      .query<{ body: string }, []>("SELECT body FROM decision_telemetry_event ORDER BY seq")
      .all()) {
      try {
        const parsed = telemetryEventSchema.safeParse(JSON.parse(row.body));
        if (parsed.success) out.push(parsed.data);
      } catch {
        // intentional-swallow: an unreadable stored row is left in place and omitted from reads
      }
    }
    return out;
  }

  close(): void {
    this.db.close();
    this.onClose();
  }
}

const markerPath = (stateDir: string) => join(stateDir, TELEMETRY_MARKER_FILE);

/** Env wins in both directions; otherwise the persistent marker decides. */
export async function isTelemetryEnabled(
  env: Readonly<Record<string, string | undefined>>,
  stateDir: string = defaultCapacityStateDir()
): Promise<boolean> {
  if (env[TELEMETRY_ENV] === "0") return false;
  if (env[TELEMETRY_ENV] === "1") return true;
  try {
    const stat = await fsp.lstat(markerPath(stateDir));
    return stat.isFile();
  } catch {
    // intentional-swallow: no readable marker means telemetry was never enabled here
    return false;
  }
}

/** Persists the opt-in for this machine. Existing data is never touched. */
export async function setTelemetryEnabled(
  enabled: boolean,
  stateDir: string = defaultCapacityStateDir()
): Promise<void> {
  if (enabled) {
    await ensurePrivateDir(stateDir);
    await ensurePrivateFile(markerPath(stateDir));
    return;
  }
  await fsp.rm(markerPath(stateDir), { force: true });
}

export interface OpenTelemetryOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stateDir?: string;
  readonly maxEvents?: number;
}

/** Returns null unless opted in. A failure to open is the caller's to isolate. */
export async function openDecisionTelemetry(
  options: OpenTelemetryOptions = {}
): Promise<SqliteTelemetryStore | null> {
  const dir = options.stateDir ?? defaultCapacityStateDir();
  if (!(await isTelemetryEnabled(options.env ?? process.env, dir))) return null;
  const path = join(dir, LEDGER_FILE_NAME);
  await ensurePrivateDir(dir);
  await ensurePrivateFile(path);
  return new SqliteTelemetryStore(new Database(path), options.maxEvents);
}

/**
 * Reads stored events without creating anything: a missing file or table is an empty history.
 * Works whether or not telemetry is currently enabled, so disabling never hides collected data.
 */
export async function readDecisionTelemetry(
  stateDir: string = defaultCapacityStateDir()
): Promise<readonly TelemetryEvent[]> {
  const path = join(stateDir, LEDGER_FILE_NAME);
  try {
    await fsp.access(path);
  } catch {
    // intentional-swallow: no ledger file yet means no telemetry was ever recorded
    return [];
  }
  const db = new Database(path, { readonly: true });
  try {
    const table = db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'decision_telemetry_event'"
      )
      .get();
    if (!table) return [];
    return new SqliteTelemetryStore(db).all();
  } finally {
    db.close();
  }
}

export type { Observation };
