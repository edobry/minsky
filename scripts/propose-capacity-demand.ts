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
import postgres from "postgres";
import {
  configuredUrl,
  localHistoryOptions,
} from "../packages/domain/src/capacity/local-history-store";
import { assessProviderCapacity } from "../packages/domain/src/capacity/provider-assessment";
import {
  collectCapacityLive,
  defaultCapacityStateDir,
  readCapacityKey,
} from "../packages/domain/src/capacity/live";
import {
  accountFingerprint,
  readWorkerIntervals,
} from "../packages/domain/src/capacity/worker-interval-recorder";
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

type Sql = ReturnType<typeof postgres>;

async function openReadOnly(): Promise<Sql> {
  return postgres({
    ...localHistoryOptions(await configuredUrl()),
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
    connection: { default_transaction_read_only: true, statement_timeout: 30000 },
  });
}

/**
 * The stored subscription of the verified native account behind the live snapshot. The
 * collector's account reference IS the verified native account id; it is compared to
 * `capacity_accounts` inside the query and never printed. Usage values and timestamps play
 * no part, so the sampler lagging or another account reporting the same numbers cannot
 * change the answer.
 */
async function resolveSubscription(sql: Sql, provider: Provider, nativeId: string) {
  const rows = await sql`select s.id::text as "subscription"
    from public.capacity_accounts a
    join public.capacity_subscriptions s on s.account_id = a.id and s.provider = a.provider
    where a.provider = ${provider} and a.native_id = ${nativeId}::uuid`;
  return rows.length === 1 ? { subscription: rows[0]?.subscription as string } : null;
}

async function readHistory(
  sql: Sql,
  provider: string,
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
      out.push({ ...r, planType: parsePlanType(r.planType) } as HistoryReading);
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
  const intervals: unknown[] = Array.isArray(extraInput.intervals) ? [...extraInput.intervals] : [];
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
  let loaded = false;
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
        if (assessed.kind === "assessment" && !loaded) {
          loaded = true;
          workerIntervals = await loadWorkerIntervals(input.provider, snapshot, now(), intervals);
        }
        return assessed as ProposalAssessment;
      },
      binding: async () =>
        snapshot === undefined || snapshot.kind === "unknown"
          ? null
          : resolveSubscription(sql, input.provider, snapshot.accountRef),
      history: (subscription) => readHistory(sql, input.provider, subscription, now()),
    });
  } finally {
    await sql.end({ timeout: 5 });
  }
  console.log(JSON.stringify({ ...result, workerIntervals }, null, 2));
}

/**
 * Adds the opt-in recorded worker intervals for this provider. A missing file is a cold
 * start. The current account is compared by keyed fingerprint only; an unreadable key or
 * file leaves intervals unverified or unloaded, never exclusive.
 */
async function loadWorkerIntervals(
  provider: Provider,
  snapshot: CapacitySnapshot | undefined,
  now: number,
  into: unknown[]
): Promise<unknown> {
  let records;
  try {
    records = readWorkerIntervals().filter((r) => r.provider === provider);
  } catch {
    // intentional-swallow: storage errors can carry paths; only the state is reported
    return { status: "unavailable", reason: "worker-intervals-unreadable" };
  }
  let current: string | null = null;
  if (snapshot !== undefined && snapshot.kind !== "unknown") {
    try {
      current = accountFingerprint(
        await readCapacityKey(defaultCapacityStateDir()),
        snapshot.accountRef
      );
    } catch {
      // intentional-swallow: without the key the account cannot be matched
      current = null;
    }
  }
  const attributed = attributeIntervals(records, current, now);
  into.push(...attributed.intervals);
  return {
    status: "loaded",
    accountMatchable: current !== null,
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
