#!/usr/bin/env bun
/** Private part of the enrolled local check. Only the separate public reader contacts trackers. */
import { homedir } from "node:os";
import { join } from "node:path";
import { nodeLocalFs, DEFAULT_DEADLINE_MS } from "@minsky/domain/capacity/live";
import { createCodexSessionReader } from "@minsky/domain/capacity/local-sources";
import { parseReviewEvidence } from "@minsky/domain/capacity/reset-budget";
import { readCodexLimits, readCodexPlan } from "@minsky/domain/capacity/codex-client";
import { collectCodexQuota } from "@minsky/domain/capacity/codex-quota";
import { liveAccountDeps } from "@minsky/domain/capacity/live-account";
import { withRecentHistory } from "@minsky/domain/capacity/recent-history";
import { readResetHistory } from "@minsky/domain/capacity/reset-history";
import { matchResetInterval } from "@minsky/domain/capacity/reset-interval";
import { parseResetJournal, parseSupervisorPace } from "@minsky/domain/capacity/reset-journal";
import { localAccount } from "../src/commands/ops/codex-identity";
import { readPrivateReset, writePrivateReset } from "../src/commands/ops/reset-store";
import { readResetCache } from "./codex-reset-io";
import { runPrivateAssessment, type ResetInputs } from "./reset-assessment";
import { readResetHost } from "./reset-host";

const localRead: ResetInputs["direct"] = async (key) => {
  const { readCodexMeta, deadlineMs } = liveAccountDeps();
  const client = { read: readCodexLimits, readMeta: readCodexMeta, deadlineMs };
  const [snapshot, localPlan] = await Promise.all([
    collectCodexQuota(client, null, Date.now),
    readCodexPlan(AbortSignal.timeout(deadlineMs)),
  ]);
  if (snapshot.kind !== "collected" || !snapshot.proof.matches(key) || snapshot.accountRef !== key)
    return null;
  return {
    direct: snapshot.readings,
    matched: true,
    localPlan,
    plan: snapshot.livePlan?.observed ?? snapshot.readings[0]?.planType ?? null,
    availableResetCredits: snapshot.availableResetCredits,
  };
};

async function readNativeEvent(id: string, rateLimitAt: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const home = process.env.CODEX_HOME?.trim() ? process.env.CODEX_HOME : join(homedir(), ".codex");
  const reader = createCodexSessionReader({
    sessionsRoot: join(home, "sessions"),
    fs: nodeLocalFs,
    rateLimitAt,
  });
  const meta = await reader.readMetaLine(id, signal);
  const line = await reader.readLatestRateLimitLine(id, signal);
  return { meta, line };
}

export function privateInputs(): ResetInputs {
  return {
    now: Date.now,
    owner: localAccount,
    source: () => readResetCache(),
    previous: () => readPrivateReset("pace", parseResetJournal),
    review: () => readPrivateReset("review", parseReviewEvidence),
    supervisor: () => readPrivateReset("applied", parseSupervisorPace),
    direct: localRead,
    passive: (key, interval) =>
      withRecentHistory((sql) => {
        // All selected native batches share one timeout, even with a comparison.
        const signal = AbortSignal.timeout(DEFAULT_DEADLINE_MS);
        return readResetHistory(
          sql,
          key,
          Date.now(),
          (id, at) => readNativeEvent(id, at, signal),
          interval
        );
      }),
    match: matchResetInterval,
    host: () => readResetHost(),
    save: (record) => writePrivateReset("pace", record, parseResetJournal),
  };
}

if (import.meta.main) {
  process.exitCode = await runPrivateAssessment(
    process.env.CAPACITY_OPS,
    Bun.argv.slice(2),
    privateInputs()
  );
}
