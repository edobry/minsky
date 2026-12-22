/**
 * Records when this server stops answering, and what it was doing (mt#5905).
 *
 * One MCP server serves every conversation on the machine from a single thread. Synchronous work
 * on that thread stops all of them, and leaves no trace: the calls that hang are not the call
 * that caused it, and `/health` is quick again a moment later. A timer that fires late is the one
 * thing such a stall cannot avoid, so that is what is watched here.
 */

import { log } from "@minsky/shared/logger";
import type { StoppableWatcher } from "./orphan-exit";

/** A stall shorter than this is not reported. */
export const STALL_THRESHOLD_MS = 1_000;
const CHECK_INTERVAL_MS = 250;

/** Finished work kept between two checks. Bounds memory when nothing collects it. */
const MAX_FINISHED_KEPT = 100;
/** Most activities named in one log line. */
const MAX_NAMED = 10;

export interface Activity {
  name: string;
  elapsedMs: number;
}

/** What the server is doing: tool calls and background jobs, by name. */
export class ActivityLedger {
  private readonly running = new Set<{ name: string; startedMs: number }>();
  private finished: Activity[] = [];

  constructor(private readonly nowMs: () => number = () => performance.now()) {}

  /** Record that `name` started. Call the returned function when it ends. */
  begin(name: string): () => void {
    const entry = { name, startedMs: this.nowMs() };
    this.running.add(entry);
    return () => {
      if (!this.running.delete(entry)) return;
      this.finished.push({ name, elapsedMs: this.nowMs() - entry.startedMs });
      if (this.finished.length > MAX_FINISHED_KEPT) this.finished.shift();
    };
  }

  /** Record `job` for as long as it runs. */
  async track<T>(name: string, job: () => Promise<T>): Promise<T> {
    const end = this.begin(name);
    try {
      return await job();
    } finally {
      end();
    }
  }

  /**
   * Everything that ran since the last collection, most recently started first. Work that ended in
   * between is included: a call that blocks and returns at once is over before any timer can look.
   */
  collect(): Activity[] {
    const now = this.nowMs();
    const active = [...this.running].map(({ name, startedMs }) => ({
      name,
      elapsedMs: now - startedMs,
    }));
    const all = [...active, ...this.finished].sort((a, b) => a.elapsedMs - b.elapsedMs);
    this.finished = [];
    return all;
  }
}

export interface EventLoopStall {
  /** How long the event loop was held, beyond the interval at which it is checked. */
  stalledMs: number;
  /**
   * CPU time this process used meanwhile, over all its threads. Close to `stalledMs`: it was
   * computing. Close to zero: it waited, for a synchronous child process or for a free CPU.
   */
  cpuMs: number;
  activities: Activity[];
}

export interface StallDetectorOptions {
  ledger: ActivityLedger;
  report: (stall: EventLoopStall) => void;
  /** Monotonic, so a changed system clock is not mistaken for a stall. */
  nowMs?: () => number;
  /** CPU time used by this process so far. */
  cpuMs?: () => number;
}

function processCpuMs(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1_000;
}

/** Returns the check to run every {@link CHECK_INTERVAL_MS}; it reports when it ran late. */
export function createStallDetector(options: StallDetectorOptions): () => void {
  const nowMs = options.nowMs ?? (() => performance.now());
  const cpuMs = options.cpuMs ?? processCpuMs;
  let lastMs = nowMs();
  let lastCpuMs = cpuMs();

  return () => {
    const now = nowMs();
    const cpu = cpuMs();
    const stalledMs = now - lastMs - CHECK_INTERVAL_MS;
    const activities = options.ledger.collect();
    if (stalledMs >= STALL_THRESHOLD_MS) {
      options.report({ stalledMs, cpuMs: cpu - lastCpuMs, activities });
    }
    lastMs = now;
    lastCpuMs = cpu;
  };
}

function seconds(ms: number): string {
  return `${(ms / 1_000).toFixed(1)} s`;
}

/** The one log line a stall leaves. The server's log carries no timestamps, so this one does. */
export function formatStall(stall: EventLoopStall, at: Date): string {
  const named = stall.activities
    .slice(0, MAX_NAMED)
    .map(({ name, elapsedMs }) => `${name} (${seconds(elapsedMs)})`);
  const unnamed = stall.activities.length - named.length;
  if (unnamed > 0) named.push(`${unnamed} more`);
  return (
    `[event-loop-stall] ${at.toISOString()} no call was answered for ${seconds(stall.stalledMs)} ` +
    `(CPU used: ${seconds(stall.cpuMs)}). Running: ${named.join(", ") || "no recorded work"}`
  );
}

/** Watch this process's event loop and log every stall. */
export function watchEventLoop(ledger: ActivityLedger): StoppableWatcher {
  const check = createStallDetector({
    ledger,
    report: (stall) => log.cliWarn(formatStall(stall, new Date())),
  });
  const timer = setInterval(check, CHECK_INTERVAL_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
