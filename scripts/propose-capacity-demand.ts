#!/usr/bin/env bun
/**
 * Local demand proposal (mt#5624): current allowance, verified subscription, observed
 * plan period and measured work windows, in one report.
 *
 *   bun --no-env-file scripts/propose-capacity-demand.ts <openai|anthropic>
 *       [--model <short>] [--workload-model <id>] [--kind <k>] [--size <s>] [--input <file>]
 *   bun --no-env-file scripts/propose-capacity-demand.ts --synthetic
 *
 * Real mode assesses the signed-in local client (this process is the trusted local caller),
 * then reads stored quota history through a READ-ONLY connection to the configured local
 * Postgres. Egress: stdout only, one JSON document. No subscription or account identifier,
 * no connection detail and no free text is emitted. No hosted access, no writes to
 * Postgres. As with `capacity assess`, collecting a live reading may refresh the private
 * local snapshot cache.
 *
 * `--input` is `{ "intervals": [...], "manual": [...], "estimates": {...} }`. An interval is
 * `{ workUnit, provider, subscription, model, kind, size, startedAt, endedAt, isolation }`;
 * without `isolation` it is never eligible. Points are never supplied: they are derived
 * from the stored readings that bracket each interval. With no input the report is a cold
 * start: an abstention plus the current plan and headroom.
 */
import { readFileSync } from "node:fs";
import {
  openReadOnly,
  resolveSubscription,
  type Sql,
} from "../packages/domain/src/capacity/subscription-binding";
import { assessProviderCapacity } from "../packages/domain/src/capacity/provider-assessment";
import { collectCapacityLive } from "../packages/domain/src/capacity/live";
import { readWorkerIntervals } from "../packages/domain/src/capacity/worker-interval-recorder";
import { attributeIntervals } from "../packages/domain/src/capacity/worker-intervals";
import type { CapacitySnapshot } from "../packages/domain/src/capacity/collector";
import type { Provider } from "../packages/domain/src/capacity/types";
import { parsePlanType } from "../packages/domain/src/capacity/plan-evidence";
import { SIZE_BANDS, WORKLOAD_KINDS } from "../packages/domain/src/capacity/demand-estimate";
import {
  proposeDemandAdvice,
  type HistoryReading,
  type ProposalAssessment,
  type ProposalInput,
} from "../packages/domain/src/capacity/demand-proposal";
import { syntheticProposalScenario } from "../packages/domain/src/capacity/demand-proposal-fixtures";
import { readClaudeVersion } from "../src/adapters/shared/commands/capacity";

const SAFE_ERRORS = ["invalid-local-target", "unconfigured-postgres", "row-limit", "bad-arguments"];
const WINDOW_MS = 60 * 24 * 3_600_000;
const MAX_HISTORY_ROWS = 600_000;

const fail = (message: string): never => {
  throw new Error(SAFE_ERRORS.includes(message) ? message : "proposal-failed");
};

function parseArgs(argv: readonly string[]) {
  const flags = new Map<string, string>();
  const positional: string[] = [];
  let synthetic = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--synthetic") synthetic = true;
    else if (a.startsWith("--")) {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) fail("bad-arguments");
      flags.set(a.slice(2), v as string);
    } else positional.push(a);
  }
  return { flags, positional, synthetic };
}

async function readHistory(
  sql: Sql,
  provider: "openai" | "anthropic",
  subscription: string,
  now: number
): Promise<readonly HistoryReading[]> {
  const out: HistoryReading[] = [];
  const cursor = sql`select subscription_id::text as "subscription", limit_id as "limitId", scope,
    duration_minutes::float8 as "durationMinutes", observed_at_ms::float8 as "observedAt",
    received_at_ms::float8 as "receivedAt", used_percent as "usedPercent",
    reset_at_ms::float8 as "resetAt", plan_type as "planType"
    from public.capacity_quota_history
    where subscription_id = ${subscription}::uuid and provider = ${provider}
      and observed_at_ms between ${now - WINDOW_MS} and ${now}
    limit ${MAX_HISTORY_ROWS + 1}`.cursor(4096);
  for await (const batch of cursor) {
    for (const r of batch) {
      out.push({ ...r, planType: parsePlanType(r.planType, provider) } as HistoryReading);
    }
    if (out.length > MAX_HISTORY_ROWS) fail("row-limit");
  }
  return out;
}

async function main() {
  const { flags, positional, synthetic } = parseArgs(process.argv.slice(2));
  const { log, setProcessRole } = await import("@minsky/shared/logger");
  setProcessRole("one-shot-command");
  log._internal.programLogger.silent = true;
  log._internal.agentLogger.silent = true;

  if (synthetic) {
    if (positional.length || flags.size) fail("bad-arguments");
    const s = syntheticProposalScenario();
    const result = await proposeDemandAdvice(s.input, {
      now: () => s.now,
      assess: async (estimates) => s.assess(estimates),
      binding: async () => ({ subscription: "synthetic-subscription" }),
      history: async () => s.history,
    });
    console.log(JSON.stringify({ data: "SYNTHETIC (invented, not measured)", result }, null, 2));
    return;
  }

  const [provider, ...extra] = positional;
  if ((provider !== "openai" && provider !== "anthropic") || extra.length) fail("bad-arguments");
  const kind = flags.get("kind") ?? "implementation";
  const size = flags.get("size") ?? "m";
  if (!(WORKLOAD_KINDS as readonly string[]).includes(kind)) fail("bad-arguments");
  if (!(SIZE_BANDS as readonly string[]).includes(size)) fail("bad-arguments");
  const file = flags.get("input");
  const extraInput = file === undefined ? {} : JSON.parse(readFileSync(file, "utf8"));
  const model = flags.get("model");
  // Recorded worker intervals (mt#5631) are appended once the live account is known; the
  // proposal reads this same array after its first assessment.
  const intervals: unknown[] = Array.isArray(extraInput.intervals)
    ? extraInput.intervals.map((x: unknown) => {
        // `origin` marks recorded runs only; a hand-supplied row can never claim it.
        if (typeof x !== "object" || x === null) return x;
        const {
          origin: _origin,
          attestedFrom: _from,
          attestedTo: _to,
          ...rest
        } = x as Record<string, unknown>;
        return rest;
      })
    : [];
  let workerIntervals: unknown = { status: "not-loaded" };
  const input: ProposalInput = {
    provider: provider as "openai" | "anthropic",
    ...(model === undefined ? {} : { assessmentModel: model }),
    workload: {
      model: flags.get("workload-model") ?? (provider === "anthropic" ? "claude-opus" : "gpt-5"),
      kind: kind as ProposalInput["workload"]["kind"],
      size: size as ProposalInput["workload"]["size"],
    },
    intervals,
    manual: Array.isArray(extraInput.manual) ? extraInput.manual : [],
    ...(extraInput.estimates && typeof extraInput.estimates === "object"
      ? { estimates: extraInput.estimates }
      : {}),
  };
  // One snapshot and one assessment time serve both passes, so the plan, account and
  // allowances that were bound are the ones the fit is computed from.
  let snapshot: CapacitySnapshot | undefined;
  let pinned: number | undefined;
  const now = () => pinned ?? Date.now();
  const sql = await openReadOnly();
  let result;
  try {
    result = await proposeDemandAdvice(input, {
      now,
      assess: async (estimates) => {
        const assessed = await assessProviderCapacity(
          {
            provider: input.provider,
            ...(model === undefined ? {} : { model }),
            ...(estimates === undefined ? {} : { estimates }),
          },
          {
            caller: { kind: "local", env: process.env },
            claudeVersion: () => readClaudeVersion(),
            collect: async (request) => (snapshot ??= await collectCapacityLive(request)),
            now,
          }
        );
        if (assessed.kind === "assessment") pinned ??= assessed.assessedAt;
        return assessed as ProposalAssessment;
      },
      binding: async () => {
        const bound =
          snapshot === undefined || snapshot.kind === "unknown"
            ? null
            : await resolveSubscription(sql, input.provider, snapshot.accountRef);
        // Recorded runs are matched to the verified subscription itself, never to ambient
        // configuration; the proposal reads this array after the binding resolves.
        workerIntervals = loadWorkerIntervals(
          input.provider,
          bound?.subscription ?? null,
          now(),
          intervals
        );
        return bound;
      },
      history: (subscription) => readHistory(sql, input.provider, subscription, now()),
    });
  } finally {
    await sql.end({ timeout: 5 });
  }
  console.log(JSON.stringify({ ...result, workerIntervals }, null, 2));
}

/**
 * Adds the recorded worker intervals for this provider, matched to the verified stored
 * subscription. A missing file is a cold start; an unreadable one leaves no recorded
 * intervals at all and says so. Corrupt rows make every recorded run non-exclusive.
 */
function loadWorkerIntervals(
  provider: Provider,
  subscription: string | null,
  now: number,
  into: unknown[]
): unknown {
  let read;
  try {
    read = readWorkerIntervals();
  } catch {
    // intentional-swallow: storage errors can carry paths; only the state is reported
    return { status: "unavailable", reason: "worker-intervals-unreadable" };
  }
  const records = read.records.filter((r) => r.provider === provider);
  const attributed = attributeIntervals(
    records,
    subscription,
    now,
    read.corruptEvents,
    read.inconsistentEvents
  );
  into.push(...attributed.intervals);
  return {
    status: "loaded",
    subscriptionVerified: subscription !== null,
    coverage: attributed.coverage,
  };
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : "";
  console.error(SAFE_ERRORS.includes(message) ? message : "proposal-failed");
  process.exit(2);
}
