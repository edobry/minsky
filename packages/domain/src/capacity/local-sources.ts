/**
 * Bounded readers for local client state (mt#5510).
 *
 * The readers decide WHAT to read and how much; the `LocalFs` port does the
 * reading. Production wiring (`live.ts`) backs the port with no-follow opens of
 * owner-owned regular files; tests back it with an in-memory tree.
 *
 * - **Codex**: the selected session is found by UUID only, inside the dated
 *   `<root>/YYYY/MM/DD/` tree, newest day first, among regular files named
 *   `rollout-…-<uuid>.jsonl`. Symlinks and anything else never match, and the
 *   walk is capped in directories and entries. Only the first line (identity)
 *   and a capped tail (latest rate-limit event) are read; an unterminated line
 *   is a write in progress and is never used.
 * - **Claude**: the config file is read up to a size cap and parsed once; only
 *   `oauthAccount.accountUuid` and `cachedUsageUtilization` are kept.
 */
import { CapacitySourceError, MAX_META_LINE_CHARS } from "./collector";
import type { ClaudeConfigReader, ClaudeConfigSubset, CodexSessionReader } from "./collector";

export const MAX_TAIL_BYTES = 2 * 1024 * 1024;
const MAX_EVENT_LINE_CHARS = 256 * 1024;
export const MAX_CLAUDE_CONFIG_BYTES = 16 * 1024 * 1024;
const MAX_DIRS_VISITED = 1_500;
const MAX_ENTRIES_PER_DIR = 10_000;
const YEAR = /^\d{4}$/;
const MONTH_OR_DAY = /^\d{2}$/;

export interface DirEntry {
  readonly name: string;
  /** Symlinks and special files are `other`, so they can never be selected. */
  readonly kind: "file" | "dir" | "other";
}

export interface ReadWindow {
  readonly from: "start" | "end";
  readonly maxBytes: number;
}

export interface LocalFs {
  readdir(path: string): Promise<readonly DirEntry[]>;
  /** Reads at most `maxBytes` from one end of a regular file the caller owns. */
  read(path: string, window: ReadWindow): Promise<{ text: string; coversFile: boolean }>;
}

const checkAborted = (signal: AbortSignal) => {
  if (signal.aborted) throw new CapacitySourceError("unavailable");
};

async function listDirs(fs: LocalFs, path: string, pattern: RegExp): Promise<string[]> {
  const entries = await fs.readdir(path);
  if (entries.length > MAX_ENTRIES_PER_DIR) throw new CapacitySourceError("too-large");
  return entries
    .filter((e) => e.kind === "dir" && pattern.test(e.name))
    .map((e) => e.name)
    .sort()
    .reverse();
}

async function findSessionFile(
  root: string,
  sessionId: string,
  fs: LocalFs,
  signal: AbortSignal
): Promise<string> {
  const suffix = `-${sessionId}.jsonl`;
  let visited = 0;
  const visit = () => {
    checkAborted(signal);
    if (++visited > MAX_DIRS_VISITED) throw new CapacitySourceError("too-large");
  };
  for (const year of await listDirs(fs, root, YEAR)) {
    visit();
    for (const month of await listDirs(fs, `${root}/${year}`, MONTH_OR_DAY)) {
      visit();
      for (const day of await listDirs(fs, `${root}/${year}/${month}`, MONTH_OR_DAY)) {
        visit();
        const dayDir = `${root}/${year}/${month}/${day}`;
        const entries = await fs.readdir(dayDir);
        if (entries.length > MAX_ENTRIES_PER_DIR) throw new CapacitySourceError("too-large");
        const match = entries.find(
          (e) => e.kind === "file" && e.name.startsWith("rollout-") && e.name.endsWith(suffix)
        );
        if (match !== undefined) return `${dayDir}/${match.name}`;
      }
    }
  }
  throw new CapacitySourceError("unavailable");
}

function isRateLimitEvent(line: string): boolean {
  if (line.length > MAX_EVENT_LINE_CHARS || !line.includes("rate_limits")) return false;
  try {
    const event: unknown = JSON.parse(line);
    if (typeof event !== "object" || event === null) return false;
    const { type, payload } = event as { type?: unknown; payload?: unknown };
    if (type !== "event_msg" || typeof payload !== "object" || payload === null) return false;
    const { type: payloadType, rate_limits: limits } = payload as Record<string, unknown>;
    return payloadType === "token_count" && typeof limits === "object" && limits !== null;
  } catch {
    // intentional-swallow: an unparseable line is simply not a rate-limit event
    return false;
  }
}

/**
 * The last newline-terminated rate-limit event in a chunk. The text after the
 * final newline is an unfinished write; when the chunk does not start at the
 * file's start, its first line may be cut and is dropped too.
 */
export function latestRateLimitLine(chunk: string, startsAtFileStart: boolean): string | null {
  const lines = chunk.split("\n");
  lines.pop();
  if (!startsAtFileStart) lines.shift();
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    if (isRateLimitEvent(line)) return line;
  }
  return null;
}

export function createCodexSessionReader(options: {
  readonly sessionsRoot: string;
  readonly fs: LocalFs;
}): CodexSessionReader {
  const { sessionsRoot, fs } = options;
  const located = new Map<string, Promise<string>>();
  const locate = (sessionId: string, signal: AbortSignal) => {
    const known = located.get(sessionId) ?? findSessionFile(sessionsRoot, sessionId, fs, signal);
    located.set(sessionId, known);
    return known;
  };
  return {
    async readMetaLine(sessionId, signal) {
      const path = await locate(sessionId, signal);
      const { text, coversFile } = await fs.read(path, {
        from: "start",
        maxBytes: MAX_META_LINE_CHARS,
      });
      const end = text.indexOf("\n");
      if (end < 0) throw new CapacitySourceError(coversFile ? "interrupted" : "too-large");
      // eslint-disable-next-line custom/no-unsafe-string-truncation -- cut at a newline, never mid-pair
      return text.slice(0, end);
    },
    async readLatestRateLimitLine(sessionId, signal) {
      const path = await locate(sessionId, signal);
      const { text, coversFile } = await fs.read(path, { from: "end", maxBytes: MAX_TAIL_BYTES });
      checkAborted(signal);
      return latestRateLimitLine(text, coversFile);
    },
  };
}

const own = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;

export function createClaudeConfigReader(options: {
  readonly configPath: string;
  readonly fs: LocalFs;
  readonly maxBytes?: number;
}): ClaudeConfigReader {
  const { configPath, fs, maxBytes = MAX_CLAUDE_CONFIG_BYTES } = options;
  return {
    async read(signal): Promise<ClaudeConfigSubset> {
      const { text, coversFile } = await fs.read(configPath, { from: "start", maxBytes });
      if (!coversFile) throw new CapacitySourceError("too-large");
      checkAborted(signal);
      let config: unknown;
      try {
        config = JSON.parse(text);
      } catch {
        throw new CapacitySourceError("malformed");
      }
      return {
        accountUuid: own(own(config, "oauthAccount"), "accountUuid"),
        usageCache: own(config, "cachedUsageUtilization"),
      };
    },
  };
}
