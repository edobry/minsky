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
// Allow one KiB per projected row, three anchors, an exit and the coverage summary.
export const HISTORY_BYTES = (WINDOW + 5) * KIB;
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
type History = {
  rows: Row[];
  lastGood: Reading | null;
  lastMeasured: Reading | null;
  previousLifetime: Reading | null;
  lastExit:
    | (Pick<Reading["sample"], "atMs" | "node" | "exitCode"> & { runtime: typeof EXITED })
    | null;
  throughMs: number | null;
  discarded: number;
};

function empty(): History {
  return {
    rows: [],
    lastGood: null,
    lastMeasured: null,
    previousLifetime: null,
    lastExit: null,
    throughMs: null,
    discarded: 0,
  };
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

function append(
  history: History,
  reading: Reading,
  failure?: Failure,
  interrupted = false
): History {
  const { lastGood, lastMeasured, throughMs, rows } = history;
  const { sample } = reading;
  const at = sample.atMs;
  const ordered = at !== null && (throughMs === null || at > throughMs);
  const elapsedMs = ordered && throughMs !== null ? at - throughMs : null;
  const observed = ordered && !failure && measured(reading);
  const good = observed && sample.controller !== null;
  const changedBoot =
    lastMeasured &&
    (sample.boot !== lastMeasured.sample.boot || sample.node !== lastMeasured.sample.node);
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
  } else if (lastGood.sample.controller !== sample.controller) {
    reason = "lifetime";
    previousLifetime = lastGood;
  } else if (elapsedMs !== null && elapsedMs > CADENCE) reason = "gap";
  else if (interrupted || !rows.at(-1)?.complete) reason = "interrupted";
  else {
    // Both endpoints already carry fingerprints. Re-project both for comparison only.
    delta = report({ before: lastGood.sample, after: sample }).delta;
    reason = delta ? "compared" : "reset";
  }
  const lastExit: History["lastExit"] =
    ordered && sample.node && reading.runtime === EXITED
      ? { atMs: at, node: sample.node, runtime: EXITED, exitCode: sample.exitCode }
      : history.lastExit;
  const row = { ...reading, reason, elapsedMs, delta, complete: good };
  return {
    rows: [...rows.slice(1 - WINDOW), row],
    lastGood: good ? reading : lastGood,
    lastMeasured: observed ? reading : lastMeasured,
    previousLifetime,
    lastExit,
    throughMs: ordered ? at : throughMs,
    discarded: history.discarded + Number(rows.length === WINDOW),
  };
}

function documentFor({
  rows,
  discarded,
  lastGood,
  lastMeasured,
  previousLifetime,
  lastExit,
}: History) {
  const dated = rows.filter((row) => row.reason !== "invalid-time");
  return {
    rows,
    lastGood,
    lastMeasured,
    previousLifetime,
    lastExit,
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

type Reader = (signal: AbortSignal) => Promise<unknown>;
type Outcome = "saved" | "write-failed" | "busy";

/** Model a single optional worker. The injected replace must be all-or-nothing. */
export function createRecorder(
  replace: (body: string) => unknown,
  deadline: (ms: number) => AbortSignal = (ms) => AbortSignal.timeout(ms)
) {
  let history = empty();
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

  async function capture(atMs: number, read: Reader): Promise<Outcome> {
    // A reader ignoring cancellation can never write later or admit a second reader.
    if (busy || reading) {
      missed = true;
      return "busy";
    }
    busy = true;
    try {
      const { raw, failure } = await acquire(read, deadline(DEADLINE_MS));
      const next = append(history, project(raw, atMs), failure, missed);
      missed = false;
      await replace(encode(documentFor(next)));
      history = next;
      return "saved";
    } catch {
      missed = true;
      return "write-failed";
    } finally {
      busy = false;
    }
  }

  return {
    async afterAlarm(deliver: () => Promise<void>, atMs: number, read: Reader) {
      await deliver();
      // The caller gets control independently of the optional worker's completion.
      return { completion: capture(atMs, read) };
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
