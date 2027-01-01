#!/usr/bin/env bun
/** Private part of the enrolled local check. Only the separate public reader contacts trackers. */
import { readLocalResetHistory } from "../src/commands/ops/codex-reset-history";
import { parseReviewEvidence } from "@minsky/domain/capacity/reset-budget";
import { readCodexLimits, readCodexPlan } from "@minsky/domain/capacity/codex-client";
import { parseCodexPage, type CodexDirect } from "@minsky/domain/capacity/codex-observation";
import { collectCodexQuota, type CodexClient } from "@minsky/domain/capacity/codex-quota";
import { liveAccountDeps } from "@minsky/domain/capacity/live-account";
import { matchResetInterval } from "@minsky/domain/capacity/reset-interval";
import { parseResetJournal, parseSupervisorPace } from "@minsky/domain/capacity/reset-journal";
import { localAccount } from "../src/commands/ops/codex-identity";
import { parseSupervisorReceipt, parseReportBook } from "@minsky/domain/capacity/reset-receipts";
import {
  localCache,
  type ResetCacheIo,
  readPrivateReset,
  writePrivateReset,
  RESET_CACHE_LIMIT,
} from "../src/commands/ops/reset-store";
import { readResetCache } from "./codex-reset-io";
import { runPrivateAssessment, type ResetInputs } from "./reset-assessment";
import { readResetHost } from "./reset-host";

type PrivateSource = Pick<ResetInputs, "owner" | "now" | "host" | "passive"> & {
  client: CodexClient;
  cache: ResetCacheIo;
  readPlan: NonNullable<ResetInputs["readPlan"]>;
};

function liveSource(): PrivateSource {
  const { readCodexMeta, deadlineMs } = liveAccountDeps();
  return {
    now: Date.now,
    cache: localCache(),
    owner: localAccount,
    client: { read: readCodexLimits, readMeta: readCodexMeta, deadlineMs },
    readPlan: () => readCodexPlan(AbortSignal.timeout(deadlineMs)),
    passive: (key, interval) => readLocalResetHistory(key, Date.now, interval),
    host: () => readResetHost(),
  };
}

async function localRead(
  key: string,
  client: CodexClient,
  now: ResetInputs["now"]
): Promise<CodexDirect> {
  const snapshot = await collectCodexQuota(client, null, now);
  if (snapshot.kind !== "collected") {
    if (snapshot.reason === "identity-conflict") return { kind: "unavailable", reason: "changed" };
    return { kind: "unavailable", reason: snapshot.reason === "malformed" ? "invalid" : "client" };
  }
  if (!snapshot.proof.matches(key) || snapshot.accountRef !== key)
    return { kind: "unavailable", reason: "changed" };
  return {
    direct: snapshot.readings,
    matched: true,
    localPlan: null,
    plan: snapshot.livePlan?.observed ?? snapshot.readings[0]?.planType ?? null,
    availableResetCredits: snapshot.availableResetCredits,
  };
}

/** The scheduled entry stays on the original encoding through reader rollout.
 * Select the newer writer here only once every deployed reader accepts it. */
export function privateInputs(
  source: PrivateSource = liveSource(),
  encoding: "original" | "current-period" = "original"
): ResetInputs {
  const { cache, now, owner, client, readPlan, passive, host } = source;
  return {
    now,
    owner,
    source: () => readResetCache(cache),
    previous: () => readPrivateReset("pace", parseResetJournal, cache),
    review: () => readPrivateReset("review", parseReviewEvidence, cache),
    supervisor: () => readPrivateReset("applied", parseSupervisorPace, cache),
    direct: (key) => localRead(key, client, now),
    readPlan,
    observations: {
      limit: RESET_CACHE_LIMIT,
      read: (page) =>
        readPrivateReset(page === undefined ? "observations" : { page }, parseCodexPage, cache),
      write: (record, page) =>
        writePrivateReset(
          page === undefined ? "observations" : { page },
          record,
          parseCodexPage,
          cache
        ),
    },
    passive,
    match: matchResetInterval,
    host,
    save: (record) => {
      if (encoding === "current-period")
        return writePrivateReset("pace", record, parseResetJournal, cache);
      // Older readers reject the entire decision if they see any new key.
      const compatible = parseResetJournal(record);
      delete compatible.periodCandidate;
      delete compatible.currentPeriod;
      delete compatible.previousPeriod;
      return writePrivateReset("pace", compatible, parseResetJournal, cache);
    },
    reports: {
      limit: RESET_CACHE_LIMIT,
      book: () => readPrivateReset("reports", parseReportBook, cache),
      receipt: () => readPrivateReset("receipt", parseSupervisorReceipt, cache),
      save: (book) => writePrivateReset("reports", book, parseReportBook, cache),
    },
  };
}

if (import.meta.main) {
  process.exitCode = await runPrivateAssessment(
    process.env.CAPACITY_OPS,
    Bun.argv.slice(2),
    privateInputs()
  );
}
