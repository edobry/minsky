/**
 * An offline illustration, never a dispatcher. Each tick is one minute. Workers finish their
 * reservations even when an area pauses. All allowances are hypothetical *additional starts*
 * after outside commitments. Neither percentages nor estimates from different pools are added.
 */
export function isRegisterLabel(value: string): boolean {
  return value.length > 0 && value.trim() === value && !/[\r\n\0]/.test(value);
}

export function isAreaOrder(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    new Set(value).size === value.length &&
    value.every((item) => typeof item === "string" && isRegisterLabel(item))
  );
}

export const TRIAL_MINUTES = 60;
export const MODEL_GROUPS = ["Codex", "Claude", "Gemini", "Other"] as const;
export type ModelGroup = (typeof MODEL_GROUPS)[number];
export type AllocationPolicy = "rank" | "equal" | "weighted";
export interface TrialArea {
  key: string;
  group: ModelGroup;
  /** Optional explicit model within the group. An empty name uses group limits alone. */
  model: string;
  weight: number;
  /** Minutes already served before this trial. */
  recent: number;
  /** Minutes left on one existing worker. Zero means none. */
  running: number;
  jobs: number;
  minutes: number;
  /** Minimum time between new starts in this area. */
  gap: number;
  paused: boolean;
  readyAt: number;
}
export interface TrialBudget {
  short: number;
  week: number;
}
/** Model caps are shared by name within a group, never between subscriptions. */
export function modelKey(group: ModelGroup, model: string): string {
  return `${group}/${model.trim().toLowerCase()}`;
}

export interface AreaTrial {
  slots: number;
  machine: number;
  hold: number;
  areas: TrialArea[];
  /** null means no usable reading. No assumed replenishment inside the trial. */
  pools: Record<ModelGroup, TrialBudget | null>;
  models: Map<string, TrialBudget | null>;
}

export type WaitReason =
  | "paused"
  | "empty"
  | "hold"
  | "dependency"
  | "gap"
  | "short"
  | "week"
  | "unknown"
  | "modelUnknown"
  | "modelShort"
  | "modelWeek"
  | "machine"
  | "slots"
  | "start";

export interface TrialResult {
  key: string;
  model: string;
  /** Minutes contributed by the worker already running at the beginning of the trial. */
  runningMinutes: number;
  /** Why the area does or does not start now, after other allocations in the same minute. */
  reason: WaitReason;
  starts: number[];
  /** Sum of minutes waiting over all eligible requests, including those still queued at the end. */
  eligibleWait: number;
  /** Includes the overlap of existing and newly started work with this hour. */
  workerMinutes: number;
}

/** Editable examples only. No setting here is stored or used as a live limit. */
export function trialFor(order: readonly string[]): AreaTrial {
  const allowance = () => ({ short: 8, week: 12 });
  return {
    slots: 2,
    machine: 2,
    hold: 0,
    pools: { Codex: allowance(), Claude: allowance(), Gemini: allowance(), Other: allowance() },
    models: new Map(),
    areas: order.map((key) => ({
      key,
      group: "Codex",
      model: "",
      jobs: 3,
      minutes: 20,
      gap: 0,
      paused: false,
      readyAt: 0,
      recent: 0,
      running: 0,
      weight: 1,
    })),
  };
}

interface Queue {
  input: TrialArea;
  /** Undefined for an unpinned request. Null for a pin without a usable reading. */
  modelLimit: TrialBudget | null | undefined;
  result: TrialResult;
  charged: number;
  next: number;
  left: number;
}

function queueFor(input: TrialArea, models: AreaTrial["models"]): Queue {
  const model = input.model.trim();
  const runningMinutes = Math.min(input.running, TRIAL_MINUTES);
  return {
    input,
    modelLimit: model ? (models.get(modelKey(input.group, model)) ?? null) : undefined,
    result: {
      key: input.key,
      model,
      runningMinutes,
      reason: "empty",
      starts: [],
      eligibleWait: 0,
      workerMinutes: runningMinutes,
    },
    charged: input.recent + input.running,
    next: 0,
    left: input.jobs,
  };
}

function ineligible(
  queue: Queue,
  minute: number,
  hold: number,
  pool: TrialBudget | null
): WaitReason | null {
  if (queue.input.paused) return "paused";
  if (!queue.left) return "empty";
  if (minute < hold) return "hold";
  if (minute < queue.input.readyAt) return "dependency";
  if (minute < queue.next) return "gap";
  if (!pool) return "unknown";
  if (pool.short <= 0) return "short";
  if (pool.week <= 0) return "week";
  if (queue.modelLimit === null) return "modelUnknown";
  if (queue.modelLimit) {
    if (queue.modelLimit.short <= 0) return "modelShort";
    if (queue.modelLimit.week <= 0) return "modelWeek";
  }
  return null;
}

function score(queue: Queue, policy: AllocationPolicy): number {
  if (policy === "rank") return 0;
  return policy === "weighted" ? queue.charged / queue.input.weight : queue.charged;
}

/** On ties the earlier area wins. An idle area's place is open to any eligible borrower. */
export function previewAreas(trial: AreaTrial, policy: AllocationPolicy): { rows: TrialResult[] } {
  const models = structuredClone(trial.models);
  const queues = trial.areas.map((input) => queueFor(input, models));
  const pools = structuredClone(trial.pools);
  const limit = Math.min(trial.slots, trial.machine);
  let ends = queues.map(({ input }) => input.running);
  for (let minute = 0; minute < TRIAL_MINUTES; minute++) {
    ends = ends.filter((end) => end > minute);
    const blocked = (row: Queue) => ineligible(row, minute, trial.hold, pools[row.input.group]);
    while (ends.length < limit) {
      let winner: Queue | undefined;
      for (const row of queues) {
        if (blocked(row)) continue;
        if (!winner || score(row, policy) < score(winner, policy)) winner = row;
      }
      if (!winner) break;
      const { input, result } = winner;
      const pool = pools[input.group];
      if (!pool) throw new Error("Eligible work requires both allowances");
      // Reserve the full job before awarding another place, even at the same minute.
      pool.short--;
      pool.week--;
      if (winner.modelLimit) {
        winner.modelLimit.short--;
        winner.modelLimit.week--;
      }
      winner.charged += input.minutes;
      winner.left--;
      winner.next = minute + input.gap;
      ends.push(minute + input.minutes);
      result.starts.push(minute);
      result.workerMinutes += Math.min(input.minutes, TRIAL_MINUTES - minute);
    }
    for (const row of queues) {
      const reason = blocked(row);
      if (!reason) row.result.eligibleWait += row.left;
      if (minute === 0) {
        row.result.reason = row.result.starts.length
          ? "start"
          : (reason ?? (trial.machine < trial.slots ? "machine" : "slots"));
      }
    }
  }
  return { rows: queues.map((queue) => queue.result) };
}
