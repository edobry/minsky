#!/usr/bin/env bun
/**
 * Read-only report of recorded worker intervals (mt#5631). Creates and writes nothing, makes
 * no network call and reads no credential. Egress: stdout only. Cold start (no file) is an
 * empty report, not an error.
 *
 *   bun scripts/report-worker-intervals.ts                       coverage of everything recorded
 *   bun scripts/report-worker-intervals.ts --decision-id <id>    intervals joined to one decision
 *
 * No account is known here, so coverage never counts an interval as exclusive; the demand
 * proposal (`scripts/propose-capacity-demand.ts`) does that check against the live account.
 */
import { readWorkerIntervals } from "../packages/domain/src/capacity/worker-interval-recorder";
import {
  attributeIntervals,
  intervalsForDecision,
} from "../packages/domain/src/capacity/worker-intervals";

const args = process.argv.slice(2);
const at = args.indexOf("--decision-id");
const decisionId = at >= 0 ? args[at + 1] : undefined;
if (args.length > 0 && (at < 0 || args.length !== 2 || decisionId === undefined)) {
  console.error("bad-arguments");
  process.exit(2);
}
try {
  const { records, corruptEvents, inconsistentEvents } = readWorkerIntervals();
  console.log(
    JSON.stringify(
      decisionId === undefined
        ? {
            coverage: attributeIntervals(
              records,
              null,
              Date.now(),
              corruptEvents,
              inconsistentEvents
            ).coverage,
          }
        : { decisionId, intervals: intervalsForDecision(records, decisionId) },
      null,
      2
    )
  );
} catch {
  // intentional-swallow: storage errors can carry paths; only a fixed code is reported
  console.error("report-failed");
  process.exit(2);
}
