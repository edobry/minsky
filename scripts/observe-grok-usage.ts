#!/usr/bin/env bun
/** Idle Grok observation for enrolled Ops. Never starts a model, sign-in, charge or reset. */
import { grokPlan } from "@minsky/domain/capacity/grok";
import { grokContinuity, readGrokIdentity } from "@minsky/domain/capacity/grok-identity";
import {
  applyGrokObservation,
  emptyGrokObservation,
  grokChangeForCoordinator,
  type GrokHolds,
  type GrokTrial,
} from "@minsky/domain/capacity/grok-observation";
import {
  acquireGrokRead,
  emptyGrokLifecycle,
  finishGrokRead,
} from "@minsky/domain/capacity/grok-observe-lifecycle";
import { grokInvocation } from "../src/adapters/shared/commands/grok-usage";
import {
  GROK_USAGE_MS,
  GROK_WHOAMI_MS,
  grokWhoamiInvocation,
  readOwnedGrok,
  type GrokOwnedResult,
} from "../src/adapters/shared/commands/grok-owned-read";
import {
  readGrokObservation,
  writeGrokObservation,
  type GrokStoreState,
} from "../src/commands/ops/grok-observation-store";

const OPEN_HOLDS: GrokHolds = { claude: "open", codex: "open", grok: "open" };

export interface GrokObserveIo {
  now(): number;
  read(): Promise<GrokStoreState | null>;
  write(state: GrokStoreState): Promise<void>;
  usage(): Promise<GrokOwnedResult>;
  whoami(): Promise<GrokOwnedResult>;
  holds?: GrokHolds;
  trial?: GrokTrial;
}

function combinedCleanup(usage: GrokOwnedResult, whoami: GrokOwnedResult) {
  if (usage.helperAlive === true || whoami.helperAlive === true) return "pending" as const;
  if (
    !usage.clientExited ||
    !whoami.clientExited ||
    usage.helperAlive !== false ||
    whoami.helperAlive !== false
  )
    return "missing" as const;
  return "witnessed" as const;
}

function publicView(state: GrokStoreState) {
  return {
    availability: state.availability,
    actionable: state.actionable,
    plan: state.observation.accepted?.plan ?? null,
    remainingFraction: state.observation.accepted?.remainingFraction ?? null,
    resetsAt: state.observation.accepted?.resetsAt ?? null,
    observedAt: state.observation.accepted?.observedAt ?? null,
    receivedAt: state.observation.accepted?.receivedAt ?? null,
    eligibleUntil: state.eligibleUntil,
    ownerPresent: state.ownerPresent,
    trial: state.trial,
    cleanup: state.lifecycle.cleanup,
    change: grokChangeForCoordinator(state.observation),
    holds: state.holds,
  };
}

export async function runGrokObservation(io: GrokObserveIo, mode: "tick" | "preview" = "tick") {
  const previous = mode === "tick" ? await io.read() : null;
  const started = io.now();
  const lifecycle = previous?.lifecycle ?? emptyGrokLifecycle();
  const acquired = acquireGrokRead(lifecycle, started);
  if (!acquired.allowed) {
    const held: GrokStoreState = {
      observation: previous?.observation ?? emptyGrokObservation(),
      lifecycle,
      holds: previous?.holds ?? io.holds ?? OPEN_HOLDS,
      availability: "unknown",
      actionable: false,
      eligibleUntil: previous?.eligibleUntil ?? null,
      ownerPresent: previous?.ownerPresent ?? false,
      trial: previous?.trial ?? "unknown",
    };
    return { spawned: false, state: held, view: publicView(held) };
  }
  const usage = await io.usage();
  const whoami = await io.whoami();
  const received = io.now();
  const finished = finishGrokRead(acquired.state, {
    clientExited: usage.clientExited && whoami.clientExited,
    helperAlive:
      usage.helperAlive === true || whoami.helperAlive === true
        ? true
        : usage.helperAlive === false && whoami.helperAlive === false
          ? false
          : null,
    interrupted: usage.interrupted || whoami.interrupted,
  });
  const identity = readGrokIdentity(whoami.stdout);
  const previousOwner = previous?.observation.accepted?.owner ?? null;
  const trial = io.trial ?? { kind: "unknown" as const };
  const holds = io.holds ?? previous?.holds ?? OPEN_HOLDS;
  const observed = applyGrokObservation(previous?.observation ?? emptyGrokObservation(), {
    now: received,
    receivedAt: received,
    owner: identity.owner,
    continuity: grokContinuity(previousOwner, identity),
    trial,
    cleanup:
      combinedCleanup(usage, whoami) === "witnessed"
        ? finished.cleanup
        : combinedCleanup(usage, whoami),
    plan: grokPlan(usage.stdout, received),
    holds,
  });
  const state: GrokStoreState = {
    observation: observed.state,
    lifecycle: finished.state,
    holds: observed.holds,
    availability: observed.availability,
    actionable: observed.actionable,
    eligibleUntil: observed.eligibleUntil,
    ownerPresent: Boolean(identity.owner),
    trial: trial.kind,
  };
  if (mode === "tick") await io.write(state);
  return { spawned: true, state, view: publicView(state) };
}

function liveIo(): GrokObserveIo {
  const find = (path: string) => Bun.which("grok", { PATH: path });
  return {
    now: Date.now,
    read: () => readGrokObservation(),
    write: (state) => writeGrokObservation(state),
    usage: async () => {
      const call = grokInvocation(process.env, find);
      if (!call) {
        return { stdout: null, clientExited: true, helperAlive: false, interrupted: false };
      }
      return readOwnedGrok(call, GROK_USAGE_MS);
    },
    whoami: async () => {
      const call = grokWhoamiInvocation(process.env, find);
      if (!call) {
        return { stdout: null, clientExited: true, helperAlive: false, interrupted: false };
      }
      return readOwnedGrok(call, GROK_WHOAMI_MS);
    },
  };
}

async function main() {
  const args = Bun.argv.slice(2);
  const preview = args.length === 1 && args[0] === "--preview";
  if (!preview && (args.length > 0 || process.env.CAPACITY_OPS !== "1")) {
    console.error("Use --preview to read Grok usage without changing the stored observation.");
    return 2;
  }
  const { view } = await runGrokObservation(liveIo(), preview ? "preview" : "tick");
  if (preview) console.log(JSON.stringify(view));
  return view.availability === "unknown" && view.cleanup !== "witnessed" ? 1 : 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch {
    // A host error may contain a local path. The supervisor records the nonzero exit.
    console.error("Could not observe Grok Build usage.");
    process.exitCode = 1;
  }
}
