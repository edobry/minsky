/**
 * Private local store and opt-in switch for decision telemetry (mt#5644).
 *
 * Events go to their own table, `decision_telemetry_event`, in the same private owner-only SQLite
 * file the dispatch ledger uses (directory 0700, file 0600), so the ledger's table and history are
 * untouched. Everything here is synchronous so a CLI can persist on process exit. Opt-in is
 * explicit and local:
 *
 * - a marker file `decision-telemetry.enabled` in the private state dir (persistent; created and
 *   removed by `scripts/decision-telemetry.ts --enable` / `--disable`, which never delete data), or
 * - `MINSKY_DECISION_TELEMETRY=1` for one process. `MINSKY_DECISION_TELEMETRY=0` forces it off.
 *
 * The store is bounded: past `maxEvents` an append is refused rather than pruned.
 */
import { Database } from "bun:sqlite";
import { constants, promises as fsp } from "node:fs";
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_ATTEMPTS_PER_DECISION,
  eventKey,
  telemetryEventSchema,
  type TelemetryEvent,
} from "./decision-telemetry";
import { defaultCapacityStateDir } from "./live";
import { LEDGER_FILE_NAME } from "./dispatch-ledger-recorder";

export const TELEMETRY_ENV = "MINSKY_DECISION_TELEMETRY";
export const TELEMETRY_MARKER_FILE = "decision-telemetry.enabled";
export const DEFAULT_MAX_TELEMETRY_EVENTS = 20_000;

const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS decision_telemetry_event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL,
  decision_id TEXT,
  kind TEXT
) STRICT`;

export type AppendRefusal =
  | "unknown-decision"
  | "store-full"
  | "attempt-limit"
  | "invalid-wait-transition";

export type AppendResult =
  | { readonly status: "recorded"; readonly attempt: number | null }
  | { readonly status: "duplicate"; readonly attempt: number | null }
  | { readonly status: "refused"; readonly reason: AppendRefusal };

export interface AppendOptions {
  /** The caller named an existing decision; refuse unless it was recorded. */
  readonly continues?: boolean;
}

/** What the recommendation command writes to; the SQLite store below is the live implementation. */
export interface TelemetrySink {
  /** Validates the event, stamps an observation's attempt number inside the write transaction. */
  append(event: TelemetryEvent, options?: AppendOptions): AppendResult;
  all(): readonly TelemetryEvent[];
  close(): void;
}

function parseBody(body: string): TelemetryEvent | null {
  try {
    const parsed = telemetryEventSchema.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data : null;
  } catch {
    // intentional-swallow: an unreadable stored row is left in place and omitted from reads
    return null;
  }
}

export class SqliteTelemetryStore implements TelemetrySink {
  constructor(
    private readonly db: Database,
    private readonly maxEvents = DEFAULT_MAX_TELEMETRY_EVENTS,
    private readonly maxAttempts = MAX_ATTEMPTS_PER_DECISION
  ) {
    db.run("PRAGMA busy_timeout = 20");
    db.run(SCHEMA);
    this.migrate();
  }

  /** Columns present now, or empty when the table does not exist yet. */
  private columns(): string[] {
    return this.db
      .query<{ name: string }, []>("PRAGMA table_info(decision_telemetry_event)")
      .all()
      .map((c) => c.name);
  }

  private needsMigration(): boolean {
    const columns = this.columns();
    if (!columns.includes("decision_id") || !columns.includes("kind")) return true;
    return (
      this.db
        .query(
          "SELECT 1 FROM decision_telemetry_event WHERE (decision_id IS NULL OR kind IS NULL) AND json_valid(body) LIMIT 1"
        )
        .get() !== null
    );
  }

  /**
   * Brings a table from before the lookup columns existed up to date. Only an unreleased draft of
   * this table can lack them, but the step is safe regardless: the write lock is taken BEFORE the
   * columns are inspected, the column additions and the backfill commit or roll back together, and
   * each step is idempotent, so a stopped process leaves either the old table or the new one and the
   * next open finishes the job. Rows whose body is not valid JSON are left untouched (NULL ids): they
   * are skipped by reads exactly as before and nothing is deleted. The common case, an up-to-date
   * table, takes no write lock at all.
   */
  private migrate(): void {
    if (this.needsMigration()) {
      this.db
        .transaction(() => {
          const columns = this.columns();
          for (const column of ["decision_id", "kind"]) {
            if (!columns.includes(column)) {
              this.db.run(`ALTER TABLE decision_telemetry_event ADD COLUMN ${column} TEXT`);
            }
          }
          this.db.run(
            "UPDATE decision_telemetry_event SET decision_id = json_extract(body, '$.decisionId'), kind = json_extract(body, '$.kind') WHERE (decision_id IS NULL OR kind IS NULL) AND json_valid(body)"
          );
        })
        .immediate();
    }
    this.db.run(
      "CREATE INDEX IF NOT EXISTS decision_telemetry_decision ON decision_telemetry_event (decision_id)"
    );
  }

  private forDecision(decisionId: string): TelemetryEvent[] {
    return this.db
      .query<{ body: string }, [string]>(
        "SELECT body FROM decision_telemetry_event WHERE decision_id = ? ORDER BY seq"
      )
      .all(decisionId)
      .map((r) => parseBody(r.body))
      .filter((e): e is TelemetryEvent => e !== null);
  }

  append(input: TelemetryEvent, options: AppendOptions = {}): AppendResult {
    const event = telemetryEventSchema.parse(input);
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
          const prior = parseBody(existing.body);
          result = {
            status: "duplicate",
            attempt: prior?.kind === "observation" ? prior.attempt : null,
          };
          return;
        }
        const known = this.forDecision(event.decisionId);
        const observations = known.filter((e) => e.kind === "observation");
        const refuse = (reason: AppendRefusal) => {
          result = { status: "refused", reason };
        };
        if (event.kind === "observation") {
          if (options.continues === true && observations.length === 0) {
            return refuse("unknown-decision");
          }
          if (observations.length >= this.maxAttempts) return refuse("attempt-limit");
        } else {
          if (observations.length === 0) return refuse("unknown-decision");
          const sameWait = known.filter(
            (e) => e.kind !== "observation" && e.waitId === event.waitId
          );
          const begin = sameWait.find((e) => e.kind === "wait-begin");
          const finished = sameWait.some((e) => e.kind === "wait-end" || e.kind === "wait-abandon");
          if (
            event.kind !== "wait-begin" &&
            (begin === undefined || finished || event.at < begin.at)
          ) {
            return refuse("invalid-wait-transition");
          }
        }
        const count = this.db
          .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM decision_telemetry_event")
          .get();
        if ((count?.n ?? 0) >= this.maxEvents) return refuse("store-full");
        const stamped: TelemetryEvent =
          event.kind === "observation" ? { ...event, attempt: observations.length + 1 } : event;
        this.db
          .query(
            "INSERT INTO decision_telemetry_event (key, body, decision_id, kind) VALUES (?, ?, ?, ?)"
          )
          .run(key, JSON.stringify(stamped), stamped.decisionId, stamped.kind);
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
    return this.db
      .query<{ body: string }, []>("SELECT body FROM decision_telemetry_event ORDER BY seq")
      .all()
      .map((r) => parseBody(r.body))
      .filter((e): e is TelemetryEvent => e !== null);
  }

  close(): void {
    this.db.close();
  }
}

const markerPath = (stateDir: string) => join(stateDir, TELEMETRY_MARKER_FILE);

/** Env wins in both directions; otherwise the persistent marker decides. Synchronous and local. */
export function isTelemetryEnabled(
  env: Readonly<Record<string, string | undefined>>,
  stateDir: string = defaultCapacityStateDir()
): boolean {
  if (env[TELEMETRY_ENV] === "0") return false;
  if (env[TELEMETRY_ENV] === "1") return true;
  try {
    return lstatSync(markerPath(stateDir)).isFile();
  } catch {
    // intentional-swallow: no readable marker means telemetry was never enabled here
    return false;
  }
}

function assertOwned(stat: { uid: number }): void {
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) throw new Error("state path not owned by this user");
}

/** Same checks as `live.ts`'s private-path helpers, synchronous so exit-time writes can use them. */
function ensurePrivatePathsSync(dir: string, path: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const dirStat = lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error("state dir invalid");
  assertOwned(dirStat);
  if ((dirStat.mode & 0o077) !== 0) chmodSync(dir, PRIVATE_DIR_MODE);
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW,
    PRIVATE_FILE_MODE
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("ledger path is not a regular file");
    assertOwned(stat);
  } finally {
    closeSync(fd);
  }
  chmodSync(path, PRIVATE_FILE_MODE);
}

/** Persists the opt-in for this machine. Existing data is never touched. */
export async function setTelemetryEnabled(
  enabled: boolean,
  stateDir: string = defaultCapacityStateDir()
): Promise<void> {
  if (enabled) {
    mkdirSync(stateDir, { recursive: true, mode: PRIVATE_DIR_MODE });
    ensurePrivatePathsSync(stateDir, markerPath(stateDir));
    return;
  }
  await fsp.rm(markerPath(stateDir), { force: true });
}

export interface OpenTelemetryOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stateDir?: string;
  readonly maxEvents?: number;
}

/** Returns null unless opted in. Synchronous; the caller closes the store when done. */
export function openDecisionTelemetry(
  options: OpenTelemetryOptions = {}
): SqliteTelemetryStore | null {
  const dir = options.stateDir ?? defaultCapacityStateDir();
  if (!isTelemetryEnabled(options.env ?? process.env, dir)) return null;
  const path = join(dir, LEDGER_FILE_NAME);
  ensurePrivatePathsSync(dir, path);
  const db = new Database(path);
  try {
    return new SqliteTelemetryStore(db, options.maxEvents);
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Reads stored events without creating anything: a missing file or table is an empty history.
 * Works whether or not telemetry is currently enabled, so disabling never hides collected data.
 */
export function readDecisionTelemetry(
  stateDir: string = defaultCapacityStateDir()
): readonly TelemetryEvent[] {
  const path = join(stateDir, LEDGER_FILE_NAME);
  try {
    lstatSync(path);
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
    return db
      .query<{ body: string }, []>("SELECT body FROM decision_telemetry_event ORDER BY seq")
      .all()
      .map((r) => parseBody(r.body))
      .filter((e): e is TelemetryEvent => e !== null);
  } finally {
    db.close();
  }
}
