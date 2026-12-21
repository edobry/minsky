/**
 * Bounded readers for local client state (mt#5510).
 *
 * The readers decide WHAT to read and how much; the `LocalFs` port does the
 * reading. Production wiring (`live.ts`) backs the port with no-follow opens of
 * owner-owned regular files; tests back it with an in-memory tree.
 *
 * - **Codex**: the selected session is found by UUID only, inside the dated
 *   `<root>/YYYY/MM/DD/` tree, newest day first, among regular files named
 *   `rollout-<ts>-<uuid>.jsonl` or the resumed `…-<uuid>_<continuation>.jsonl`;
 *   the newest segment wins and an older one never stands in for it. Symlinks
 *   and anything else never match, and the
 *   walk is capped in directories and entries. Only the first line (identity)
 *   and a capped tail (latest rate-limit event) are read. An unfinished or
 *   corrupt newest rate-limit event is a failure, never replaced by an older one.
 * - **Claude**: the config file is read up to a size cap and scanned once; only
 *   `oauthAccount.accountUuid` and `cachedUsageUtilization` are decoded, and
 *   every other value (credentials included) is skipped undecoded.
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

const UUID_TEXT = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ROLLOUT_NAME = new RegExp(
  `^rollout-(\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2})-(${UUID_TEXT})(?:_(${UUID_TEXT}))?\\.jsonl$`,
  "i"
);

export interface RolloutName {
  readonly timestamp: string;
  /** The FIRST uuid. A resumed file's second uuid is a continuation, never a conversation. */
  readonly conversationId: string;
  readonly continuationId?: string;
}

/**
 * Strict parser for `rollout-<timestamp>-<conversation>.jsonl` and
 * `rollout-<timestamp>-<conversation>_<continuation>.jsonl`. The name only
 * nominates a file; identity is confirmed from the file's `session_meta`.
 */
export function parseRolloutName(name: string): RolloutName | null {
  const match = ROLLOUT_NAME.exec(name);
  if (match === null) return null;
  const [, timestamp = "", conversationId = "", continuationId] = match;
  return continuationId === undefined
    ? { timestamp, conversationId: conversationId.toLowerCase() }
    : {
        timestamp,
        conversationId: conversationId.toLowerCase(),
        continuationId: continuationId.toLowerCase(),
      };
}

/**
 * The newest rollout for a conversation within one directory. A same-name
 * entry that is not a regular file refuses the whole lookup, and two newest
 * files sharing a timestamp are ambiguous: neither may let an older segment
 * stand in for the live one.
 */
function pickActiveSegment(entries: readonly DirEntry[], sessionId: string): string | null {
  const named = entries.flatMap((entry) => {
    const parsed = parseRolloutName(entry.name);
    return parsed?.conversationId === sessionId.toLowerCase() ? [{ entry, parsed }] : [];
  });
  if (named.length === 0) return null;
  if (named.some(({ entry }) => entry.kind !== "file")) {
    throw new CapacitySourceError("unavailable");
  }
  named.sort((a, b) => (a.parsed.timestamp < b.parsed.timestamp ? 1 : -1));
  const [newest, runnerUp] = named;
  if (newest === undefined) return null;
  if (runnerUp !== undefined && runnerUp.parsed.timestamp === newest.parsed.timestamp) {
    throw new CapacitySourceError("malformed");
  }
  return newest.entry.name;
}

async function findSessionFile(
  root: string,
  sessionId: string,
  fs: LocalFs,
  signal: AbortSignal
): Promise<string> {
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
        const match = pickActiveSegment(entries, sessionId);
        if (match !== null) return `${dayDir}/${match}`;
      }
    }
  }
  throw new CapacitySourceError("unavailable");
}

const own = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;

/** A `rate_limits` JSON key, not the same text escaped inside a string value. */
const RATE_LIMITS_KEY = /(^|[^\\])"rate_limits"\s*:/;

/**
 * Whether a line is a usable rate-limit event. A line naming the key that
 * cannot be read as one is a corrupt newer event, so it throws rather than
 * letting an older event stand in for the current answer.
 */
function isRateLimitEvent(line: string): boolean {
  if (!RATE_LIMITS_KEY.test(line)) return false;
  if (line.length > MAX_EVENT_LINE_CHARS) throw new CapacitySourceError("too-large");
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    throw new CapacitySourceError("malformed");
  }
  const payload = own(event, "payload");
  if (own(event, "type") !== "event_msg" || own(payload, "type") !== "token_count") return false;
  const limits = own(payload, "rate_limits");
  if (limits === null) return false;
  if (typeof limits !== "object" || Array.isArray(limits)) {
    throw new CapacitySourceError("malformed");
  }
  return true;
}

/**
 * The newest rate-limit event in a chunk, or null if there is none. Scanning
 * stops at the newest line naming `rate_limits`: an unfinished trailing write
 * is `interrupted`, a corrupt one `malformed`. When the chunk does not start at
 * the file's start, its first line may be cut and is ignored.
 */
export function latestRateLimitLine(chunk: string, startsAtFileStart: boolean): string | null {
  const lines = chunk.split("\n");
  const unfinished = lines.pop() ?? "";
  if (!startsAtFileStart) lines.shift();
  if (RATE_LIMITS_KEY.test(unfinished)) throw new CapacitySourceError("interrupted");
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

export function createClaudeConfigReader(options: {
  readonly configPath: string;
  readonly fs: LocalFs;
  readonly maxBytes?: number;
}): ClaudeConfigReader {
  const { configPath, fs, maxBytes = MAX_CLAUDE_CONFIG_BYTES } = options;
  return {
    async read(signal, onRefusal): Promise<ClaudeConfigSubset> {
      const { text, coversFile } = await fs
        .read(configPath, { from: "start", maxBytes })
        .catch((error: unknown) => {
          if (error instanceof CapacitySourceError && error.missing) onRefusal?.("config-missing");
          throw error;
        });
      if (!coversFile) throw new CapacitySourceError("too-large");
      checkAborted(signal);
      return scanClaudeConfig(text, () => onRefusal?.("identity-invalid"));
    },
  };
}

const OAUTH_ACCOUNT_KEY = "oauthAccount";
const ACCOUNT_UUID_KEY = "accountUuid";
const USAGE_CACHE_KEY = "cachedUsageUtilization";
const CLOSERS: Readonly<Record<string, string>> = { "{": "}", "[": "]" };
const LITERAL_CHAR = /[-+.0-9a-zA-Z]/;

/**
 * Selective scanner over Claude Code's config. It walks the structure and
 * decodes only object keys, `oauthAccount.accountUuid` and the
 * `cachedUsageUtilization` value; every other value — including credentials —
 * is skipped by its delimiters without being decoded. Iterative, so nesting
 * depth cannot exhaust the stack.
 */
class ConfigScanner {
  private i = 0;
  constructor(private readonly text: string) {}

  private fail(): never {
    throw new CapacitySourceError("malformed");
  }

  private ws(): void {
    while (/\s/.test(this.text[this.i] ?? "")) this.i++;
  }

  private expect(char: string): void {
    this.ws();
    if (this.text[this.i] !== char) this.fail();
    this.i++;
  }

  private peek(): string {
    this.ws();
    return this.text[this.i] ?? "";
  }

  /** Advances past one string; with `decode`, returns its value. */
  private string(decode: boolean): string | undefined {
    const start = this.i;
    if (this.text[this.i] !== '"') this.fail();
    for (this.i++; this.i < this.text.length; this.i++) {
      const c = this.text[this.i];
      if (c === "\\") this.i++;
      else if (c === '"') {
        this.i++;
        if (!decode) return undefined;
        try {
          return JSON.parse(this.text.slice(start, this.i)) as string;
        } catch {
          this.fail();
        }
      }
    }
    return this.fail();
  }

  /** Advances past one value of any kind, checking only that brackets balance. */
  skipValue(): void {
    const first = this.peek();
    if (first === '"') return void this.string(false);
    if (CLOSERS[first] === undefined) {
      const start = this.i;
      while (LITERAL_CHAR.test(this.text[this.i] ?? "")) this.i++;
      if (this.i === start) this.fail();
      return;
    }
    const stack: string[] = [];
    do {
      const c = this.peek();
      if (c === '"') this.string(false);
      else if (CLOSERS[c] !== undefined) {
        stack.push(CLOSERS[c] ?? "");
        this.i++;
      } else if (c === "}" || c === "]") {
        if (stack.pop() !== c) this.fail();
        this.i++;
      } else if (c === "," || c === ":" || LITERAL_CHAR.test(c)) this.i++;
      else this.fail();
    } while (stack.length > 0);
  }

  /** Iterates an object's members, handing each key to `onMember` positioned at its value. */
  members(onMember: (key: string) => void): void {
    this.expect("{");
    if (this.peek() === "}") return void this.i++;
    for (;;) {
      this.ws();
      const key = this.string(true) ?? "";
      this.expect(":");
      onMember(key);
      if (this.peek() === "}") return void this.i++;
      this.expect(",");
    }
  }

  peekObject(): boolean {
    return this.peek() === "{";
  }

  stringValue(): string | undefined {
    if (this.peek() === '"') return this.string(true);
    this.skipValue();
    return undefined;
  }

  parsedValue(): unknown {
    const start = this.peek() === "" ? this.fail() : this.i;
    this.skipValue();
    try {
      return JSON.parse(this.text.slice(start, this.i));
    } catch {
      return this.fail();
    }
  }

  end(): void {
    if (this.peek() !== "") this.fail();
  }
}

export function scanClaudeConfig(text: string, invalidIdentity?: () => void): ClaudeConfigSubset {
  const scan = new ConfigScanner(text);
  const seen = new Set<string>();
  const once = (key: string) => {
    if (seen.has(key)) throw new CapacitySourceError("malformed");
    seen.add(key);
  };
  let accountUuid: string | undefined;
  let usageCache: unknown;
  scan.members((key) => {
    if (key === USAGE_CACHE_KEY) {
      once(key);
      usageCache = scan.parsedValue();
    } else if (key === OAUTH_ACCOUNT_KEY) {
      once(key);
      if (scan.peekObject()) {
        scan.members((inner) => {
          if (inner !== ACCOUNT_UUID_KEY) return scan.skipValue();
          once(`${key}.${inner}`);
          accountUuid = scan.stringValue();
          if (accountUuid === undefined) invalidIdentity?.();
        });
      } else scan.skipValue();
    } else scan.skipValue();
  });
  scan.end();
  return { accountUuid, usageCache };
}
