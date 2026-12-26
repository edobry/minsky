/** One local sample. Time is epoch milliseconds, idle is a percent, swapouts a page counter. */
export interface ResetHostSample {
  at: number;
  cores: number;
  idle: number;
  loadOne: number;
  pressure: number;
  swapouts: number;
}

// The local sampler runs every minute with a 20s watchdog. Either tick can be the late one.
const TICK_MS = 60_000;
const TICK_SKEW_MS = 20_000;
const NORMAL = 1;
const WARNING = 2;
const CRITICAL = 4;

// Dec 25: swap grew even at 10% idle. Narrow checks ran at 18–21% and a full gate at 28.6%
// with flat swapouts. Preserve both the idle fraction and the spare cores on smaller hosts.
const REFERENCE_CORES = 16;
// During the Dec 26 stall, load exceeded 250 on 16 cores despite 46% idle and flat
// swapouts. We resumed below 22. Allow at most 1.5 runnable jobs per core on both ticks.
const MAX_LOAD_PER_CORE = 1.5;
const LIGHT_IDLE = 18;
const HEAVY_IDLE = 28.6;

export function validResetHostSample(sample: ResetHostSample | null): sample is ResetHostSample {
  return (
    sample != null &&
    Number.isSafeInteger(sample.at) &&
    sample.at >= 0 &&
    Number.isSafeInteger(sample.cores) &&
    sample.cores > 0 &&
    Number.isFinite(sample.idle) &&
    sample.idle >= 0 &&
    sample.idle <= 100 &&
    Number.isFinite(sample.loadOne) &&
    sample.loadOne >= 0 &&
    [NORMAL, WARNING, CRITICAL].includes(sample.pressure) &&
    Number.isSafeInteger(sample.swapouts) &&
    sample.swapouts >= 0
  );
}

function hold(reason: string) {
  return { light: false, heavy: false, reason };
}

/** Host suitability only. A heavy result cannot authorize an automatic launch. */
export function assessResetHost(
  previous: ResetHostSample | null,
  current: ResetHostSample | null,
  now: number
): { light: boolean; heavy: boolean; reason: string } {
  if (!validResetHostSample(previous) || !validResetHostSample(current)) {
    return hold("Waiting for two valid host samples.");
  }
  const elapsed = current.at - previous.at;
  if (
    !Number.isSafeInteger(now) ||
    now < current.at ||
    now - current.at > TICK_MS ||
    Math.abs(elapsed - TICK_MS) > TICK_SKEW_MS
  ) {
    return hold("Host samples must be fresh and from consecutive ticks.");
  }
  if (previous.cores !== current.cores) return hold("Host core count changed.");
  if (Math.max(previous.loadOne, current.loadOne) > current.cores * MAX_LOAD_PER_CORE) {
    return hold("One-minute load is high or still recovering.");
  }
  if (previous.swapouts !== current.swapouts) {
    return hold(
      current.swapouts > previous.swapouts ? "Swapouts increased." : "Swapout counter restarted."
    );
  }
  if (previous.pressure === CRITICAL || current.pressure > previous.pressure) {
    return hold("Memory pressure is critical, increasing or still recovering.");
  }

  // A sudden drop can cross the floor before the next check. Count no projected improvement.
  const trend = ((current.idle - previous.idle) * TICK_MS) / elapsed;
  const idle = Math.min(previous.idle, current.idle, current.idle + trend);
  const spare = idle * Math.min(1, current.cores / REFERENCE_CORES);
  if (spare < LIGHT_IDLE) return hold("Too little stable idle CPU for extra work.");

  if (previous.pressure !== NORMAL || current.pressure !== NORMAL) {
    return { light: true, heavy: false, reason: "Memory warning limits work to light tasks." };
  }
  if (spare < HEAVY_IDLE) {
    return { light: true, heavy: false, reason: "Idle CPU allows light work only." };
  }
  return { light: true, heavy: true, reason: "Spare CPU, normal pressure and stable swapouts." };
}
