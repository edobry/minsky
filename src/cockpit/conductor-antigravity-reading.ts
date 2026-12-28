/**
 * Overlapping owner requests share one bounded usage read. A later request
 * always asks for a new balance. Only its private meter retains recent points.
 */
import { lstatSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { antigravityPlan, type AntigravityPlan } from "@minsky/domain/capacity/antigravity";
import { createAntigravityTiming, type GroupTiming } from "./conductor-antigravity-timing";

const windows = ["weekly", "fiveHour"] as const;
type QuotaGroup = AntigravityPlan["groups"][number] & {
  timing?: GroupTiming;
  expired: (typeof windows)[number][];
};

interface QuotaReading {
  observedAt: number;
  groups: QuotaGroup[];
}

/** Keep expired window names without returning their balances or any account fields. */
function projectUsage(stdout: string | null, observedAt: number): QuotaReading | null {
  const { groups } = antigravityPlan(stdout, false, observedAt);
  if (!groups.length) return null;
  const history = antigravityPlan(stdout, false, 0).groups;
  return {
    observedAt,
    groups: groups.map((group) => {
      const prior = history.find((entry) => entry.models === group.models);
      const expired = windows.filter((key) => {
        const reset = prior?.[key]?.resetsAt;
        return !group[key] && reset && Date.parse(reset) <= observedAt;
      });
      return { ...group, expired };
    }),
  };
}

type Marker = Pick<
  BigIntStats,
  "dev" | "ino" | "ctimeNs" | "mtimeNs" | "nlink" | "size" | "uid" | "mode" | "isFile"
>;

function markerMetadata(): Marker | undefined {
  const root = join(homedir(), ".gemini");
  const info = lstatSync(root, { bigint: true, throwIfNoEntry: false });
  const owner = process.getuid?.();
  if (
    owner === undefined ||
    !info?.isDirectory() ||
    info.uid !== BigInt(owner) ||
    (info.mode & 0o022n) !== 0n
  )
    return;
  return lstatSync(join(root, "antigravity-unified-session"), {
    bigint: true,
    throwIfNoEntry: false,
  });
}

// agy creates an empty marker on sign-in. Only use metadata as a discontinuity
// signal. Never open it or any credential, or send this value to the browser.
export function antigravityGeneration(
  stat: () => Marker | undefined = markerMetadata,
  uid = process.getuid?.()
): string | null {
  const file = stat();
  if (
    uid === undefined ||
    !file?.isFile() ||
    file.size !== 0n ||
    file.uid !== BigInt(uid) ||
    (file.mode & 0o022n) !== 0n ||
    file.nlink !== 1n ||
    !(file.ino > 0n && file.ctimeNs > 0n && file.mtimeNs > 0n)
  )
    return null;
  return `${file.dev}:${file.ino}:${file.ctimeNs}:${file.mtimeNs}`;
}

function generation(get: () => string | null) {
  try {
    return get();
  } catch {
    // intentional-swallow: unavailable metadata precludes comparison, never a balance.
    return null;
  }
}

/** Create once per private Cockpit instance. Only the projected result is shared. */
export function createAntigravityReader(
  usage: () => Promise<string | null>,
  now: () => number = Date.now,
  readGeneration?: () => string | null
): () => Promise<QuotaReading | null> {
  let pending: Promise<QuotaReading | null> | undefined;
  const timing = createAntigravityTiming();

  async function read() {
    const before = readGeneration ? generation(readGeneration) : null;
    let reading: QuotaReading | null;
    try {
      reading = projectUsage(await usage(), now());
    } catch {
      // intentional-swallow: diagnostics can include private data. The route returns 503.
      reading = null;
    }
    if (!reading || !readGeneration) {
      timing.clear();
      return reading;
    }
    const after = generation(readGeneration);
    try {
      const estimates = timing.observe(
        reading.groups,
        reading.observedAt,
        before === after ? before : null
      );
      return {
        observedAt: reading.observedAt,
        groups: reading.groups.map((group, i) => ({ ...group, timing: estimates[i] })),
      };
    } catch {
      // intentional-swallow: discard the entire comparison if optional timing cannot be formed.
      timing.clear();
      return reading;
    }
  }

  return () => {
    pending ??= read().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}
