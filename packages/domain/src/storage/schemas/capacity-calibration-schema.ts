import { sql } from "drizzle-orm";
import { bigint, boolean, check, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

const revision = (name: string) => bigint(name, { mode: "number" }).notNull().default(0);

/** The migration seeds and locks this row. Null confirmation means the private input is pending. */
export const capacityCalibration = pgTable(
  "capacity_calibration",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    quotaRevision: revision("quota_revision"),
    promotionRevision: revision("promotion_revision"),
    cutoffMs: revision("cutoff_ms"),
    reservedAtBoot: timestamp("reserved_at_boot", { withTimezone: true, mode: "string" }),
    confirmedChecksum: text("confirmed_checksum"),
    publication: jsonb("publication"),
    latest: jsonb("latest"),
  },
  (t) => [
    check("capacity_calibration_one", sql`${t.singleton}`),
    check("capacity_calibration_quota", sql`${t.quotaRevision} between 0 and 9007199254740991`),
    check(
      "capacity_calibration_promotion",
      sql`${t.promotionRevision} between 0 and 9007199254740991`
    ),
    check("capacity_calibration_cutoff", sql`${t.cutoffMs} between 0 and 8640000000000000`),
    check(
      "capacity_calibration_receipt",
      sql`${t.confirmedChecksum} is null or (${t.reservedAtBoot} is not null and ${t.promotionRevision} > 0 and ${t.confirmedChecksum} ~ '^[0-9a-f]{64}$')`
    ),
  ]
);
