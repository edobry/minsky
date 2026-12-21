#!/usr/bin/env bun
/** Bounded, silent local sampling. Only local files and loopback Postgres. */
import { Database } from "bun:sqlite";
import { closeSync, constants, fstatSync, lstatSync, openSync, promises as fs } from "node:fs";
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
  parseRolloutName,
} from "../packages/domain/src/capacity/local-sources";
import {
  nodeLocalFs,
  defaultCapacityStateDir,
  DEFAULT_DEADLINE_MS,
} from "../packages/domain/src/capacity/live";
import {
  collectSample,
  persistSample,
  SAMPLE_WINDOW_MS,
  type Sample,
  type SampleOutcome,
  type SkipReason,
} from "../packages/domain/src/capacity/sampler";
import { recordTick, type TickOutcomes } from "../packages/domain/src/capacity/sampler-health";

const MAX_ENTRIES = 2048;
const MAX_SESSIONS = 8;
const DAYS = 7;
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
  /** Filename timestamp, used to keep only the newest segment per conversation. */
  stamp: string;
}

// One live segment per conversation: an older original never stands in for a
// newer resumed file, a tie is ambiguous, and a non-regular same-conversation
// entry (symlink) refuses the conversation, as the live reader does.
function newestSegments(candidates: SessionCandidate[], blocked: Set<string>): SessionCandidate[] {
  const byConversation = new Map<string, SessionCandidate | null>();
  for (const candidate of candidates) {
    const held = byConversation.get(candidate.sessionId);
    if (held === undefined || (held !== null && candidate.stamp > held.stamp)) {
      byConversation.set(candidate.sessionId, candidate);
    } else if (held !== null && candidate.stamp === held.stamp) {
      byConversation.set(candidate.sessionId, null);
    }
  }
  return [...byConversation.values()].flatMap((c) =>
    c !== null && !blocked.has(c.sessionId) ? [c] : []
  );
}

// A directory cursor stays in memory only when a scan needs another tick.
// Reopening and skipping a growing prefix would make the work unbounded.
async function* recentSessions(
  now: () => number
): AsyncGenerator<SessionCandidate[], SessionCandidate[]> {
  const root = join(process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"), "sessions");
  const candidates: SessionCandidate[] = [];
  const blocked = new Set<string>();
  const page = () =>
    newestSegments(candidates.splice(0), blocked)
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
        const parsed = parseRolloutName(entry.name);
        const sessionId = parsed?.conversationId;
        if (sessionId && !entry.isFile()) blocked.add(sessionId);
        if (parsed && sessionId && entry.isFile()) {
          const path = join(dir, entry.name);
          const stat = await fs.lstat(path).catch(() => null);
          if (stat?.isFile() && stat.mtimeMs >= nowMs - SAMPLE_WINDOW_MS)
            candidates.push({ path, sessionId, modified: stat.mtimeMs, stamp: parsed.timestamp });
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

function skip(reason: SkipReason): Sample {
  return { kind: "skipped", reason };
}

async function sampleSession(path: string, sessionId: string): Promise<Sample> {
  // Pin both reads to the same descriptor even if the file rotates.
  const handle = await fs.open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.()) return skip("unavailable");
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
    return await collectSample({ provider: "openai", sessionId }, { ...sources, codex });
  } finally {
    await handle.close();
  }
}

async function sampleClaude(): Promise<Sample> {
  // The installer checks --version once. Fail closed on a changed executable.
  const [binary, fingerprint, claudeVersion] = process.argv.slice(2);
  if (!binary || !fingerprint || !claudeVersion) {
    const disabled = process.env.CAPACITY_CLAUDE_DISABLED;
    return skip(
      disabled === "unsupported-version" ||
        disabled === "probe-failed" ||
        disabled === "probe-timeout"
        ? disabled
        : "client-missing"
    );
  }
  try {
    const stat = await fs.stat(binary);
    if (fingerprint !== `${stat.dev}-${stat.ino}-${stat.size}-${Math.floor(stat.mtimeMs / 1000)}`)
      return skip("client-changed");
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    return skip(missing ? "client-missing" : "unavailable");
  }
  return collectSample({ provider: "anthropic", claudeVersion }, sources);
}

async function boundedSource(work: Promise<Sample>): Promise<Sample> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<Sample>((resolve) => {
        timer = setTimeout(() => resolve(skip("timeout")), DEFAULT_DEADLINE_MS);
      }),
    ]);
  } catch {
    // intentional-swallow: one unavailable source must not suppress another.
    return skip("unavailable");
  } finally {
    clearTimeout(timer);
  }
}

// One outcome per provider and tick. Any accepted Codex rows take precedence,
// otherwise report the most recently modified candidate's refusal.
async function sampleCodex(
  scan: ReturnType<typeof recentSessions>,
  progress: { more: boolean }
): Promise<Sample> {
  const { done, value: sessions } = await scan.next();
  progress.more = !done;
  const results = await Promise.all(
    sessions.map(({ path, sessionId }) =>
      sampleSession(path, sessionId).catch(() => skip("unavailable"))
    )
  );
  const rows = results.flatMap((result) => (result.kind === "ready" ? result.rows : []));
  return rows.length ? { kind: "ready", rows } : (results[0] ?? skip("no-candidates"));
}

interface TickProgress {
  more: boolean;
  claude?: SampleOutcome;
  codex?: SampleOutcome;
}

async function tick(scan: ReturnType<typeof recentSessions>, progress: TickProgress) {
  const [claude, codex] = await Promise.all([
    boundedSource(sampleClaude()),
    boundedSource(sampleCodex(scan, progress)),
  ]);
  // Preserve completed outcomes even if the other provider hits the watchdog.
  if (claude.kind === "skipped") progress.claude = claude.reason;
  if (codex.kind === "skipped") progress.codex = codex.reason;
  if (progress.claude && progress.codex) return 0;

  try {
    const { log, setProcessRole } = await import("@minsky/shared/logger");
    setProcessRole("one-shot-command");
    log._internal.programLogger.silent = true;
    log._internal.agentLogger.silent = true;
    const { withLocalHistoryStore } = await import(
      "../packages/domain/src/capacity/local-history-store"
    );
    await withLocalHistoryStore(async (store) => {
      const write = async (provider: keyof TickOutcomes, sample: Sample) => {
        progress[provider] = await persistSample(sample, store);
      };
      await Promise.all([write("claude", claude), write("codex", codex)]);
    });
    return progress.claude === "persistence-failed" || progress.codex === "persistence-failed"
      ? 1
      : 0;
  } catch {
    // intentional-swallow: setup errors may contain credentials. Preserve refusals.
    progress.claude ??= "persistence-failed";
    progress.codex ??= "persistence-failed";
    return 1;
  }
}

function saveHealth(atMs: number, outcomes: TickOutcomes): void {
  try {
    const dir = defaultCapacityStateDir();
    const parent = lstatSync(dir);
    const uid = process.getuid?.();
    if (!parent.isDirectory() || parent.uid !== uid || parent.mode & 0o077) return;
    const path = join(dir, "sampler-health.sqlite");
    const fd = openSync(
      path,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || stat.mode & 0o077) return;
      const db = new Database(path, { readwrite: true, create: false });
      try {
        recordTick(db, atMs, outcomes);
      } finally {
        db.close(false);
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // intentional-swallow: diagnostics must never affect history or log errors.
  }
}

// The Ops parent schedules every page. Never run a second timer loop in
// parallel. A disconnected or stalled parent must not strand the cursor.
const supervised = process.env.CAPACITY_OPS === "1";
if (supervised) {
  process.once("disconnect", () => process.exit(1));
  const { holdOpsLock } = await import("./capacity-ops-lock");
  holdOpsLock("sampler");
}
const CURSOR_IDLE_MS = 120_000;

// Normally exit after one page and let StartInterval schedule the next scan.
// On overflow launchd suppresses overlapping starts while we hold the cursor.
const intervalMs = Number(process.env.CAPACITY_INTERVAL_SECONDS) * 1000;
const scan = recentSessions(sources.now);
let status = 0;
while (true) {
  const atMs = sources.now();
  const progress: TickProgress = { more: false };
  const finish = (fallback: "timeout" | "interrupted") =>
    saveHealth(atMs, { claude: progress.claude ?? fallback, codex: progress.codex ?? fallback });
  const watchdog = setTimeout(() => {
    finish("timeout");
    process.exit(1);
  }, TICK_TIMEOUT_MS);
  try {
    status = Math.max(status, await tick(scan, progress));
  } catch {
    // intentional-swallow: never log paths, provider data or database errors.
    status = 1;
  } finally {
    clearTimeout(watchdog);
    finish("interrupted");
  }
  if (supervised && progress.more) {
    const idle = setTimeout(() => process.exit(1), CURSOR_IDLE_MS);
    await new Promise<void>((resolve) => {
      process.once("message", () => resolve());
      process.send?.(status === 0);
    });
    clearTimeout(idle);
    status = 0;
    continue;
  }
  if (!progress.more || !Number.isSafeInteger(intervalMs) || intervalMs < 1000)
    process.exit(status);
  await Bun.sleep(intervalMs);
}
