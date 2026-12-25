#!/usr/bin/env bun
/** Read-only weekly replay for the Claude account signed in locally. No provider requests. */
import { parseArgs } from "node:util";
import { z } from "zod";
import type { TelemetryEvent } from "../packages/domain/src/capacity/decision-telemetry";
import { readDecisionTelemetry } from "../packages/domain/src/capacity/decision-telemetry-store";
import { signedInClaudeAccount } from "../packages/domain/src/capacity/live";
import {
  buildBalanceReport,
  FOLLOW_UP_MS,
  type BalanceRange,
} from "../packages/domain/src/capacity/planning-balance-report";
import {
  RECENT_WINDOW_MS,
  readWeeklyReadings,
  withRecentHistory,
  type RecentReading,
} from "../packages/domain/src/capacity/recent-history";

export interface BalanceSources {
  now: () => number;
  account: () => Promise<{ nativeId: string } | null>;
  events: () => readonly TelemetryEvent[];
  readings: (account: string, range: BalanceRange) => Promise<readonly RecentReading[] | null>;
}

const instant = z.iso.datetime({ offset: true }).transform((s) => Date.parse(s));
const flags = z.strictObject({ since: z.tuple([instant]), until: z.tuple([instant]) });
const usage =
  "Expected --since <ISO timestamp> --until <ISO timestamp> in order, through now at the latest.";

function parseRange(args: readonly string[], now: number): BalanceRange | null {
  try {
    const timestamp = { type: "string", multiple: true } as const;
    const { values } = parseArgs({
      args: [...args],
      options: { since: timestamp, until: timestamp },
      strict: true,
    });
    const {
      since: [sinceMs],
      until: [untilMs],
    } = flags.parse(values);
    return sinceMs < untilMs && untilMs <= now ? { sinceMs, untilMs } : null;
  } catch {
    // intentional-swallow: invalid flags are rejected without echoing caller input.
    return null;
  }
}

export async function runBalanceReport(args: readonly string[], deps: BalanceSources) {
  const now = deps.now();
  const range = parseRange(args, now);
  if (!range) return { code: 2, error: usage } as const;
  try {
    const account = await deps.account();
    if (!account)
      return { code: 1, error: "The local Claude account could not be verified." } as const;
    const rows = await deps.readings(account.nativeId, {
      sinceMs: range.sinceMs - RECENT_WINDOW_MS,
      // Outcomes can follow a selected decision through the end of that same weekly allowance.
      untilMs: Math.min(now, range.untilMs + FOLLOW_UP_MS),
    });
    if (rows === null)
      return {
        code: 1,
        error: "Incomplete weekly history. Check the source or use a shorter range.",
      } as const;
    return { code: 0, report: buildBalanceReport(deps.events(), rows, range) } as const;
  } catch {
    // intentional-swallow: neither the file nor the database error is safe to print.
    return {
      code: 1,
      error: "Could not read local capacity history or decision telemetry.",
    } as const;
  }
}

if (import.meta.main) {
  const result = await runBalanceReport(Bun.argv.slice(2), {
    now: Date.now,
    account: () => signedInClaudeAccount(),
    events: () => readDecisionTelemetry(),
    readings: (id, range) =>
      withRecentHistory((sql) => readWeeklyReadings(sql, "anthropic", id, range)),
  });
  if (result.code === 0) console.log(JSON.stringify(result.report, null, 2));
  else console.error(result.error);
  process.exitCode = result.code;
}
