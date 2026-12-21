/**
 * Private local store for delegation offer events (mt#5592). Its own file and table, separate
 * from the decision telemetry and the worker intervals, so no existing schema or write
 * transaction is shared. Opened only when decision telemetry is opted in; reading never
 * creates anything. Events hold opaque ids, an enum choice and enum facts, never free text.
 * Bounded: past `maxEvents` an append is refused, never pruned.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ID_SHAPES } from "./decision-telemetry";
import { isTelemetryEnabled } from "./decision-telemetry-store";
import { defaultCapacityStateDir, ensurePrivateDir, ensurePrivateFile } from "./live";
import { OFFER_CHOICES, type OfferEvent } from "./delegation-offer";

export const OFFER_FILE_NAME = "delegation-offers.sqlite";
export const DEFAULT_MAX_OFFER_EVENTS = 20_000;
export const SUPERVISOR_LABEL = /^[A-Za-z0-9_.:-]{1,32}$/;

const instant = z.int().min(0).max(8_640_000_000_000_000);
const base = {
  decisionId: z.string().regex(ID_SHAPES.decision),
  supervisor: z.string().regex(SUPERVISOR_LABEL),
  key: z.string().regex(/^[0-9a-f]{16}$/),
  at: instant,
};
const factsSchema = z.strictObject({
  recommendation: z.string().max(32),
  account: z.string().max(32).nullable(),
  model: z.string().max(48).nullable(),
  reasons: z.array(z.string().max(48)).max(24),
  binding: z.string().max(48).nullable(),
  nextCheckReason: z.string().max(48).nullable(),
});
const eventSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("delivered"), ...base, facts: factsSchema }),
  z.strictObject({ type: z.literal("acknowledged"), ...base, choice: z.enum(OFFER_CHOICES) }),
]);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS delegation_offer_event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  body TEXT NOT NULL
) STRICT`;

export type OfferAppend = "recorded" | "refused-invalid" | "refused-full";

export interface OfferStore {
  append(event: OfferEvent): OfferAppend;
  all(): { readonly events: readonly OfferEvent[]; readonly corrupt: number };
  close(): void;
}

export class SqliteOfferStore implements OfferStore {
  constructor(
    private readonly db: Database,
    private readonly maxEvents = DEFAULT_MAX_OFFER_EVENTS
  ) {
    db.run("PRAGMA busy_timeout = 20");
    db.run(SCHEMA);
  }

  append(event: OfferEvent): OfferAppend {
    const parsed = eventSchema.safeParse(event);
    if (!parsed.success) return "refused-invalid";
    let result: OfferAppend = "recorded";
    this.db
      .transaction(() => {
        const n = this.db
          .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM delegation_offer_event")
          .get();
        if ((n?.n ?? 0) >= this.maxEvents) {
          result = "refused-full";
          return;
        }
        this.db
          .query("INSERT INTO delegation_offer_event (body) VALUES (?)")
          .run(JSON.stringify(parsed.data));
      })
      .immediate();
    return result;
  }

  all() {
    return readBodies(
      this.db
        .query<{ body: string }, []>("SELECT body FROM delegation_offer_event ORDER BY seq")
        .all()
    );
  }

  close(): void {
    this.db.close();
  }
}

function readBodies(rows: readonly { body: string }[]) {
  const events: OfferEvent[] = [];
  let corrupt = 0;
  for (const { body } of rows) {
    let parsed: z.ZodSafeParseResult<OfferEvent> | null = null;
    try {
      parsed = eventSchema.safeParse(JSON.parse(body)) as z.ZodSafeParseResult<OfferEvent>;
    } catch {
      // intentional-swallow: an unparseable stored row is counted as corrupt, never trusted
      parsed = null;
    }
    if (parsed?.success) events.push(parsed.data);
    else corrupt += 1;
  }
  return { events, corrupt };
}

export interface OfferOpenOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly stateDir?: string;
}

/** Null unless decision telemetry is opted in: delivery is not recorded without that consent. */
export async function openOfferStore(options: OfferOpenOptions = {}): Promise<OfferStore | null> {
  const dir = options.stateDir ?? defaultCapacityStateDir();
  if (!isTelemetryEnabled(options.env ?? process.env, dir)) return null;
  const path = join(dir, OFFER_FILE_NAME);
  await ensurePrivateDir(dir);
  await ensurePrivateFile(path);
  return new SqliteOfferStore(new Database(path));
}

/** Reads without creating anything: an absent file or table is an empty history. */
export function readOfferEvents(stateDir: string = defaultCapacityStateDir()) {
  const path = join(stateDir, OFFER_FILE_NAME);
  if (!existsSync(path)) return { events: [] as OfferEvent[], corrupt: 0 };
  const db = new Database(path, { readonly: true });
  try {
    return readBodies(
      db.query<{ body: string }, []>("SELECT body FROM delegation_offer_event ORDER BY seq").all()
    );
  } catch (error) {
    // intentional-swallow: a file without the table yet is a cold start, not a failure
    if (error instanceof Error && /no such table/i.test(error.message)) {
      return { events: [] as OfferEvent[], corrupt: 0 };
    }
    throw error;
  } finally {
    db.close();
  }
}
