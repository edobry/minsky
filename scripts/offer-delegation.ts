#!/usr/bin/env bun
/**
 * Local delegation offer for a supervisor (mt#5592). Asks the real local `capacity.recommend`
 * path, prints a short offer with a runnable adopt path and an override path, and records only
 * enum facts when decision telemetry is opted in. It launches nothing, schedules nothing and
 * messages nobody; the supervisor runs the printed command (or does not).
 *
 *   bun scripts/offer-delegation.ts offer --supervisor <label> [--kind <k> --size <s>] \
 *     [--decision-id <dec_...>] [--request '<json of capacity.recommend parameters>']
 *     Retry a decision with --decision-id; the same id inside --request is accepted, a
 *     different one is refused.
 *   bun scripts/offer-delegation.ts ack --decision-id <dec_...> --supervisor <label> \
 *     --choice adopt|override
 *     Acknowledge BEFORE launching the worker: a run is attributed only to acknowledgments
 *     recorded by its start time.
 *   bun scripts/offer-delegation.ts status --decision-id <dec_...> \
 *     [--manual-handoffs <n> --manual-request-to-start-minutes <m>]
 *
 * Needs a local caller: it reads this machine's signed-in clients exactly as
 * `minsky observability capacity recommend` does. See docs/conductor-delegation-offer.md.
 */
import "reflect-metadata";
import { readDecisionTelemetry } from "../packages/domain/src/capacity/decision-telemetry-store";
import {
  runAcknowledge,
  runOffer,
  runStatus,
  type FlowDeps,
  type FlowResult,
} from "../packages/domain/src/capacity/delegation-offer-flow";
import {
  openOfferStore,
  readOfferEvents,
} from "../packages/domain/src/capacity/delegation-offer-store";
import { readWorkerIntervals } from "../packages/domain/src/capacity/worker-interval-recorder";
import {
  liveRecommendDeps,
  parseRecommendParams,
  recommendFromLocal,
} from "../src/adapters/shared/commands/capacity-recommend";

const VALUE_FLAGS = new Set([
  "supervisor",
  "kind",
  "size",
  "request",
  "decision-id",
  "choice",
  "manual-handoffs",
  "manual-request-to-start-minutes",
]);

function parseFlags(argv: readonly string[]): Map<string, string> | null {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const name = (argv[i] ?? "").slice(2);
    const value = argv[i + 1];
    if (!(argv[i] ?? "").startsWith("--") || !VALUE_FLAGS.has(name) || value === undefined) {
      return null;
    }
    flags.set(name, value);
  }
  return flags;
}

const liveFlow = (): FlowDeps => ({
  recommend: async (request) => {
    const params = parseRecommendParams(request);
    if (params === null) throw new Error("bad-request");
    return recommendFromLocal(params, liveRecommendDeps(), { kind: "local", env: process.env });
  },
  openOffers: () => openOfferStore(),
  readOffers: () => readOfferEvents(),
  readIntervals: () => readWorkerIntervals(),
  readTelemetry: () => readDecisionTelemetry(),
  now: () => Date.now(),
});

export async function main(argv: readonly string[], deps: FlowDeps): Promise<FlowResult> {
  const [command, ...rest] = argv;
  const flags = parseFlags(rest);
  if (flags === null) return { exitCode: 2, output: "bad-arguments" };
  if (command === "offer") {
    let request: Record<string, unknown> = {};
    if (flags.has("request")) {
      try {
        request = JSON.parse(flags.get("request") as string) as Record<string, unknown>;
      } catch {
        // intentional-swallow: parse errors can echo the input; only a fixed code is reported
        return { exitCode: 2, output: "bad-request" };
      }
    }
    try {
      return await runOffer(
        {
          supervisor: flags.get("supervisor") ?? "",
          request,
          ...(flags.has("decision-id") ? { decisionId: flags.get("decision-id") as string } : {}),
          ...(flags.has("kind") ? { kind: flags.get("kind") as string } : {}),
          ...(flags.has("size") ? { size: flags.get("size") as string } : {}),
        },
        deps
      );
    } catch {
      // intentional-swallow: collector and parse errors can carry paths; a fixed code is shown
      return { exitCode: 2, output: "offer-failed" };
    }
  }
  if (command === "ack") {
    return runAcknowledge(
      {
        decisionId: flags.get("decision-id") ?? "",
        supervisor: flags.get("supervisor") ?? "",
        choice: flags.get("choice") ?? "",
      },
      deps
    );
  }
  if (command === "status") {
    const handoffs = Number(flags.get("manual-handoffs"));
    const minutes = Number(flags.get("manual-request-to-start-minutes"));
    const manual =
      flags.has("manual-handoffs") && flags.has("manual-request-to-start-minutes")
        ? Number.isFinite(handoffs) && Number.isFinite(minutes)
          ? { handoffs, requestToStartMs: minutes * 60_000 }
          : null
        : undefined;
    if (manual === null) return { exitCode: 2, output: "bad-arguments" };
    try {
      return runStatus(
        {
          decisionId: flags.get("decision-id") ?? "",
          ...(manual === undefined ? {} : { manual }),
        },
        deps
      );
    } catch {
      // intentional-swallow: storage errors can carry paths; a fixed code is shown
      return { exitCode: 2, output: "status-failed" };
    }
  }
  return { exitCode: 2, output: "usage: offer | ack | status" };
}

if (import.meta.main) {
  const result = await main(process.argv.slice(2), liveFlow());
  (result.exitCode === 0 ? console.log : console.error)(result.output);
  process.exit(result.exitCode);
}
