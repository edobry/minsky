/**
 * Reproducible check of the dispatch ledger (mt#5584) on SYNTHETIC data only.
 * In-memory, no files, no network, no credentials. Prints the baseline JSON.
 *
 *   bun scripts/replay-dispatch-ledger.ts
 */
import {
  DispatchLedger,
  MemoryLedgerStore,
  baselineMetrics,
} from "../packages/domain/src/capacity/dispatch-ledger";

let t = Date.UTC(2026, 11, 20, 12);
const ledger = new DispatchLedger(new MemoryLedgerStore(), () => t);
const sonnet = { provider: "anthropic", model: "claude-sonnet-5-5" } as const;

ledger.recordDecision({
  decisionId: "demo-1",
  mode: "recommended",
  request: { taskRef: "mt#1", kind: "implementation", estimate: { tokens: 1000 } },
  alternatives: [{ ...sonnet, fit: "fits" }],
  recommended: sonnet,
  chosen: sonnet,
  overrideReasons: [],
  evidenceAt: t - 60_000,
});
// The same acknowledgment replayed five times is one acknowledgment and zero starts.
for (let i = 0; i < 5; i++) ledger.acknowledge("demo-1", "ack-1", true);
t += 60_000;
ledger.recordLaunch("demo-1", "launch-1");
t += 600_000;
ledger.recordCompletion("demo-1", {
  completionId: "done-1",
  outcome: "success",
  waitedMs: 0,
  interventions: 0,
  usage: {
    source: "claude-consumption",
    observedFrom: t - 660_000,
    observedTo: t,
    tokens: 1200,
    costUsd: 0,
    tokensComplete: true,
    costComplete: true,
  },
});

console.log(
  JSON.stringify(
    { baseline: baselineMetrics(ledger.records()), records: ledger.records() },
    null,
    2
  )
);
