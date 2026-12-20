/**
 * Capacity state derivation (mt#5501).
 *
 * `applyFrame(prior, frame)` folds one collector frame into per-account allowance
 * records. It reads no clock: what a frame changes depends only on the frame's
 * own timestamps, so replaying or reordering frames cannot make state depend on
 * when the replay ran. Assessment against a moment in time lives in `assess.ts`.
 *
 * Rules that hold the shape together:
 *
 * - **Accounts are separate records.** Allowances nest under an account keyed by
 *   `[provider, accountRef]`, so no lookup path crosses accounts. Keys are
 *   JSON-encoded tuples, which no delimiter in an account reference can collide.
 * - **Epochs move on evidence only.** A confirmed reset with a later `confirmedAt`
 *   than the current boundary advances that key's epoch by one. A falling value,
 *   a moved `resetAt` or an undated reading never does — a scoped redemption may
 *   leave the weekly `resetAt` unchanged, so the epoch cannot be derived from it.
 * - **Every stored reading carries its own epoch.** It is the number of accepted
 *   boundaries at or before its `observedAt`, re-derived when a boundary arrives,
 *   so history keeps window identity across consecutive resets. Undated readings
 *   have no epoch.
 * - **Current means latest dated, within the epoch.** A reading from an earlier
 *   epoch, older than the source's current reading, or undated while a dated one
 *   exists goes to history and never becomes current.
 * - **Replay is a no-op.** A reading already held (current or history) is ignored,
 *   timestamps advance by `max`, and answers sharing a receipt millisecond
 *   intersect their membership, so applying the same frames twice yields the same
 *   state.
 * - **Rejection is whole.** A rejected frame changes no allowance; a truncated one
 *   only marks the bound account's collector as interrupted.
 */
import { normalizeFrame } from "./normalize";
import type {
  AccountRecord,
  AccountRef,
  AllowanceKey,
  AllowanceRecord,
  ApplyOutcome,
  Availability,
  CapacityState,
  EpochObservation,
  HistoryPlacement,
  LatestAnswer,
  NormalizedFrame,
  Observation,
  ProviderFrame,
  QuarantineEntry,
  ResetEvidence,
} from "./types";

export function emptyCapacityState(): CapacityState {
  return { accounts: {}, quarantine: [] };
}

export function accountKeyOf(account: AccountRef): string {
  return JSON.stringify([account.provider, account.accountRef]);
}

export function allowanceKeyOf(key: AllowanceKey): string {
  return JSON.stringify([key.limitId, key.scope, key.durationMinutes]);
}

/**
 * Source names are arbitrary strings from collectors, so records keyed by them
 * are read with own-property checks and written with `Object.fromEntries`
 * (which defines data properties). Plain indexing would resolve `constructor`
 * or `toString` from the prototype, and assigning `__proto__` would replace the
 * prototype instead of storing an entry.
 */
export function ownValue<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function withEntry<T>(
  record: Readonly<Record<string, T>>,
  key: string,
  value: T
): Record<string, T> {
  return Object.fromEntries([...Object.entries(record), [key, value]]);
}

/** Number of accepted reset boundaries at or before `at` — the epoch a reading belongs to. */
function epochAt(boundaries: readonly number[], at: number): number {
  return boundaries.filter((boundary) => boundary <= at).length;
}

function classify(boundaries: readonly number[], obs: Observation): EpochObservation {
  return { ...obs, epoch: obs.observedAt === null ? null : epochAt(boundaries, obs.observedAt) };
}

function sameReading(a: Observation, b: Observation): boolean {
  return (
    a.source === b.source &&
    a.usedPercent === b.usedPercent &&
    a.observedAt === b.observedAt &&
    a.resetAt === b.resetAt &&
    a.share === b.share
  );
}

function holds(record: AllowanceRecord, obs: Observation): boolean {
  const current = ownValue(record.latestBySource, obs.source);
  return (
    (current !== undefined && sameReading(current, obs)) ||
    (record.undated !== null && sameReading(record.undated, obs)) ||
    record.history.some((entry) => sameReading(entry.observation, obs))
  );
}

function newAllowance(key: AllowanceKey): AllowanceRecord {
  return {
    key,
    boundaries: [],
    latestBySource: {},
    undated: null,
    history: [],
  };
}

function toHistory(
  record: AllowanceRecord,
  observation: EpochObservation,
  placement: HistoryPlacement
): AllowanceRecord {
  return { ...record, history: [...record.history, { observation, placement }] };
}

/**
 * Accepts a boundary later than every existing one, then re-derives each stored
 * reading's epoch: a reading observed at or after the new boundary but received
 * before its evidence moves into the new epoch. Older or replayed evidence is a
 * no-op, so boundaries only ever append.
 */
function applyReset(record: AllowanceRecord, confirmedAt: number): AllowanceRecord {
  const latestBoundary = record.boundaries.at(-1);
  if (latestBoundary !== undefined && confirmedAt <= latestBoundary) return record;

  const boundaries = [...record.boundaries, confirmedAt];
  const current = boundaries.length;
  const entries = Object.entries(record.latestBySource).map(
    ([source, obs]) => [source, classify(boundaries, obs)] as const
  );
  const kept = Object.fromEntries(entries.filter(([, obs]) => obs.epoch === current));
  const history = record.history.map((entry) => ({
    ...entry,
    observation: classify(boundaries, entry.observation),
  }));
  for (const [, obs] of entries) {
    if (obs.epoch !== current) history.push({ observation: obs, placement: "pre-epoch" });
  }
  if (record.undated !== null) history.push({ observation: record.undated, placement: "undated" });

  return { ...record, boundaries, latestBySource: kept, undated: null, history };
}

function applyObservation(record: AllowanceRecord, reading: Observation): AllowanceRecord {
  if (holds(record, reading)) return record;
  const obs = classify(record.boundaries, reading);

  if (obs.epoch === null) {
    const canHold =
      record.undated === null &&
      record.boundaries.length === 0 &&
      Object.keys(record.latestBySource).length === 0;
    return canHold ? { ...record, undated: obs } : toHistory(record, obs, "undated");
  }

  if (obs.epoch < record.boundaries.length) return toHistory(record, obs, "pre-epoch");

  const existing = ownValue(record.latestBySource, obs.source);
  // latestBySource only ever holds dated readings.
  if (
    existing !== undefined &&
    (existing.observedAt ?? -Infinity) >= (obs.observedAt ?? -Infinity)
  ) {
    return toHistory(record, obs, "superseded");
  }

  let next: AllowanceRecord = {
    ...record,
    latestBySource: withEntry(record.latestBySource, obs.source, obs),
    undated: null,
  };
  if (existing !== undefined) next = toHistory(next, existing, "superseded");
  if (record.undated !== null) next = toHistory(next, record.undated, "undated");
  return next;
}

function setAvailability(
  record: AccountRecord,
  availability: Availability,
  at: number
): AccountRecord {
  return at >= record.availabilityAt ? { ...record, availability, availabilityAt: at } : record;
}

function applyToAccount(prior: AccountRecord | undefined, frame: NormalizedFrame): AccountRecord {
  const base: AccountRecord = prior ?? {
    account: frame.account,
    availability: frame.status,
    availabilityAt: frame.receivedAt,
    latestAnswer: null,
    allowances: {},
  };
  const allowances: Record<string, AllowanceRecord> = { ...base.allowances };
  const recordFor = (key: AllowanceKey) => allowances[allowanceKeyOf(key)] ?? newAllowance(key);

  const resets: ResetEvidence[] = [...frame.resets].sort((a, b) => a.confirmedAt - b.confirmedAt);
  for (const reset of resets) {
    allowances[allowanceKeyOf(reset.key)] = applyReset(recordFor(reset.key), reset.confirmedAt);
  }

  for (const obs of frame.observations) {
    allowances[allowanceKeyOf(obs.key)] = applyObservation(recordFor(obs.key), obs);
  }

  const named = [...new Set(frame.observations.map((obs) => allowanceKeyOf(obs.key)))].sort();
  return {
    ...setAvailability(base, frame.status, frame.receivedAt),
    latestAnswer:
      frame.status === "answered"
        ? nextLatestAnswer(base.latestAnswer, frame.receivedAt, named)
        : base.latestAnswer,
    allowances,
  };
}

/** A later answer replaces membership; answers at the same millisecond intersect it. */
function nextLatestAnswer(
  prior: LatestAnswer | null,
  receivedAt: number,
  named: readonly string[]
): LatestAnswer {
  if (prior === null || receivedAt > prior.receivedAt) return { receivedAt, allowanceKeys: named };
  if (receivedAt < prior.receivedAt) return prior;
  return { receivedAt, allowanceKeys: prior.allowanceKeys.filter((key) => named.includes(key)) };
}

function withQuarantine(state: CapacityState, entry: QuarantineEntry): CapacityState {
  const present = state.quarantine.some(
    (q) =>
      q.provider === entry.provider &&
      q.receivedAt === entry.receivedAt &&
      q.reason === entry.reason
  );
  return present ? state : { ...state, quarantine: [...state.quarantine, entry] };
}

export function applyFrame(
  prior: CapacityState,
  frame: ProviderFrame
): { readonly state: CapacityState; readonly outcome: ApplyOutcome } {
  const result = normalizeFrame(frame);

  if (result.kind === "quarantined") {
    const entry = { provider: frame.provider, receivedAt: frame.receivedAt, reason: result.reason };
    return { state: withQuarantine(prior, entry), outcome: result };
  }

  if (result.kind === "rejected") {
    const outcome: ApplyOutcome = { kind: "rejected", reason: result.reason };
    const key = result.account === null ? null : accountKeyOf(result.account);
    const existing = key === null ? undefined : prior.accounts[key];
    if (result.reason !== "truncated" || key === null || existing === undefined) {
      return { state: prior, outcome };
    }
    const interrupted = setAvailability(existing, "interrupted", frame.receivedAt);
    return { state: { ...prior, accounts: { ...prior.accounts, [key]: interrupted } }, outcome };
  }

  const key = accountKeyOf(result.frame.account);
  const account = applyToAccount(prior.accounts[key], result.frame);
  return {
    state: { ...prior, accounts: { ...prior.accounts, [key]: account } },
    outcome: { kind: "applied" },
  };
}

export function applyFrames(prior: CapacityState, frames: readonly ProviderFrame[]): CapacityState {
  return frames.reduce((state, frame) => applyFrame(state, frame).state, prior);
}
