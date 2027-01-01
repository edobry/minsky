export type HostSleep =
  | { state: "none" }
  | { state: "unavailable" }
  | { state: "recorded"; sleptAtMs: number; wokeAtMs: number };

const UNAVAILABLE = { state: "unavailable" } as const;
const KEYS = ["kern.boottime", "kern.sleeptime", "kern.waketime"];

async function kernelTimes(): Promise<string> {
  // A local sysctl normally completes in milliseconds. Bound the child independently
  // of the next Services refresh and never block the daemon's own health probe.
  const proc = Bun.spawn(["/usr/sbin/sysctl", ...KEYS], {
    timeout: 1_000,
    stdout: "pipe",
    stderr: "ignore",
  });
  const [code, output] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  if (code !== 0) throw new Error("Cannot read kernel sleep times");
  return output;
}

function milliseconds(line: string, index: number): number | undefined {
  const match = /^(kern\.\w+):\s*\{\s*sec\s*=\s*(\d+),\s*usec\s*=\s*(\d{1,6})\s*\}/.exec(line);
  if (!match || match[1] !== KEYS[index]) return undefined;
  return Number(match[2]) * 1000 + Math.floor(Number(match[3]) / 1000);
}

/** The kernel's last complete sleep since boot is independent of any service restart. */
export async function readHostSleep(
  platform: string = process.platform,
  read: () => Promise<string> = kernelTimes,
  nowMs: number = Date.now()
): Promise<HostSleep> {
  if (platform !== "darwin") return UNAVAILABLE;
  let output: string;
  try {
    output = await read();
  } catch {
    // intentional-swallow: the page reports unavailable without publishing subprocess errors.
    return UNAVAILABLE;
  }

  const lines = output.trim().split("\n");
  if (lines.length !== KEYS.length) return UNAVAILABLE;
  const [boot, sleep, wake] = lines.map(milliseconds);
  if (!boot || boot > nowMs || sleep === undefined || wake === undefined) return UNAVAILABLE;
  if (sleep === 0 && wake === 0) return { state: "none" };
  if (sleep < boot || wake <= sleep || wake > nowMs) return UNAVAILABLE;
  return { state: "recorded", sleptAtMs: sleep, wokeAtMs: wake };
}
