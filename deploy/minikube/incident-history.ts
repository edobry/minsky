#!/usr/bin/env bun
/** Synthetic replay only. No live reader, disk writer or scheduled caller. */
import { INTERVAL, MINUTE, SECOND } from "./backup-alarm";
import { DEADLINE_MS } from "./incident";
import { report } from "./memory-budget";

const CADENCE = INTERVAL * SECOND;
const INCIDENT_MS = 89 * MINUTE;
// Include both endpoints of two back-to-back stalls the length of December 25.
export const WINDOW = 1 + Math.ceil((2 * INCIDENT_MS) / CADENCE);
const MAX_ATTEMPTS = 2 * WINDOW;
const KIB = 1024;
export const INPUT_BYTES = MAX_ATTEMPTS * KIB;
// Keep a separate set of anchors for replay at the start of a rotated window.
const ANCHORS = 4;
export const HISTORY_BYTES = (WINDOW + 2 * ANCHORS + 1) * KIB;
const INVALID = "Invalid input";
const EXITED = "exited";

type Failure = "timeout" | "unavailable";
type Reason =
  | Failure
  | "invalid-time"
  | "incomplete"
  | "initial"
  | "unscoped"
  | "lifetime"
  | "gap"
  | "interrupted"
  | "reset"
  | "compared";
type Delta = ReturnType<typeof report>["delta"];

function project(raw: unknown, atMs?: number) {
  const data =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const runtime = data.runtime === EXITED || data.runtime === "running" ? data.runtime : null;
  const pressure = data.hostPressure;
  const hostPressure =
    pressure === "normal" || pressure === "warning" || pressure === "critical" ? pressure : null;
  const { after, maxBytes } = report({
    maxBytes: data.maxBytes,
    after: {
      atMs: atMs ?? data.atMs,
      node: data.node,
      boot: data.boot,
      controller: data.controller,
      current: data.current,
      inactiveFile: data.inactiveFile,
      pressureUs: data.pressureUs,
      max: data.max,
      oom: data.oom,
      oomKill: data.oomKill,
      // The runtime can supply a default zero while a container is still running.
      exitCode: runtime === EXITED ? data.exitCode : null,
    },
  });
  if (!after) throw new Error(INVALID);
  return { sample: after, maxBytes, runtime, hostPressure };
}

type Reading = ReturnType<typeof project>;
type Row = Reading & {
  reason: Reason;
  elapsedMs: number | null;
  delta: Delta;
  complete: boolean;
};
type Boundary = {
  complete: boolean;
  lastGood: Reading | null;
  lastMeasured: Reading | null;
  previousLifetime: Reading | null;
  previousGood: Reading | null;
  lastExit:
    | (Pick<Reading["sample"], "atMs" | "node" | "exitCode"> & { runtime: typeof EXITED })
    | null;
  throughMs: number | null;
};
type History = {
  rows: Row[];
  discarded: number;
  beforeWindow: Boundary | null;
  current: Boundary;
};

function initial(): Boundary {
  return {
    complete: false,
    lastGood: null,
    lastMeasured: null,
    previousLifetime: null,
    previousGood: null,
    lastExit: null,
    throughMs: null,
  };
}

function empty(): History {
  return { rows: [], discarded: 0, beforeWindow: null, current: initial() };
}

function measured({ sample, maxBytes }: Reading) {
  return (
    maxBytes !== null &&
    sample.atMs !== null &&
    sample.node !== null &&
    sample.boot !== null &&
    sample.current !== null &&
    sample.inactiveFile !== null &&
    sample.inactiveFile <= sample.current &&
    sample.max !== null &&
    sample.oom !== null &&
    sample.oomKill !== null &&
    sample.pressureUs !== null
  );
}

function advance(
  history: Boundary,
  reading: Reading,
  failure?: Failure,
  interrupted = false
): { row: Row; next: Boundary } {
  const { lastGood, lastMeasured, throughMs } = history;
  const { sample } = reading;
  const at = sample.atMs;
  const ordered = at !== null && (throughMs === null || at > throughMs);
  const elapsedMs = ordered && throughMs !== null ? at - throughMs : null;
  const observed = ordered && !failure && measured(reading);
  const good = observed && sample.controller !== null;
  const changedBoot =
    lastMeasured &&
    (sample.boot !== lastMeasured.sample.boot || sample.node !== lastMeasured.sample.node);
  const changedController =
    lastGood &&
    (sample.node !== lastGood.sample.node ||
      sample.boot !== lastGood.sample.boot ||
      sample.controller !== lastGood.sample.controller);
  let previousLifetime = history.previousLifetime;
  let delta: Delta = null;
  let reason: Reason;
  if (!ordered) reason = "invalid-time";
  else if (failure) reason = failure;
  else if (!observed) reason = "incomplete";
  else if (changedBoot) {
    reason = "lifetime";
    previousLifetime = lastMeasured;
  } else if (!good) reason = "unscoped";
  else if (
    !lastGood ||
    lastGood.sample.node !== sample.node ||
    lastGood.sample.boot !== sample.boot
  ) {
    reason = "initial";
  } else if (changedController) {
    reason = "lifetime";
    previousLifetime = lastMeasured;
  } else if (elapsedMs !== null && elapsedMs > CADENCE) reason = "gap";
  else if (interrupted || !history.complete) reason = "interrupted";
  else {
    // Both endpoints already carry fingerprints. Re-project both for comparison only.
    delta = report({ before: lastGood.sample, after: sample }).delta;
    reason = delta ? "compared" : "reset";
  }
  const lastExit: Boundary["lastExit"] =
    ordered && sample.node && reading.runtime === EXITED
      ? { atMs: at, node: sample.node, runtime: EXITED, exitCode: sample.exitCode }
      : history.lastExit;
  const row = { ...reading, reason, elapsedMs, delta, complete: good };
  const next = {
    complete: good,
    lastGood: good ? reading : lastGood,
    lastMeasured: observed ? reading : lastMeasured,
    previousLifetime,
    previousGood: good && changedController ? lastGood : history.previousGood,
    lastExit,
    throughMs: ordered ? at : throughMs,
  };
  return { row, next };
}

function flags({ reason }: Row): [Failure | undefined, boolean] {
  return [
    reason === "timeout" || reason === "unavailable" ? reason : undefined,
    reason === "interrupted",
  ];
}

function append(
  history: History,
  reading: Reading,
  failure?: Failure,
  interrupted = false
): History {
  let { beforeWindow, discarded } = history;
  const { row, next } = advance(history.current, reading, failure, interrupted);
  if (history.rows.length === WINDOW) {
    const oldest = history.rows[0];
    const { sample, maxBytes, runtime, hostPressure } = oldest;
    beforeWindow = advance(
      beforeWindow ?? initial(),
      { sample, maxBytes, runtime, hostPressure },
      ...flags(oldest)
    ).next;
    discarded++;
  }
  return { rows: [...history.rows.slice(1 - WINDOW), row], discarded, current: next, beforeWindow };
}

function documentFor({ rows, discarded, current, beforeWindow }: History) {
  const dated = rows.filter((row) => row.reason !== "invalid-time");
  return {
    rows,
    lastGood: current.lastGood,
    lastMeasured: current.lastMeasured,
    previousLifetime: current.previousLifetime,
    previousGood: current.previousGood,
    lastExit: current.lastExit,
    beforeWindow,
    coverage: {
      retained: rows.length,
      discarded,
      complete: rows.filter((row) => row.complete).length,
      firstAtMs: dated[0]?.sample.atMs ?? null,
      lastAtMs: dated.at(-1)?.sample.atMs ?? null,
      gaps: rows.filter((row) => row.elapsedMs !== null && row.elapsedMs > CADENCE).length,
    },
  };
}

export function replay(attempts: unknown) {
  if (!Array.isArray(attempts) || !attempts.length || attempts.length > MAX_ATTEMPTS) {
    throw new Error(INVALID);
  }
  let history = empty();
  for (const raw of attempts) history = append(history, project(raw));
  return documentFor(history);
}

function encode(history: ReturnType<typeof replay>) {
  const body = JSON.stringify(history);
  if (Buffer.byteLength(body) > HISTORY_BYTES) throw new Error(INVALID);
  return body;
}

export async function readReplay(stream: AsyncIterable<Uint8Array>) {
  const bytes = new Uint8Array(INPUT_BYTES);
  let used = 0;
  try {
    for await (const chunk of stream) {
      if (used + chunk.length > INPUT_BYTES) throw new Error(INVALID);
      bytes.set(chunk, used);
      used += chunk.length;
    }
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used));
    return replay(JSON.parse(json));
  } catch {
    throw new Error(INVALID);
  }
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error(INVALID);
}

// A checkpoint already contains fingerprints. Never accept them through the raw input path.
function savedReading({ sample, maxBytes, runtime, hostPressure }: Reading): Reading {
  const value = project({
    ...sample,
    node: null,
    boot: null,
    controller: null,
    maxBytes,
    runtime,
    hostPressure,
  });
  for (const key of ["node", "boot", "controller"] as const) {
    const digest = sample[key];
    check(digest === null || (typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)));
    value.sample[key] = digest;
  }
  return value;
}

function savedBoundary(raw: Boundary): Boundary {
  const { throughMs, complete, lastExit } = raw;
  check(typeof complete === "boolean");
  check(throughMs === null || (Number.isSafeInteger(throughMs) && throughMs > 0));
  const anchor = (item: Reading | null, scoped = false) => {
    if (item === null) return null;
    const value = savedReading(item);
    check(measured(value) && (!scoped || value.sample.controller));
    const { atMs } = value.sample;
    check(atMs && throughMs && atMs <= throughMs);
    return { ...value, sample: { ...value.sample, atMs } };
  };
  const lastGood = anchor(raw.lastGood, true);
  const lastMeasured = anchor(raw.lastMeasured);
  const previousGood = anchor(raw.previousGood, true);
  const previousLifetime = anchor(raw.previousLifetime);
  if (lastGood) check(lastMeasured && lastGood.sample.atMs <= lastMeasured.sample.atMs);
  if (complete) check(lastGood && lastGood.sample.atMs === throughMs);
  if (previousGood) check(lastGood && previousGood.sample.atMs < lastGood.sample.atMs);
  if (previousLifetime)
    check(lastMeasured && previousLifetime.sample.atMs < lastMeasured.sample.atMs);
  const result: Boundary = {
    complete,
    lastGood,
    lastMeasured,
    previousLifetime,
    previousGood,
    lastExit: null,
    throughMs,
  };
  if (lastExit !== null) {
    const { atMs, node, exitCode } = lastExit;
    check(atMs && Number.isSafeInteger(atMs) && atMs > 0 && throughMs && atMs <= throughMs);
    check(typeof node === "string" && /^[a-f0-9]{64}$/.test(node));
    check(
      exitCode === null || (Number.isSafeInteger(exitCode) && exitCode >= 0 && exitCode <= 255)
    );
    result.lastExit = { atMs, node, runtime: EXITED, exitCode };
  }
  return result;
}

// Only null means no checkpoint. Recompute every retained row and its derived fields.
// Exact equality with our private encoding rejects unknown fields and inconsistent anchors.
function restore(body: string | null): History {
  if (body === null) return empty();
  check(typeof body === "string" && Buffer.byteLength(body) <= HISTORY_BYTES);
  const {
    rows,
    beforeWindow,
    coverage: { discarded },
  }: ReturnType<typeof replay> = JSON.parse(body);
  check(Array.isArray(rows) && rows.length && rows.length <= WINDOW);
  check(Number.isSafeInteger(discarded) && discarded >= 0 && discarded < Number.MAX_SAFE_INTEGER);
  let history = empty();
  if (discarded) {
    check(rows.length === WINDOW && beforeWindow);
    const boundary = savedBoundary(beforeWindow);
    history = { rows: [], discarded, beforeWindow: boundary, current: boundary };
  }
  for (const row of rows) history = append(history, savedReading(row), ...flags(row));
  check(encode(documentFor(history)) === body);
  return history;
}

type Reader = (signal: AbortSignal) => Promise<unknown>;
type Outcome = "saved" | "write-failed" | "checkpoint-failed" | "busy";
type AlarmResult = "sent" | "not-due" | "failed";

/** Model a single optional worker. The injected replace must be all-or-nothing. */
export function createRecorder(
  store: { load: () => string | null; replace: (body: string) => unknown },
  deadline: (ms: number) => AbortSignal = (ms) => AbortSignal.timeout(ms)
) {
  let busy = false;
  let reading = false;
  let missed = false;

  async function acquire(read: Reader, signal: AbortSignal) {
    const timeout = { raw: null, failure: "timeout" as const };
    if (signal.aborted) return timeout;
    const expiry = Promise.withResolvers<typeof timeout>();
    const expire = () => expiry.resolve(timeout);
    signal.addEventListener("abort", expire, { once: true });
    try {
      reading = true;
      const pending = (async () => {
        try {
          const raw = await read(signal);
          return { raw, failure: undefined };
        } catch {
          return { raw: null, failure: "unavailable" as const };
        } finally {
          reading = false;
        }
      })();
      const result = await Promise.race([expiry.promise, pending]);
      return signal.aborted ? timeout : result;
    } finally {
      signal.removeEventListener("abort", expire);
    }
  }

  async function capture(
    atMs: number,
    read: Reader,
    priorAlarmAtMs: number | undefined
  ): Promise<Outcome> {
    // A reader ignoring cancellation can never write later or admit a second reader.
    if (busy || reading) {
      missed = true;
      return "busy";
    }
    busy = true;
    try {
      let history: History;
      try {
        history = restore(store.load());
      } catch {
        missed = true;
        return "checkpoint-failed";
      }
      // A fresh worker cannot infer continuity from elapsed time alone. The alarm
      // saves each attempt before sending, even when delivery will need a retry.
      const interrupted = missed || priorAlarmAtMs !== history.current.throughMs;
      missed = false;
      const { raw, failure } = await acquire(read, deadline(DEADLINE_MS));
      const next = append(history, project(raw, atMs), failure, interrupted);
      await store.replace(encode(documentFor(next)));
      return "saved";
    } catch {
      missed = true;
      return "write-failed";
    } finally {
      busy = false;
    }
  }

  return {
    async afterAlarm(
      deliver: () => Promise<AlarmResult>,
      atMs: number,
      read: Reader,
      priorAlarmTimes: readonly number[] = []
    ) {
      let result: AlarmResult;
      try {
        result = await deliver();
      } catch (error) {
        missed = true;
        throw error;
      }
      if (result !== "sent" && result !== "not-due") {
        missed = true;
        return { completion: Promise.resolve("alarm-failed" as const) };
      }
      // Only the last two timestamps from before this attempt are needed.
      const previous = priorAlarmTimes.at(-1);
      const earlier = priorAlarmTimes.at(-2);
      const unique = earlier === undefined || (previous !== undefined && earlier < previous);
      // The caller gets control independently of the optional worker's completion.
      return { completion: capture(atMs, read, unique ? previous : undefined) };
    },
  };
}

if (import.meta.main) {
  try {
    const result = await readReplay(Bun.stdin.stream());
    await Bun.write(Bun.stdout, `${encode(result)}\n`);
  } catch {
    await Bun.write(Bun.stderr, `${INVALID}\n`);
    process.exitCode = 2;
  }
}
