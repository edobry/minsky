/**
 * Local store for surplus advice and claims (mt#5693). Shares the private
 * `delegation-offers.sqlite` file and its opt-in gate with the offer store, in its own table, and
 * uses the same immediate write transaction: `update` reads the history, decides, and appends
 * under one lock, so two supervisors on this machine cannot both claim the same surplus.
 *
 * Every event is validated against the closed schema in `surplus-opportunity.ts` on write and on
 * read. Bounded: past `maxEvents` an append is refused, never pruned. Reading creates nothing.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isTelemetryEnabled } from "./decision-telemetry-store";
import { OFFER_FILE_NAME, type OfferAppend, type OfferOpenOptions } from "./delegation-offer-store";
import { defaultCapacityStateDir, ensurePrivateDir, ensurePrivateFile } from "./live";
import { surplusEventSchema, type SurplusEvent } from "./surplus-opportunity";

export const DEFAULT_MAX_SURPLUS_EVENTS = 20_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS surplus_event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  body TEXT NOT NULL
) STRICT`;
const SELECT_ALL = "SELECT body FROM surplus_event ORDER BY seq";

export interface SurplusStore {
  /** `corrupt` counts rows that could not be read: callers making exclusive decisions refuse. */
  update(
    decide: (existing: readonly SurplusEvent[], corrupt: number) => SurplusEvent | null
  ): OfferAppend;
  all(): { readonly events: readonly SurplusEvent[]; readonly corrupt: number };
  close(): void;
}

function readBodies(rows: readonly { body: string }[]) {
  const events: SurplusEvent[] = [];
  let corrupt = 0;
  for (const { body } of rows) {
    let parsed: ReturnType<typeof surplusEventSchema.safeParse> | null = null;
    try {
      parsed = surplusEventSchema.safeParse(JSON.parse(body));
    } catch {
      // intentional-swallow: an unparseable stored row is counted as corrupt, never trusted
      parsed = null;
    }
    if (parsed?.success) events.push(parsed.data);
    else corrupt += 1;
  }
  return { events, corrupt };
}

export class SqliteSurplusStore implements SurplusStore {
  constructor(
    private readonly db: Database,
    private readonly maxEvents = DEFAULT_MAX_SURPLUS_EVENTS
  ) {
    db.run("PRAGMA busy_timeout = 20");
    db.run(SCHEMA);
  }

  update(
    decide: (existing: readonly SurplusEvent[], corrupt: number) => SurplusEvent | null
  ): OfferAppend {
    let result: OfferAppend = "recorded";
    this.db
      .transaction(() => {
        const history = this.all();
        const event = decide(history.events, history.corrupt);
        if (event === null) {
          result = "skipped";
          return;
        }
        const parsed = surplusEventSchema.safeParse(event);
        if (!parsed.success) {
          result = "refused-invalid";
          return;
        }
        const n = this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM surplus_event").get();
        if ((n?.n ?? 0) >= this.maxEvents) {
          result = "refused-full";
          return;
        }
        this.db
          .query("INSERT INTO surplus_event (body) VALUES (?)")
          .run(JSON.stringify(parsed.data));
      })
      .immediate();
    return result;
  }

  all() {
    return readBodies(this.db.query<{ body: string }, []>(SELECT_ALL).all());
  }

  close(): void {
    this.db.close();
  }
}

/** Null unless decision telemetry is opted in: nothing is recorded without that consent. */
export async function openSurplusStore(
  options: OfferOpenOptions = {}
): Promise<SurplusStore | null> {
  const dir = options.stateDir ?? defaultCapacityStateDir();
  if (!isTelemetryEnabled(options.env ?? process.env, dir)) return null;
  const path = join(dir, OFFER_FILE_NAME);
  await ensurePrivateDir(dir);
  await ensurePrivateFile(path);
  return new SqliteSurplusStore(new Database(path));
}

/** Reads without creating anything: an absent file or table is an empty history. */
export function readSurplusEvents(stateDir: string = defaultCapacityStateDir()) {
  const path = join(stateDir, OFFER_FILE_NAME);
  if (!existsSync(path)) return { events: [] as SurplusEvent[], corrupt: 0 };
  const db = new Database(path, { readonly: true });
  try {
    return readBodies(db.query<{ body: string }, []>(SELECT_ALL).all());
  } catch (error) {
    // intentional-swallow: a file without the table yet is a cold start, not a failure
    if (error instanceof Error && /no such table/i.test(error.message)) {
      return { events: [] as SurplusEvent[], corrupt: 0 };
    }
    throw error;
  } finally {
    db.close();
  }
}
