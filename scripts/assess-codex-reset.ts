#!/usr/bin/env bun
/** Private part of the enrolled local check. Only the separate public reader contacts trackers. */
import { readLocalResetHistory } from "../src/commands/ops/codex-reset-history";
import { parseReviewEvidence } from "@minsky/domain/capacity/reset-budget";
import { readCodexLimits, readCodexPlan } from "@minsky/domain/capacity/codex-client";
import { parseCodexPage } from "@minsky/domain/capacity/codex-observation";
import { collectCodexQuota } from "@minsky/domain/capacity/codex-quota";
import { liveAccountDeps } from "@minsky/domain/capacity/live-account";
import { matchResetInterval } from "@minsky/domain/capacity/reset-interval";
import { parseResetJournal, parseSupervisorPace } from "@minsky/domain/capacity/reset-journal";
import { localAccount } from "../src/commands/ops/codex-identity";
import { parseSupervisorReceipt, parseReportBook } from "@minsky/domain/capacity/reset-receipts";
import {
  readPrivateReset,
  writePrivateReset,
  RESET_CACHE_LIMIT,
} from "../src/commands/ops/reset-store";
import { readResetCache } from "./codex-reset-io";
import { runPrivateAssessment, type ResetInputs } from "./reset-assessment";
import { readResetHost } from "./reset-host";

const localRead: ResetInputs["direct"] = async (key) => {
  const { readCodexMeta, deadlineMs } = liveAccountDeps();
  const client = { read: readCodexLimits, readMeta: readCodexMeta, deadlineMs };
  const snapshot = await collectCodexQuota(client, null, Date.now);
  if (snapshot.kind !== "collected" || !snapshot.proof.matches(key) || snapshot.accountRef !== key)
    return null;
  return {
    direct: snapshot.readings,
    matched: true,
    localPlan: null,
    plan: snapshot.livePlan?.observed ?? snapshot.readings[0]?.planType ?? null,
    availableResetCredits: snapshot.availableResetCredits,
  };
};

export function privateInputs(): ResetInputs {
  return {
    now: Date.now,
    owner: localAccount,
    source: () => readResetCache(),
    previous: () => readPrivateReset("pace", parseResetJournal),
    review: () => readPrivateReset("review", parseReviewEvidence),
    supervisor: () => readPrivateReset("applied", parseSupervisorPace),
    direct: localRead,
    readPlan: () => readCodexPlan(AbortSignal.timeout(liveAccountDeps().deadlineMs)),
    observations: {
      limit: RESET_CACHE_LIMIT,
      read: (page) =>
        readPrivateReset(page === undefined ? "observations" : { page }, parseCodexPage),
      write: (record, page) =>
        writePrivateReset(page === undefined ? "observations" : { page }, record, parseCodexPage),
    },
    passive: (key, interval) => readLocalResetHistory(key, Date.now, interval),
    match: matchResetInterval,
    host: () => readResetHost(),
    save: (record) => writePrivateReset("pace", record, parseResetJournal),
    reports: {
      limit: RESET_CACHE_LIMIT,
      book: () => readPrivateReset("reports", parseReportBook),
      receipt: () => readPrivateReset("receipt", parseSupervisorReceipt),
      save: (book) => writePrivateReset("reports", book, parseReportBook),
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
