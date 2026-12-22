#!/usr/bin/env bun
import { mkdir, chmod, lstat, writeFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import {
  configuredUrl,
  localHistoryOptions,
} from "../packages/domain/src/capacity/local-history-store";
import {
  buildCalibrationReport,
  calibrationRange,
  MAX_ROWS,
  type PromotionalIsolation,
} from "../packages/domain/src/capacity/calibration-job";
import { defaultCapacityStateDir } from "../packages/domain/src/capacity/live";
import { createFilePromotionStore } from "../packages/domain/src/capacity/promotion-store";
import { foldPromotions, promotionalIsolator } from "../packages/domain/src/capacity/promotions";

/** Local promotion history only (mt#5692); an unreadable one is reported, not guessed. */
async function promotionalIsolation(): Promise<PromotionalIsolation> {
  try {
    const { events, marks } =
      await createFilePromotionStore(defaultCapacityStateDir()).everything();
    const entries = new Map([...events].map(([binding, e]) => [binding, foldPromotions(e)]));
    return { isolate: promotionalIsolator(entries, marks) };
  } catch {
    // intentional-swallow: store errors can carry paths; the report says isolation is unavailable
    return "unavailable";
  }
}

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
    // Group by the direct FK without selecting native account UUIDs.
    const batches =
      sql`select subscription_id as "subscriptionId", provider,subscription_id as "accountRef",native_session_id as "sessionRef",source,
 limit_id as "limitId",scope,duration_minutes::float8 as "durationMinutes",used_percent as "usedPercent",
 observed_at_ms::float8 as "observedAt",received_at_ms::float8 as "receivedAt",
 reset_at_ms::float8 as "resetAt",epoch,share,plan_type as "planType"
 from public.capacity_quota_history where observed_at_ms between ${fromMs} and ${cutoffMs}
 limit ${MAX_ROWS + 1}`.cursor(4096);
    return await buildCalibrationReport(batches, cutoffMs, await promotionalIsolation());
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function publish(report: Awaited<ReturnType<typeof evaluate>>) {
  const dir = join(homedir(), ".local/state/minsky/conductor");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw new Error("invalid-directory");
  await chmod(dir, 0o700);
  const temp = join(dir, `.calibration-${crypto.randomUUID()}`);
  try {
    await writeFile(temp, `${JSON.stringify(report)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temp, join(dir, "calibration.json"));
  } finally {
    await rm(temp, { force: true });
  }
}

const safeErrors = [
  "invalid-local-target",
  "unconfigured-postgres",
  "invalid-cutoff",
  "row-limit",
  "invalid-observation",
];
// Replay is synchronous. A timer on its own event loop cannot enforce a deadline.
// Keep library diagnostics private even if configuration loading fails.
if (process.argv[2] === "--evaluate") {
  try {
    if (process.env.CAPACITY_OPS === "1") {
      process.once("disconnect", () => process.exit(1));
      const { holdOpsLock } = await import("./capacity-ops-lock");
      holdOpsLock("calibration");
    }
    const { log, setProcessRole } = await import("@minsky/shared/logger");
    setProcessRole("one-shot-command");
    log._internal.programLogger.silent = true;
    log._internal.agentLogger.silent = true;
    await publish(await evaluate(Number(process.argv[3])));
    process.exit(0);
  } catch (error) {
    process.exit(2 + safeErrors.indexOf(error instanceof Error ? error.message : ""));
  }
}
const [value, ...extra] = process.argv.slice(2);
if (extra.length || (value !== undefined && !/^\d+$/.test(value))) {
  console.error("invalid-cutoff");
  process.exit(1);
}
const child = Bun.spawnSync(
  [process.execPath, "--no-env-file", import.meta.path, "--evaluate", value ?? String(Date.now())],
  {
    timeout: 120_000,
    killSignal: "SIGKILL",
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  }
);
if (!child.success) {
  console.error(safeErrors[child.exitCode - 2] ?? "calibration-failed");
  process.exit(1);
}
