/**
 * Which process holds an in-flight marker, and whether that process still runs (mt#5912).
 *
 * A marker is a lease that its holder renews. Time alone cannot tell a dead holder from a slow
 * one: after a crash the lease blocks its pull request for up to three minutes, and on an
 * overloaded or sleeping machine a late renewal lets it lapse under a review that still runs.
 * On one machine the system can be asked instead.
 *
 * It can only be asked about its own processes. Two containers, or two hosts, share no process
 * ids (during a hosted deploy the old and the new Reviewer overlap in two containers). So a
 * holder also records its `place`, and a holder from another place is `unknown`: the lease alone
 * decides there.
 */

import { randomUUID } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";
import { processLiveness, type ProcessLiveness } from "@minsky/shared/conversation-pid-map";

export interface MarkerHolder {
  /** Where `pid` means something: one host, and on Linux one process-id namespace of it. */
  place: string;
  pid: number;
  /** Start of the process in epoch milliseconds, or null when the system did not say. */
  startedAt: number | null;
}

/** `ended` and `other_process` are only ever said about a process in this place. */
export type HolderState = "this_process" | "other_process" | "ended" | "unknown";

/** Linux derives a start time from the boot time, which can move by a second between two reads. */
const START_TOLERANCE_MS = 2_000;
const PS_TIMEOUT_MS = 2_000;

/** When `pid` started. In UTC, because a local time changes its meaning with the time zone. */
function processStartedAt(pid: number): number | null {
  try {
    const ps = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" },
      stdout: "pipe",
      stderr: "ignore",
      timeout: PS_TIMEOUT_MS,
    });
    const started = Date.parse(`${ps.stdout.toString().trim()} UTC`);
    return Number.isNaN(started) ? null : started;
  } catch {
    // intentional-swallow: no usable `ps` means the start time is not known, which callers handle
    return null;
  }
}

function currentPlace(): string {
  if (process.platform === "darwin") return hostname();
  try {
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return `${hostname()} ${boot} ${readlinkSync("/proc/self/ns/pid")}`;
  } catch {
    // intentional-swallow: a place that matches nothing else leaves the decision to the lease
    return `${hostname()} ${randomUUID()}`;
  }
}

let self: MarkerHolder | undefined;

/** This process, as it is written into the markers it holds. */
export function currentHolder(): MarkerHolder {
  self ??= { place: currentPlace(), pid: process.pid, startedAt: processStartedAt(process.pid) };
  return self;
}

export interface HolderProbe {
  liveness: (pid: number) => ProcessLiveness;
  startedAt: (pid: number) => number | null;
}

const systemProbe: HolderProbe = { liveness: processLiveness, startedAt: processStartedAt };

function parseHolder(value: unknown): MarkerHolder | null {
  const holder = value as Partial<MarkerHolder> | null | undefined;
  if (typeof holder?.place !== "string" || typeof holder.pid !== "number") return null;
  const startedAt = typeof holder.startedAt === "number" ? holder.startedAt : null;
  return { place: holder.place, pid: holder.pid, startedAt };
}

function sameStart(a: number | null, b: number | null): boolean {
  // A start time that is not known proves nothing, so it does not count as a difference.
  return a === null || b === null || Math.abs(a - b) <= START_TOLERANCE_MS;
}

/**
 * What the system says about the holder recorded in a marker row.
 *
 * Every doubt ends in the answer that keeps the marker: a second review of one head is worse
 * than a late one. A marker from before this column has no holder and is `unknown`.
 */
export function holderState(
  recorded: unknown,
  me: MarkerHolder = currentHolder(),
  probe: HolderProbe = systemProbe
): HolderState {
  const holder = parseHolder(recorded);
  if (holder === null || holder.place !== me.place) return "unknown";
  if (holder.pid === me.pid) {
    // The same id with another start time was a process before this one.
    return sameStart(holder.startedAt, me.startedAt) ? "this_process" : "ended";
  }
  const liveness = probe.liveness(holder.pid);
  if (liveness === "dead") return "ended";
  if (liveness === "unknown") return "unknown";
  return sameStart(holder.startedAt, probe.startedAt(holder.pid)) ? "other_process" : "ended";
}

/** `holderState` for many rows. Asks the system once per holder. */
export function holderStates(): (recorded: unknown) => HolderState {
  const known = new Map<string, HolderState>();
  return (recorded) => {
    const key = JSON.stringify(recorded ?? null);
    const state = known.get(key) ?? holderState(recorded);
    known.set(key, state);
    return state;
  };
}
