import { expect, test } from "bun:test";
import { getTableConfig } from "drizzle-orm/pg-core";
import { capacityCalibration } from "./capacity-calibration-schema";

test("one durable token keeps only the mark receipt, projection and latest aggregate", () => {
  const config = getTableConfig(capacityCalibration);
  expect(config.name).toBe("capacity_calibration");
  expect(config.columns.map((column) => column.name)).toEqual([
    "singleton",
    "quota_revision",
    "promotion_revision",
    "cutoff_ms",
    "reserved_at_boot",
    "confirmed_checksum",
    "publication",
    "latest",
  ]);
  expect(capacityCalibration.singleton.primary).toBe(true);
  for (const column of [
    capacityCalibration.quotaRevision,
    capacityCalibration.promotionRevision,
    capacityCalibration.cutoffMs,
  ]) {
    expect(column.notNull).toBe(true);
    expect(column.getSQLType()).toBe("bigint");
  }
  expect(config.checks.map((item) => item.name)).toEqual([
    "capacity_calibration_one",
    "capacity_calibration_quota",
    "capacity_calibration_promotion",
    "capacity_calibration_cutoff",
    "capacity_calibration_receipt",
  ]);
});
