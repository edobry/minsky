#!/usr/bin/env bun
/** Offline proposal arithmetic only. Never contacts Docker, Kubernetes or the host. */
const KIB = 1024;
const MAX_INPUT = 64 * KIB;
const INVALID = "Invalid input";

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function positive(value: unknown) {
  return count(value) || null;
}

function fingerprint(value: unknown) {
  if (typeof value !== "string" || !/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(value)) return null;
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

function snapshot(raw: unknown) {
  const data = fields(raw);
  if (!Object.keys(data).length) return null;
  const exit = count(data.exitCode);
  return {
    atMs: positive(data.atMs),
    node: fingerprint(data.node),
    boot: fingerprint(data.boot),
    controller: fingerprint(data.controller),
    current: count(data.current),
    inactiveFile: count(data.inactiveFile),
    pressureUs: count(data.pressureUs),
    max: count(data.max),
    oom: count(data.oom),
    oomKill: count(data.oomKill),
    exitCode: exit !== null && exit <= 255 ? exit : null,
  };
}

type Snapshot = ReturnType<typeof snapshot>;

function difference(first: Snapshot, last: Snapshot) {
  if (!first?.atMs || !last?.atMs || first.atMs >= last.atMs) return null;
  for (const key of ["node", "boot", "controller"] as const) {
    if (!first[key] || first[key] !== last[key]) return null;
  }
  const delta = { max: 0, oom: 0, oomKill: 0, pressureUs: 0 };
  for (const key of ["max", "oom", "oomKill", "pressureUs"] as const) {
    const start = first[key];
    const end = last[key];
    if (start === null || end === null || end < start) return null;
    delta[key] = end - start;
  }
  return delta;
}

function inventory(raw: unknown) {
  const rows = Array.isArray(raw) ? raw : [];
  let requests = 0;
  let limits = 0;
  let unknownRequests = 0;
  let unknownLimits = 0;
  let inconsistent = 0;
  for (const row of rows) {
    const item = fields(row);
    const request = positive(item.requestBytes);
    const limit = positive(item.limitBytes);
    if (request === null) unknownRequests++;
    else requests += request;
    if (limit === null) unknownLimits++;
    else limits += limit;
    if (request && limit && request > limit) inconsistent++;
  }
  return {
    workloads: rows.length,
    knownRequestsBytes: count(requests),
    knownLimitsBytes: count(limits),
    unknownRequests,
    unknownLimits,
    inconsistent,
  };
}

function verdict(remaining: number | null) {
  if (remaining === null) return "unknown";
  if (remaining < 0) return "over-limit";
  return remaining === 0 ? "at-limit" : "within-model";
}

export function report(raw: unknown) {
  const data = fields(raw);
  const allocatableKiB = positive(data.allocatableKiB);
  const advertisedBytes = allocatableKiB && positive(allocatableKiB * KIB);
  const dockerBytes = positive(data.dockerBytes);
  const maxBytes = positive(data.maxBytes);
  const ceilingBytes =
    advertisedBytes && dockerBytes && maxBytes
      ? Math.min(advertisedBytes, dockerBytes, maxBytes)
      : null;
  const systemBytes = positive(data.systemBytes);
  const increaseBytes = count(data.increaseBytes);
  const totals = inventory(data.workloads);
  const complete =
    data.complete === true &&
    totals.workloads > 0 &&
    !totals.unknownLimits &&
    !totals.unknownRequests &&
    !totals.inconsistent;
  const demandBytes =
    complete && totals.knownLimitsBytes && systemBytes && increaseBytes !== null
      ? count(totals.knownLimitsBytes + systemBytes + increaseBytes)
      : null;
  const remainingBytes = ceilingBytes && demandBytes ? ceilingBytes - demandBytes : null;
  const before = snapshot(data.before);
  const after = snapshot(data.after);
  return {
    advertisedBytes,
    dockerBytes,
    maxBytes,
    ceilingBytes,
    mismatch:
      new Set([advertisedBytes, dockerBytes, maxBytes].filter((v) => v !== null)).size > 1
        ? true
        : ceilingBytes === null
          ? null
          : false,
    systemBytes,
    increaseBytes,
    ...totals,
    complete,
    demandBytes,
    remainingBytes,
    verdict: verdict(remainingBytes),
    before,
    after,
    delta: difference(before, after),
  };
}

export async function readInput(stream: AsyncIterable<Uint8Array>): Promise<unknown> {
  const data = new Uint8Array(MAX_INPUT);
  let length = 0;
  for await (const chunk of stream) {
    if (length + chunk.length > MAX_INPUT) throw new Error(INVALID);
    data.set(chunk, length);
    length += chunk.length;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, length)));
  } catch {
    throw new Error(INVALID);
  }
}

if (import.meta.main) {
  try {
    const result = report(await readInput(Bun.stdin.stream()));
    await Bun.write(Bun.stdout, `${JSON.stringify(result)}\n`);
    if (result.verdict !== "within-model") process.exitCode = 1;
  } catch {
    await Bun.write(Bun.stderr, `${INVALID}\n`);
    process.exitCode = 2;
  }
}
