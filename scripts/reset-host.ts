/** Read-only macOS inputs to the local Conductor tick. No raw process output leaves the reader. */
import { cpus, loadavg, type CpuInfo } from "node:os";
import { sleep } from "@minsky/shared/sleep";
import {
  validResetHostSample,
  type ResetHostSample,
} from "../packages/domain/src/capacity/reset-host";

type CpuTimes = CpuInfo["times"];

export interface ResetHostSource {
  platform: string;
  now(): number;
  sleep(ms: number): Promise<void>;
  cpuTimes(): CpuTimes[];
  loadOne(): number;
  run(path: string, args: string[], timeout: number): Promise<string> | string;
}

// One second of CPU time, with at most one further interval per fixed local command.
const INTERVAL_MS = 1_000;
const MAX_BYTES = 16 * 1024;
const mac: ResetHostSource = {
  platform: process.platform,
  now: Date.now,
  sleep,
  loadOne: () => loadavg()[0] ?? Number.NaN,
  cpuTimes: () => cpus().map((cpu) => cpu.times),
  run(path, args, timeout) {
    const result = Bun.spawnSync([path, ...args], {
      env: { LC_ALL: "C" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: MAX_BYTES,
    });
    if (!result.success || result.stdout.byteLength > MAX_BYTES) throw new Error("host-read");
    return new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
  },
};

function idlePercent(before: CpuTimes[], after: CpuTimes[]): number | null {
  if (!before.length || before.length !== after.length) return null;
  let total = 0;
  let idle = 0;
  for (const [index, core] of after.entries()) {
    const start = before[index];
    if (!start) return null;
    const previousTotal = total;
    for (const key of ["idle", "user", "nice", "sys", "irq"] as const) {
      if (!Number.isFinite(start[key]) || start[key] < 0 || !Number.isFinite(core[key])) {
        return null;
      }
      const delta = core[key] - start[key];
      if (delta < 0) return null;
      total += delta;
      if (key === "idle") idle += delta;
    }
    if (previousTotal === total) return null;
  }
  return (100 * idle) / total;
}

export async function readResetHost(
  source: ResetHostSource = mac
): Promise<ResetHostSample | null> {
  if (source.platform !== "darwin") return null;
  try {
    const start = source.now();
    if (!Number.isSafeInteger(start) || start < 0) return null;
    const before = source.cpuTimes();
    await source.sleep(INTERVAL_MS);
    const idle = idlePercent(before, source.cpuTimes());
    if (idle === null) return null;

    const level = await source.run(
      "/usr/sbin/sysctl",
      ["-n", "kern.memorystatus_vm_pressure_level"],
      INTERVAL_MS
    );
    const stats = await source.run("/usr/bin/vm_stat", [], INTERVAL_MS);
    const counters = stats.split("\n").filter((line) => line.startsWith("Swapouts:"));
    const pages = counters[0]?.match(/^Swapouts:\s+(\d+)\.\s*$/)?.[1];
    if (counters.length !== 1 || !pages || !/^\d+$/.test(level.trim())) return null;

    const at = source.now();
    if (at <= start || at - start > 3 * INTERVAL_MS) return null;
    const sample = {
      at,
      cores: before.length,
      loadOne: source.loadOne(),
      idle,
      pressure: Number(level),
      swapouts: Number(pages),
    };
    return validResetHostSample(sample) ? sample : null;
  } catch {
    // intentional-swallow: a failed probe means unknown host health. Never expose command output.
    return null;
  }
}
