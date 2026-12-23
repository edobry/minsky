#!/usr/bin/env bun
/**
 * Local delegation offer for a supervisor (mt#5592). Asks the real local `capacity.recommend`
 * path, prints a short offer with a runnable adopt path and an override path, and records only
 * enum facts when decision telemetry is opted in. It launches nothing, schedules nothing and
 * messages nobody; the supervisor runs the printed command (or does not).
 *
 *   bun scripts/offer-delegation.ts offer --supervisor <label> [--kind <k> --size <s>] \
 *     [--decision-id <dec_...>] [--request '<json of capacity.recommend parameters>'] \
 *     [--surplus '<json>' | --surplus-file <path>]
 *     Retry a decision with --decision-id; the same id inside --request is accepted, a
 *     different one is refused. --surplus appends pre-renewal surplus advice (mt#5693).
 *   bun scripts/offer-delegation.ts ack --decision-id <dec_...> --supervisor <label> \
 *     --choice adopt|override
 *     Acknowledge BEFORE launching the worker: a run is attributed only to acknowledgments
 *     recorded by its start time.
 *   bun scripts/offer-delegation.ts status --decision-id <dec_...> \
 *     [--manual-handoffs <n> --manual-request-to-start-minutes <m>]
 *
 * Pre-renewal surplus (mt#5693), all with --surplus '<json>' or --surplus-file <path>:
 *   surplus-preview --supervisor <label>   read-only; records nothing
 *   surplus --supervisor <label>           advice, deduplicated per supervisor and job
 *   claim --supervisor <label>             atomic re-check and reservation before launching
 *   release --supervisor <label> --claim-id <clm_...>
 *
 * Needs a local caller: it reads this machine's signed-in clients exactly as
 * `minsky observability capacity recommend` does. See docs/conductor-delegation-offer.md.
 */
import "reflect-metadata";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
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
import {
  openSurplusStore,
  readSurplusEvents,
} from "../packages/domain/src/capacity/surplus-claim-store";
import {
  runClaim,
  runRelease,
  runSurplusAdvice,
  runSurplusPreview,
  type SurplusDeps,
} from "../packages/domain/src/capacity/surplus-opportunity-flow";
import { parseSurplusInput } from "../packages/domain/src/capacity/surplus-opportunity";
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
  "surplus",
  "surplus-file",
  "claim-id",
]);
const BAD_SURPLUS = "bad-surplus-input";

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

const liveSurplus = (): SurplusDeps => ({
  openStore: () => openSurplusStore(),
  readEvents: () => readSurplusEvents(),
  now: () => Date.now(),
  newClaimId: () => `clm_${randomBytes(8).toString("hex")}`,
});

/** The surplus JSON, `undefined` when not given, or null when unreadable. */
function surplusInput(flags: Map<string, string>): unknown {
  try {
    if (flags.has("surplus")) return JSON.parse(flags.get("surplus") as string);
    if (flags.has("surplus-file")) {
      return JSON.parse(readFileSync(flags.get("surplus-file") as string, "utf8"));
    }
  } catch {
    // intentional-swallow: parse and read errors can echo input or paths; a fixed code is shown
    return null;
  }
  return undefined;
}

async function runSurplusCommand(
  command: string,
  flags: Map<string, string>,
  surplus: SurplusDeps,
  /** Already read and checked by the caller, so the file is not read a second time. */
  read?: unknown
): Promise<FlowResult | null> {
  const supervisor = flags.get("supervisor") ?? "";
  if (command === "release") {
    return runRelease({ supervisor, claimId: flags.get("claim-id") ?? "" }, surplus);
  }
  if (!["surplus-preview", "surplus", "claim"].includes(command)) return null;
  const input = read === undefined ? surplusInput(flags) : read;
  if (input === null || input === undefined) return { exitCode: 2, output: BAD_SURPLUS };
  try {
    if (command === "surplus-preview") return runSurplusPreview({ supervisor, input }, surplus);
    if (command === "surplus") return await runSurplusAdvice({ supervisor, input }, surplus);
    return await runClaim({ supervisor, input }, surplus);
  } catch {
    // intentional-swallow: storage errors can carry paths; a fixed code is shown
    return { exitCode: 2, output: "surplus-failed" };
  }
}

async function runOfferCommand(
  flags: Map<string, string>,
  deps: FlowDeps,
  surplus: SurplusDeps
): Promise<FlowResult> {
  let request: Record<string, unknown> = {};
  if (flags.has("request")) {
    try {
      request = JSON.parse(flags.get("request") as string) as Record<string, unknown>;
    } catch {
      // intentional-swallow: parse errors can echo the input; only a fixed code is reported
      return { exitCode: 2, output: "bad-request" };
    }
  }
  const extra = surplusInput(flags);
  // Validate the whole surplus input before the offer records anything, so a rejected invocation
  // leaves no delivered notice behind.
  if (extra === null || (extra !== undefined && parseSurplusInput(extra) === null)) {
    return { exitCode: 2, output: BAD_SURPLUS };
  }
  let offered: FlowResult;
  try {
    offered = await runOffer(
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
  if (extra === undefined || offered.exitCode !== 0) return offered;
  const advice = await runSurplusCommand("surplus", flags, surplus, extra);
  if (advice === null) return offered;
  return {
    exitCode: advice.exitCode,
    output: `${offered.output}\n${advice.output}`,
  };
}

export async function main(
  argv: readonly string[],
  deps: FlowDeps,
  surplus: SurplusDeps = liveSurplus()
): Promise<FlowResult> {
  const [command, ...rest] = argv;
  const flags = parseFlags(rest);
  if (flags === null) return { exitCode: 2, output: "bad-arguments" };
  if (command === "offer") return runOfferCommand(flags, deps, surplus);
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
  const surplusResult =
    command === undefined ? null : await runSurplusCommand(command, flags, surplus);
  if (surplusResult !== null) return surplusResult;
  return {
    exitCode: 2,
    output: "usage: offer | ack | status | surplus-preview | surplus | claim | release",
  };
}

if (import.meta.main) {
  const result = await main(process.argv.slice(2), liveFlow());
  (result.exitCode === 0 ? console.log : console.error)(result.output);
  process.exit(result.exitCode);
}
