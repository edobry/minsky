import { log } from "@minsky/shared/logger";

export const DEFAULT_OPS_DRAIN_TIMEOUT_MS = 5_000;
const MAX_TIMER_MS = 2_147_483_647;

/**
 * OPS_DRAIN_TIMEOUT_MS covers the entire shutdown, including HTTP and container
 * close. Leave additional time for pre-stop hooks, signal delivery and exit in
 * the supervisor's grace period. A blocked event loop needs an external cutoff.
 */
export function resolveOpsDrainTimeoutMs(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = env.OPS_DRAIN_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_OPS_DRAIN_TIMEOUT_MS;
  const ms = Number(raw);
  if (!/^[0-9]+$/.test(raw) || ms < 1 || ms > MAX_TIMER_MS) {
    throw new Error(`OPS_DRAIN_TIMEOUT_MS must be decimal digits from 1 to ${MAX_TIMER_MS}`);
  }
  return ms;
}

export interface OpsShutdownClock {
  now(): number;
  schedule(callback: () => void, ms: number): () => void;
}

const monotonicClock: OpsShutdownClock = {
  now: () => performance.now(),
  schedule(callback, ms) {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
};

type Outcome = "started" | "clean" | "timeout" | "error";
type Phase = "stopScheduling" | "stopServer" | "drain" | "close";

/** Count work by loop without retaining promises for abandoned ticks. */
export class OpsWork {
  private readonly active = new Map<string, number>();
  private idle?: PromiseWithResolvers<void>;

  async track<T>(name: string, run: () => Promise<T>): Promise<T> {
    this.active.set(name, (this.active.get(name) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const remaining = (this.active.get(name) ?? 1) - 1;
      if (remaining) this.active.set(name, remaining);
      else this.active.delete(name);
      if (this.active.size === 0) {
        this.idle?.resolve();
        this.idle = undefined;
      }
    }
  }

  running(): string[] {
    return [...this.active.keys()];
  }

  whenIdle(): Promise<void> {
    if (!this.active.size) return Promise.resolve();
    this.idle ??= Promise.withResolvers<void>();
    return this.idle.promise;
  }
}

interface ShutdownOptions {
  scope: "ops_daemon" | "ops_service";
  timeoutMs: number;
  stopScheduling(): void;
  work: OpsWork;
  stopServer(): void | Promise<void>;
  close(): void | Promise<void>;
  exit(code: number): void;
  clock?: OpsShutdownClock;
  emit?: (fields: Record<string, unknown>) => void;
}

const events: Record<Outcome, string> = {
  started: "shutdown",
  clean: "shutdown_complete",
  timeout: "drain_timeout",
  error: "close_error",
};

export function createOpsShutdown(options: ShutdownOptions): (reason: string) => Promise<void> {
  const { scope, timeoutMs, clock = monotonicClock } = options;
  let pending: Promise<void> | undefined;

  async function shutdown(reason: string): Promise<void> {
    const deadline = clock.now() + timeoutMs;
    let phase: Phase = "stopScheduling";
    let timedOut = false;
    const expired = () => timedOut || clock.now() >= deadline;
    const report = (outcome: Outcome) => {
      const event = `${scope}.${events[outcome]}`;
      const fields = {
        event,
        scope,
        reason,
        phase,
        outcome,
        timeoutMs,
        loops: options.work.running(),
      };
      if (options.emit) options.emit(fields);
      else if (outcome === "error") log.error(event, fields);
      else if (outcome === "timeout") log.warn(event, fields);
      else log.info(event, fields);
    };

    const timeout = Promise.withResolvers<void>();
    const cancelDeadline = clock.schedule(() => {
      timedOut = true;
      timeout.resolve();
    }, timeoutMs);

    let outcome: Outcome = "clean";
    let cancellationFailed = false;
    try {
      try {
        options.stopScheduling();
      } catch {
        // Admission is already closed. A broken cancellation must not
        // interrupt a tick or prevent the remaining cleanup.
        cancellationFailed = true;
      }
      report("started");
      // Keep the daemon's exclusive port and health endpoint until accepted
      // work settles. Polling could miss completion near the deadline.
      phase = "drain";
      await Promise.race([options.work.whenIdle(), timeout.promise]);
      if (!expired()) phase = "stopServer";
      await Promise.race([options.stopServer(), timeout.promise]);
      if (!expired()) {
        phase = "close";
        await Promise.race([options.close(), timeout.promise]);
      }
      if (cancellationFailed && !expired()) {
        outcome = "error";
        phase = "stopScheduling";
      }
    } catch {
      // Only report the failing phase. Driver errors can contain credentials.
      outcome = "error";
    } finally {
      cancelDeadline();
    }
    if (expired()) outcome = "timeout";
    report(outcome);
    options.exit(outcome === "clean" ? 0 : 1);
  }

  return (reason) => {
    if (!pending) {
      const done = Promise.withResolvers<void>();
      pending = done.promise;
      void shutdown(reason).then(done.resolve, done.reject);
    }
    return pending;
  };
}
