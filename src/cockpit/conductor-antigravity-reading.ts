/**
 * Overlapping owner requests share one bounded usage read. A later request
 * always asks for a new balance. Only its private meter retains recent points.
 */
import { lstatSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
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

// A still-present flag proves only that the CLI has used unified sign-in.
// Require independent continuity, and treat a changed flag as a break as well.
// Never open this file or send either signal to the browser.
function fileStamp(file: Marker | undefined, uid: number | undefined) {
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

export function antigravityGeneration(
  stat: () => Marker | undefined,
  uid: number | undefined,
  proof?: string | null
): string | null {
  if (!proof) return null;
  const stamp = fileStamp(stat(), uid);
  return stamp ? `${stamp}:${proof}` : null;
}

interface StampOptions {
  cwd: "/";
  env: Record<string, never>;
  stdin: "ignore";
  stdout: "ignore";
  stderr: "ignore";
  timeout: number;
  killSignal: "SIGKILL";
  ipc(value: unknown): void;
}

export interface GenerationHost {
  system: string;
  arch: string;
  client: string | null;
  defaultLocation: boolean;
  directory: string;
  bun: string;
  regular: (path: string) => boolean;
  marker: () => Marker | undefined;
  uid: number | undefined;
  run: (argv: string[], options: StampOptions) => Promise<number>;
}

// The page allows 15s, of which agy can use 10s. Bound both local checks to
// one second each and leave the remaining three seconds for transport.
const STAMP_TIMEOUT_MS = 1000;

export async function readGeneration(host: GenerationHost) {
  if (
    host.system !== "darwin" ||
    host.arch !== "arm64" ||
    !host.defaultLocation ||
    host.client !== "/opt/homebrew/bin/agy" ||
    !isAbsolute(host.bun) ||
    basename(host.bun) !== "bun" ||
    !isAbsolute(host.directory) ||
    !host.directory.endsWith("/src/cockpit")
  )
    return null;
  const script = join(host.directory, "conductor-antigravity-stamp.ts");
  if (!host.regular(script)) return null;
  const file = host.marker();
  if (!fileStamp(file, host.uid)) return null;

  let messages = 0;
  let proof: string | null = null;
  const exit = await host.run([host.bun, "run", "--no-env-file", "--no-install", script], {
    cwd: "/",
    env: {},
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    timeout: STAMP_TIMEOUT_MS,
    killSignal: "SIGKILL",
    ipc(value) {
      messages++;
      if (typeof value === "string" && /^[a-f0-9]{64}$/.test(value)) proof = value;
    },
  });
  if (exit !== 0 || messages !== 1) return null;
  return antigravityGeneration(() => file, host.uid, proof);
}

export function currentAntigravityGeneration() {
  return readGeneration({
    system: process.platform,
    arch: process.arch,
    client: Bun.which("agy"),
    defaultLocation: !["AGY_HOME", "GEMINI_CLI_HOME", "GOOGLE_APPLICATION_CREDENTIALS"].some(
      (name) => name in process.env
    ),
    directory: import.meta.dir,
    bun: process.versions.bun ? process.execPath : "",
    regular: (path) => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true,
    uid: process.getuid?.(),
    marker: markerMetadata,
    run: (argv, options) => Bun.spawn(argv, options).exited,
  });
}

type GenerationReader = () => string | null | Promise<string | null>;

async function generation(get: GenerationReader) {
  try {
    return await get();
  } catch {
    // intentional-swallow: unavailable metadata precludes comparison, never a balance.
    return null;
  }
}

/** Create once per private Cockpit instance. Only the projected result is shared. */
export function createAntigravityReader(
  usage: () => Promise<string | null>,
  now: () => number = Date.now,
  readGeneration?: GenerationReader
): () => Promise<QuotaReading | null> {
  let pending: Promise<QuotaReading | null> | undefined;
  const timing = createAntigravityTiming();

  async function read() {
    const before = readGeneration ? await generation(readGeneration) : null;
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
    const after = before ? await generation(readGeneration) : null;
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
