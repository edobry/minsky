#!/usr/bin/env bun
/** Bounded, silent launchd sampling. Only local files and loopback Postgres. */
import { constants, promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveClaudeJsonPath } from "../packages/domain/src/mcp/claude-code-paths";
import {
  MAX_META_LINE_CHARS,
  type CodexSessionReader,
} from "../packages/domain/src/capacity/collector";
import {
  createClaudeConfigReader,
  latestRateLimitLine,
  MAX_TAIL_BYTES,
} from "../packages/domain/src/capacity/local-sources";
import {
  nodeLocalFs,
  readCapacityKey,
  DEFAULT_DEADLINE_MS,
} from "../packages/domain/src/capacity/live";
import { sampleQuota, SAMPLE_WINDOW_MS } from "../packages/domain/src/capacity/sampler";
import type { QuotaObservation } from "../packages/domain/src/capacity/history-store";

const MAX_ENTRIES = 2048;
const MAX_SESSIONS = 8;
const DAYS = 7;
const FILE = /^rollout-.*-([0-9a-f-]{36})\.jsonl$/i;
const TICK_TIMEOUT_MS = 20_000;
const noopReader: CodexSessionReader = {
  readMetaLine: async () => "",
  readLatestRateLimitLine: async () => null,
};
const sources = {
  now: Date.now,
  monotonicNow: () => performance.now(),
  deadlineMs: DEFAULT_DEADLINE_MS,
  timers: {
    set: (callback: () => void, ms: number) => setTimeout(callback, ms),
    clear: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
  claude: createClaudeConfigReader({ configPath: resolveClaudeJsonPath(), fs: nodeLocalFs }),
  codex: noopReader,
};

interface SessionCandidate {
  path: string;
  sessionId: string;
  modified: number;
}

// A directory cursor stays in memory only when a scan needs another tick.
// Reopening and skipping a growing prefix would make the work unbounded.
async function* recentSessions(
  now: () => number
): AsyncGenerator<SessionCandidate[], SessionCandidate[]> {
  const root = join(process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"), "sessions");
  const candidates: SessionCandidate[] = [];
  const page = () =>
    candidates
      .splice(0)
      .sort((a, b) => b.modified - a.modified)
      .slice(0, MAX_SESSIONS);
  if (!(await fs.lstat(root)).isDirectory()) return [];
  let remaining = MAX_ENTRIES;
  let nowMs = now();
  const date = new Date(nowMs);
  date.setHours(0, 0, 0, 0);
  const expired = () => {
    const oldest = new Date(nowMs);
    oldest.setHours(0, 0, 0, 0);
    oldest.setDate(oldest.getDate() - DAYS + 1);
    return date < oldest;
  };
  for (let day = 0; day < DAYS && !expired(); day++, date.setDate(date.getDate() - 1)) {
    let dir = root;
    try {
      for (const part of [date.getFullYear(), date.getMonth() + 1, date.getDate()]) {
        dir = join(dir, String(part).padStart(2, "0"));
        if (!(await fs.lstat(dir)).isDirectory()) throw new Error("invalid-day");
      }
      for await (const entry of await fs.opendir(dir)) {
        const sessionId = FILE.exec(entry.name)?.[1];
        if (sessionId && entry.isFile()) {
          const path = join(dir, entry.name);
          const stat = await fs.lstat(path).catch(() => null);
          if (stat?.isFile() && stat.mtimeMs >= nowMs - SAMPLE_WINDOW_MS)
            candidates.push({ path, sessionId, modified: stat.mtimeMs });
        }
        if (--remaining === 0) {
          yield page();
          remaining = MAX_ENTRIES;
          nowMs = now();
          if (expired()) return [];
        }
      }
    } catch {
      // intentional-swallow: missing, inaccessible or rotated day.
    }
  }
  return page();
}

async function sampleSession(path: string, sessionId: string, key: Uint8Array) {
  // Pin both reads to the same descriptor even if the file rotates.
  const handle = await fs.open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.()) return [];
    const read = async (length: number, position: number) => {
      const buffer = Buffer.alloc(length);
      if ((await handle.read(buffer, 0, length, position)).bytesRead !== length)
        throw new Error("short-read");
      return buffer.toString("utf8");
    };
    const codex: CodexSessionReader = {
      async readMetaLine() {
        const head = await read(Math.min(stat.size, MAX_META_LINE_CHARS), 0);
        return head.includes("\n") ? (head.split("\n", 1)[0] ?? "") : "";
      },
      async readLatestRateLimitLine() {
        const length = Math.min(stat.size, MAX_TAIL_BYTES);
        return latestRateLimitLine(await read(length, stat.size - length), length === stat.size);
      },
    };
    return await sampleQuota({ provider: "openai", sessionId }, { ...sources, codex }, key);
  } finally {
    await handle.close();
  }
}

async function sampleClaude(key: Uint8Array) {
  // The installer checks --version once. Fail closed on a changed executable.
  const [binary, fingerprint, claudeVersion] = process.argv.slice(2);
  if (!binary || !fingerprint || !claudeVersion) return [];
  const stat = await fs.stat(binary);
  if (fingerprint !== `${stat.dev}-${stat.ino}-${stat.size}-${Math.floor(stat.mtimeMs / 1000)}`)
    return [];
  return sampleQuota({ provider: "anthropic", claudeVersion }, sources, key);
}

async function boundedSource(work: Promise<QuotaObservation[]>): Promise<QuotaObservation[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<QuotaObservation[]>((resolve) => {
        timer = setTimeout(() => resolve([]), DEFAULT_DEADLINE_MS);
      }),
    ]);
  } catch {
    // intentional-swallow: one unavailable source must not suppress another.
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function tick(scan: ReturnType<typeof recentSessions>, progress: { more: boolean }) {
  const key = await readCapacityKey();
  const codex = scan.next().then(async ({ done, value: sessions }) => {
    progress.more = !done;
    const results = await Promise.allSettled(
      sessions.map(({ path, sessionId }) => sampleSession(path, sessionId, key))
    );
    return results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
  });
  const batches = (
    await Promise.all([boundedSource(sampleClaude(key)), boundedSource(codex)])
  ).filter((rows) => rows.length);
  if (!batches.length) return 0;
  const { log, setProcessRole } = await import("@minsky/shared/logger");
  setProcessRole("one-shot-command");
  log._internal.programLogger.silent = true;
  log._internal.agentLogger.silent = true;
  const { withLocalHistoryStore } = await import(
    "../packages/domain/src/capacity/local-history-store"
  );
  return withLocalHistoryStore(async (store) => {
    const writes = await Promise.allSettled(batches.map((rows) => store.appendQuota(rows)));
    return writes.some((result) => result.status === "rejected") ? 1 : 0;
  });
}

// Normally exit after one page and let StartInterval schedule the next scan.
// On overflow launchd suppresses overlapping starts while we hold the cursor.
const intervalMs = Number(process.env.CAPACITY_INTERVAL_SECONDS) * 1000;
const scan = recentSessions(sources.now);
let status = 0;
while (true) {
  const watchdog = setTimeout(() => process.exit(1), TICK_TIMEOUT_MS);
  const progress = { more: false };
  try {
    status = Math.max(status, await tick(scan, progress));
  } catch {
    // intentional-swallow: never log paths, provider data or database errors.
    status = 1;
  } finally {
    clearTimeout(watchdog);
  }
  if (!progress.more || !Number.isSafeInteger(intervalMs) || intervalMs < 1000)
    process.exit(status);
  await Bun.sleep(intervalMs);
}
