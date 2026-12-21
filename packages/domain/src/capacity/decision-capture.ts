/**
 * Capture of one decision observation, off the response path (mt#5644).
 *
 * The recommendation is complete before anything here touches storage. `startCapture` decides
 * synchronously and cheaply (opt-in, intent, id shape) and returns a truthful state; the write is
 * queued. A queued write runs on the next turn of the event loop, or synchronously from the
 * process `exit` event if the process ends first, so a CLI that prints and exits still records.
 * Every failure is contained: the advice is never changed, and a write that fails is reported
 * through {@link CaptureQueue.outcomes}, not thrown.
 *
 * States returned to the caller (never "recorded": at return time nothing has been written):
 * - `pending`: opted in, a write is queued under the returned ids
 * - `disabled`: telemetry is off here; no id was minted and nothing will be written
 * - `diagnostic`: the caller asked for a diagnostic read; nothing will be written
 * - `failed`: the opt-in check itself failed; nothing will be written
 * - `invalid-decision-id` / `invalid-attempt-id`: a supplied id is not a generated id shape
 */
import { ID_SHAPES, decisionIdForAttempt, mintId, type Observation } from "./decision-telemetry";
import {
  isTelemetryEnabled,
  openDecisionTelemetry,
  type AppendResult,
} from "./decision-telemetry-store";

export type CaptureState =
  | { readonly capture: "pending"; readonly decisionId: string; readonly attemptId: string }
  | {
      readonly capture:
        | "disabled"
        | "diagnostic"
        | "failed"
        | "invalid-decision-id"
        | "invalid-attempt-id";
    };

export type CaptureOutcome = AppendResult | { readonly status: "failed" };

export interface CaptureDeps {
  /** Synchronous, local opt-in check. */
  readonly enabled: () => boolean;
  /** Opens the store, appends and closes it. Throws on any failure. */
  readonly persist: (observation: Observation, continues: boolean) => AppendResult;
  /** Runs the job after the current call returns, and at process exit if it has not run. */
  readonly schedule: (job: () => void) => void;
  readonly onOutcome?: (outcome: CaptureOutcome) => void;
}

export interface CaptureRequest {
  readonly intent: "decide" | "diagnostic";
  readonly decisionId?: string;
  readonly attemptId?: string;
  /** Builds the sanitized observation for the ids this capture settled on. */
  readonly build: (ids: { decisionId: string; attemptId: string }) => Observation;
}

export function startCapture(request: CaptureRequest, deps: CaptureDeps): CaptureState {
  if (request.intent === "diagnostic") return { capture: "diagnostic" };
  if (request.decisionId !== undefined && !ID_SHAPES.decision.test(request.decisionId)) {
    return { capture: "invalid-decision-id" };
  }
  if (request.attemptId !== undefined && !ID_SHAPES.attempt.test(request.attemptId)) {
    return { capture: "invalid-attempt-id" };
  }
  try {
    if (!deps.enabled()) return { capture: "disabled" };
  } catch {
    // intentional-swallow: an opt-in check that throws can carry paths; capture is just off
    return { capture: "failed" };
  }
  const attemptId = request.attemptId ?? mintId("attempt");
  const continues = request.decisionId !== undefined;
  const decisionId = request.decisionId ?? decisionIdForAttempt(attemptId);
  deps.schedule(() => {
    let outcome: CaptureOutcome;
    try {
      outcome = deps.persist(request.build({ decisionId, attemptId }), continues);
    } catch {
      // intentional-swallow: storage errors can carry paths; only the state is kept
      outcome = { status: "failed" };
    }
    try {
      deps.onOutcome?.(outcome);
    } catch {
      // intentional-swallow: an observer failure cannot affect capture
    }
  });
  return { capture: "pending", decisionId, attemptId };
}

export interface CaptureQueue {
  readonly schedule: (job: () => void) => void;
  /** Runs every queued job now; idempotent. */
  readonly drain: () => void;
  readonly size: () => number;
}

/**
 * A queue that drains on the next event-loop turn and, once, from the process exit event. The
 * exit hook is registered lazily on first use so importing this module has no side effect.
 */
export function createCaptureQueue(
  onExit: (drain: () => void) => void = (drain) => {
    process.once("exit", drain);
  },
  later: (drain: () => void) => void = (drain) => {
    setImmediate(drain);
  }
): CaptureQueue {
  const jobs: Array<() => void> = [];
  let hooked = false;
  const drain = () => {
    for (let job = jobs.shift(); job !== undefined; job = jobs.shift()) {
      try {
        job();
      } catch {
        // intentional-swallow: jobs contain their own failures; this guards the drain loop
      }
    }
  };
  return {
    schedule(job) {
      jobs.push(job);
      if (!hooked) {
        hooked = true;
        onExit(drain);
      }
      later(drain);
    },
    drain,
    size: () => jobs.length,
  };
}

const liveQueue = createCaptureQueue();

/** Outcomes of live writes in this process, for diagnostics and tests; bounded. */
export const liveOutcomes: CaptureOutcome[] = [];
const MAX_REMEMBERED_OUTCOMES = 100;

export function liveCaptureDeps(env: NodeJS.ProcessEnv = process.env): CaptureDeps {
  return {
    enabled: () => isTelemetryEnabled(env),
    persist: (observation, continues) => {
      const store = openDecisionTelemetry({ env });
      if (store === null) throw new Error("telemetry disabled");
      try {
        return store.append(observation, { continues });
      } finally {
        store.close();
      }
    },
    schedule: liveQueue.schedule,
    onOutcome: (outcome) => {
      liveOutcomes.push(outcome);
      if (liveOutcomes.length > MAX_REMEMBERED_OUTCOMES) liveOutcomes.shift();
    },
  };
}
