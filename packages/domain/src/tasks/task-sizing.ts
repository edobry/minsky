import type { SystemEventInput } from "../storage/schemas/system-events-schema";
import { DEFAULT_LIST_CAP } from "../utils/list-pagination";
import { TaskStatus } from "./taskConstants";
import {
  capacityV1,
  SIZING_VERSION,
  sizingFits,
  sizingMedians,
  workerHistory,
} from "./task-sizing-calibration";
import { sizingFeatures, type SizingInput, type SizingRejection } from "./task-sizing-features";
import { demandBand, demandPrediction, type DemandInputs } from "./task-sizing-model";

export type SizingReader = (ids: readonly string[]) => Promise<ReadonlyMap<string, SizingInput>>;

const common = { version: SIZING_VERSION, advisory: true } as const;
const unit = "sonnet-input-equivalent";

/** Return once per result, never once per row. Worker medians are reference
 * populations. A worker's previous assignments were not randomized. */
export const sizingReference = {
  ...common,
  before: sizingFits.workload.before,
  source: "minsky-implementation",
  unit,
  target: "first-claude-implementer",
  byWorker: workerHistory,
  breadthLimits: sizingFits.breadth.boundaries,
  workloadLimits: sizingFits.workload.boundaries,
} as const;

// Save once in the READY event. This is conditional on a model already
// being known. It offers no counterfactual about a different assignment.
export const sizingComparison = {
  ...sizingReference,
  method: "model-median-v1",
  medians: sizingMedians,
  capacity: capacityV1,
} as const;

type Reason =
  | SizingRejection
  | "missing-task"
  | "unsupported-source"
  | "unavailable"
  | "batch-limit"
  | "stale-transition";

function abstain(reason: Reason) {
  return { ...common, state: "abstained", reason } as const;
}

function projection(inputs: DemandInputs, target: keyof typeof sizingFits) {
  const { model, support, boundaries } = sizingFits[target];
  const prediction = demandPrediction(inputs, model);
  const estimate = Math.max(1, prediction.estimate);
  return {
    ...prediction,
    estimate,
    low: Math.max(1, prediction.low),
    high: Math.max(1, prediction.high),
    size: demandBand(estimate, boundaries),
    unit: target === "breadth" ? "opening-pr-files" : unit,
    support,
  } as const;
}

/** Scope observed at PR opening and price-weighted usage are different
 * targets. Neither is a probability of success, quota, time, or user value. */
export function assessTask(input: SizingInput) {
  const features = sizingFeatures(input);
  if ("reason" in features) return abstain(features.reason);
  const { fingerprint, ...complexity } = features;
  return {
    ...common,
    state: "estimated",
    confidence: "low",
    fingerprint,
    complexity,
    breadth: projection(complexity, "breadth"),
    workload: projection(complexity, "workload"),
  } as const;
}

export type TaskSizing = ReturnType<typeof assessTask>;

/** The caller supplies IDs only after project scope, filters and pagination.
 * A larger explicit list limit never causes an unbounded text read. */
export async function estimateTasks(
  ids: readonly string[],
  read: SizingReader,
  atReady = false
): Promise<ReadonlyMap<string, TaskSizing>> {
  const result = new Map<string, TaskSizing>();
  const selected: string[] = [];
  for (const id of new Set(ids)) {
    if (!/^mt#\d+$/.test(id)) result.set(id, abstain("unsupported-source"));
    else if (selected.length >= DEFAULT_LIST_CAP) result.set(id, abstain("batch-limit"));
    else selected.push(id);
  }
  if (!selected.length) return result;
  let rows: ReadonlyMap<string, SizingInput>;
  try {
    rows = await read(selected);
  } catch {
    for (const id of selected) result.set(id, abstain("unavailable"));
    return result;
  }
  for (const id of selected) {
    try {
      const row = rows.get(id);
      if (!row) result.set(id, abstain("missing-task"));
      else if (atReady && row.status !== TaskStatus.READY)
        result.set(id, abstain("stale-transition"));
      else result.set(id, assessTask(row));
    } catch {
      // A bad row cannot suppress its siblings or surface raw spec text.
      result.set(id, abstain("unavailable"));
    }
  }
  return result;
}

/** Keep the forecast in the status event itself. No follow-up write or job. */
export async function sizingAtReady(
  event: SystemEventInput,
  read: SizingReader
): Promise<SystemEventInput> {
  if (event.eventType !== "task.status_changed") return event;
  const { relatedTaskId: id, payload } = event;
  if (
    !id ||
    payload.taskId !== id ||
    payload.newStatus !== TaskStatus.READY ||
    typeof payload.previousStatus !== "string" ||
    payload.previousStatus === TaskStatus.READY
  ) {
    return event;
  }
  const sizing = (await estimateTasks([id], read, true)).get(id);
  return {
    ...event,
    payload: { ...payload, sizing, ...(sizing?.state === "estimated" && { sizingComparison }) },
  };
}
