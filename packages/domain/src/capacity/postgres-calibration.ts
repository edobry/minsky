import { z } from "zod";
import { calibrationRange, MAX_ROWS } from "./calibration-job";
import type {
  CalibrationBoundary,
  CalibrationSnapshot,
  CalibrationWrite,
  PublishedCalibration,
} from "./calibration-publication";
import { verifiedProjectionBody } from "./promotion-projection";

type Row = Record<string, unknown>;
export interface CalibrationQuery {
  unsafe(
    sql: string,
    params?: (string | number)[]
  ): PromiseLike<readonly Row[]> & {
    cursor(size: number): AsyncIterable<readonly unknown[]>;
  };
}

interface Database {
  // postgres.js unwraps top-level arrays. Preserve arbitrary consumer return values.
  begin<T>(
    mode: string,
    run: (tx: CalibrationQuery) => Promise<{ value: T }>
  ): Promise<{ value: T }>;
}

const revision = z.int().nonnegative();
const cutoff = revision.max(8_640_000_000_000_000);
const checksum = z.string().regex(/^[0-9a-f]{64}$/);
const snapshot = z.strictObject({
  quota: revision,
  revision,
  cutoff,
  checksum: checksum.nullable(),
  publication: z.unknown(),
  latest: z.unknown(),
});

const receipt = z.strictObject({
  token: z.strictObject({ quotaRevision: revision, promotionRevision: revision, cutoffMs: cutoff }),
  checksum,
  report: z.looseObject({
    reportVersion: z.literal(1),
    rows: revision.max(MAX_ROWS),
    promotional: z.strictObject({ status: z.literal("applied"), isolated: revision }),
  }),
});

// The prior report is opaque comparison evidence. Never publish it as a fresh result.
function prior(value: unknown): value is PublishedCalibration {
  return receipt.safeParse(value).success;
}

async function state(tx: CalibrationQuery) {
  const rows = await tx.unsafe("select * from public.capacity_calibration_snapshot()");
  const parsed = snapshot.safeParse(rows[0]);
  if (rows.length !== 1 || !parsed.success) throw new Error("invalid-calibration-state");
  const {
    quota,
    revision: promotionRevision,
    cutoff: cutoffMs,
    checksum,
    publication,
    latest,
  } = parsed.data;
  if (latest !== null && !prior(latest)) throw new Error("invalid-calibration-receipt");
  const promotion: CalibrationSnapshot["promotion"] =
    checksum === null
      ? { status: "pending", promotionRevision }
      : { status: "ready", promotionRevision, checksum };
  return {
    current: { quotaRevision: quota, promotionRevision, cutoffMs },
    promotion,
    publication,
    ...(latest === null ? {} : { latest }),
  };
}

async function* batches(tx: CalibrationQuery, cutoffMs: number) {
  const { fromMs } = calibrationRange(cutoffMs);
  const query = tx.unsafe(
    `select subscription_id as "subscriptionId", provider, subscription_id as "accountRef",
            native_session_id as "sessionRef", source, limit_id as "limitId", scope,
            duration_minutes::float8 as "durationMinutes", used_percent as "usedPercent",
            observed_at_ms::float8 as "observedAt", received_at_ms::float8 as "receivedAt",
            reset_at_ms::float8 as "resetAt", epoch, share, plan_type as "planType"
       from public.capacity_quota_history where observed_at_ms between $1 and $2
      order by observed_at_ms, received_at_ms nulls last, id
      limit $3`,
    [fromMs, cutoffMs, MAX_ROWS + 1]
  );
  yield* query.cursor(4096);
}

async function persist(
  tx: CalibrationQuery,
  write: CalibrationWrite
): Promise<CalibrationWrite["status"]> {
  if (write.status !== "published") return write.status;
  // Bind text explicitly so neither the default JSON codec nor Drizzle's replacement
  // can encode an already serialized payload a second time.
  const rows =
    "publication" in write
      ? await tx.unsafe(
          "select public.capacity_store_projection($1::text::jsonb, $2::text) as saved",
          [
            JSON.stringify(write.publication),
            JSON.stringify(verifiedProjectionBody(write.publication.projection)),
          ]
        )
      : await tx.unsafe("select public.capacity_store_calibration($1::text::jsonb) as saved", [
          JSON.stringify(write.aggregate),
        ]);
  return rows.length === 1 && rows[0]?.saved === true ? write.status : "stale";
}

export function createPostgresCalibration(db: Database): CalibrationBoundary {
  return {
    async read<T>(consume: (view: CalibrationSnapshot) => Promise<T>) {
      const result = await db.begin<T>("isolation level repeatable read read only", async (tx) => {
        const view = await state(tx);
        return { value: await consume({ ...view, batches: batches(tx, view.current.cutoffMs) }) };
      });
      return result.value;
    },
    async commit(decide) {
      const result = await db.begin<CalibrationWrite["status"]>(
        "isolation level read committed",
        async (tx) => {
          // The lock can wait for a concurrent writer. Take a new statement snapshot afterwards.
          await tx.unsafe("select public.capacity_lock_quota()");
          return { value: await persist(tx, decide(await state(tx))) };
        }
      );
      return result.value;
    },
  };
}
