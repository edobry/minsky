#!/usr/bin/env bun
/**
 * Read-only offline replay of conditional capacity estimates (mt#5602).
 *
 *   bun --no-env-file scripts/replay-conditional-capacity.ts <cutoffMs>
 *
 * The cutoff is required so a run is reproducible. Input is bounded to one
 * year and 2.5M rows. Output is one aggregate JSON document on stdout: no
 * account, session or subscription identifier. No network provider access, no
 * writes (the connection is read-only), nothing activated.
 */
import postgres from "postgres";
import {
  configuredUrl,
  localHistoryOptions,
} from "../packages/domain/src/capacity/local-history-store";
import { calibrationRange, MAX_ROWS } from "../packages/domain/src/capacity/calibration-job";
import { buildConditionalReplayReport } from "../packages/domain/src/capacity/conditional-replay";

const SAFE_ERRORS = [
  "invalid-local-target",
  "unconfigured-postgres",
  "invalid-cutoff",
  "row-limit",
  "invalid-observation",
  "decision-limit",
];

async function evaluate(cutoffMs: number) {
  const { fromMs } = calibrationRange(cutoffMs);
  const sql = postgres({
    ...localHistoryOptions(await configuredUrl()),
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
    connection: { default_transaction_read_only: true, statement_timeout: 30000 },
  });
  try {
    const [unverified] = await sql`select count(*)::int as n from public.capacity_quota_history
      where subscription_id is null and observed_at_ms between ${fromMs} and ${cutoffMs}`;
    // Group by the direct FK without selecting native account UUIDs.
    const batches =
      sql`select subscription_id as "subscriptionId", provider, subscription_id as "accountRef",
      native_session_id as "sessionRef", source, limit_id as "limitId", scope,
      duration_minutes::float8 as "durationMinutes", used_percent as "usedPercent",
      observed_at_ms::float8 as "observedAt", received_at_ms::float8 as "receivedAt",
      reset_at_ms::float8 as "resetAt", epoch, share, plan_type as "planType"
      from public.capacity_quota_history
      where subscription_id is not null and observed_at_ms between ${fromMs} and ${cutoffMs}
      limit ${MAX_ROWS + 1}`.cursor(4096);
    return await buildConditionalReplayReport(batches, cutoffMs, {
      unverifiedAccountRows: Number(unverified?.n ?? 0),
    });
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const [value, ...extra] = process.argv.slice(2);
if (value === undefined || extra.length || !/^\d+$/.test(value)) {
  console.error("usage: replay-conditional-capacity.ts <cutoffMs>");
  process.exit(1);
}
try {
  // Keep library diagnostics private, as calibrate-capacity does.
  const { log, setProcessRole } = await import("@minsky/shared/logger");
  setProcessRole("one-shot-command");
  log._internal.programLogger.silent = true;
  log._internal.agentLogger.silent = true;
  console.log(JSON.stringify(await evaluate(Number(value))));
} catch (error) {
  const message = error instanceof Error ? error.message : "";
  console.error(SAFE_ERRORS.includes(message) ? message : "replay-failed");
  process.exit(2);
}
