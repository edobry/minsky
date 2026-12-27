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
 *   every other value (credentials included) is skipped undecoded. A second, separate scan of
 *   the same file takes the cached promotion notice (mt#5799) and nothing else, and a third one
 *   the plan name (mt#5961).
 */
import { CapacitySourceError, MAX_META_LINE_CHARS } from "./collector";
import type { ClaudeConfigReader, ClaudeConfigSubset, CodexSessionReader } from "./collector";
import {
  DATED_BOOST_FIELDS,
  matchDatedBoost,
  noticeTexts,
  type DatedBoost,
  type PromotionNoticeSource,
} from "./promotion-notice";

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
    ? { timestamp, conversationId: conversationId }
    : {
        timestamp,
        conversationId: conversationId,
        continuationId: continuationId,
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
    return parsed?.conversationId === sessionId ? [{ entry, parsed }] : [];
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

/** The new or resumed segment whose first UUID names the conversation. */
export async function findCodexRollout(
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
export function latestRateLimitLine(
  chunk: string,
  startsAtFileStart: boolean,
  at?: number
): string | null {
  const lines = chunk.split("\n");
  const unfinished = lines.pop() ?? "";
  if (!startsAtFileStart) lines.shift();
  if (RATE_LIMITS_KEY.test(unfinished)) throw new CapacitySourceError("interrupted");
  let match: string | null = null;
  let plan: unknown;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    if (!isRateLimitEvent(line)) continue;
    if (at === undefined) return line;
    // The sampler can lag a live log. Require the exact event, never a
    // duplicate or evidence carried across a subsequent change of plan.
    const event: unknown = JSON.parse(line);
    const stamp = own(event, "timestamp");
    if (typeof stamp !== "string" || !Number.isFinite(Date.parse(stamp))) return null;
    const time = Date.parse(stamp);
    if (time < at) return match;
    const tier = own(own(own(event, "payload"), "rate_limits"), "plan_type");
    if (typeof tier !== "string" || (plan !== undefined && tier !== plan)) return null;
    plan = tier;
    if (time === at) {
      if (match) return null;
      match = line;
    }
  }
  return match;
}

export interface SamplerFs {
  /** `lstat`-style: a symlink is `other`, so a linked path is never followed. */
  entryKind(path: string): Promise<"dir" | "missing" | "other">;
  /** Rejects with `code: "ENOENT"` for a missing directory; any other rejection is a failed read. */
  opendir(path: string): AsyncIterable<{ readonly name: string; readonly isFile: boolean }>;
  /** Modification time of a regular file, or null if it is missing or not regular. */
  fileMtimeMs(path: string): Promise<number | null>;
}

export interface RecentRolloutOptions {
  readonly root: string;
  readonly fs: SamplerFs;
  readonly now: () => number;
  readonly windowMs: number;
  readonly days: number;
  /** Entries read per page; one directory pass in total, never a second scan. */
  readonly maxEntries: number;
  readonly maxSessions: number;
}

export interface RecentRollout {
  readonly path: string;
  readonly sessionId: string;
  readonly modified: number;
}

const MAX_DAY_ENTRIES = MAX_ENTRIES_PER_DIR;
const MAX_SEEN_CONVERSATIONS = 16_384;
const isMissing = (error: unknown) =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";

function dayPath(root: string, date: Date): string[] {
  const parts = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((p) =>
    String(p).padStart(2, "0")
  );
  return parts.map((_, i) => parts.slice(0, i + 1).reduce((path, p) => `${path}/${p}`, root));
}

interface DaySegment {
  stamp: string;
  path: string;
  ties: boolean;
  nonRegular: boolean;
}

/**
 * Sampler selection: one pass over the dated directories, newest day first.
 * A day is finalized only once fully read; each conversation takes its newest
 * segment from the FIRST (newest) day it appears in and is then remembered, so
 * an older day never supplies a stale segment for it. Nothing is emitted for a
 * conversation whose newest segment is a symlink, tied, outside the mtime
 * window, or sits in a day that could not be read completely, and the scan stops
 * at such a day rather than reading older ones. Dated directory components are
 * `lstat`-checked before opening.
 */
export async function* recentRollouts(
  options: RecentRolloutOptions
): AsyncGenerator<RecentRollout[], RecentRollout[]> {
  const { root, fs, now, windowMs, days, maxEntries, maxSessions } = options;
  if ((await fs.entryKind(root)) !== "dir") return [];
  const startOfDay = (ms: number, back = 0) => {
    const d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - back);
    return d;
  };
  const seen = new Set<string>();
  const ready: RecentRollout[] = [];
  const page = () => ready.sort((a, b) => b.modified - a.modified).splice(0, maxSessions);
  const first = startOfDay(now());
  let nowMs = now();
  let remaining = maxEntries;
  let lookups = maxEntries;

  scan: for (let back = 0; back < days; back++) {
    const date = new Date(first);
    date.setDate(first.getDate() - back);
    const components = dayPath(root, date);
    let skipDay = false;
    for (const component of components) {
      const kind = await fs.entryKind(component);
      if (kind === "other") break scan;
      if (kind === "missing") {
        skipDay = true;
        break;
      }
    }
    if (skipDay) continue;
    const dir = components[components.length - 1] ?? root;
    const names = new Map<string, DaySegment>();
    let entries = 0;
    try {
      for await (const entry of fs.opendir(dir)) {
        if (++entries > MAX_DAY_ENTRIES) break scan;
        // A full page yields only once one more entry proves the listing goes on, so a
        // day that ends exactly at the budget is finalized without an idle tick.
        if (remaining <= 0) {
          yield page();
          remaining = maxEntries;
          lookups = maxEntries;
          nowMs = now();
          if (date < startOfDay(nowMs, days - 1)) break scan;
        }
        const parsed = parseRolloutName(entry.name);
        if (parsed !== null) {
          const path = `${dir}/${entry.name}`;
          const held = names.get(parsed.conversationId);
          if (held === undefined || parsed.timestamp > held.stamp) {
            names.set(parsed.conversationId, {
              stamp: parsed.timestamp,
              path,
              ties: false,
              nonRegular: !entry.isFile,
            });
          } else {
            held.ties ||= parsed.timestamp === held.stamp; // an older symlink is not consulted
          }
        }
        remaining--;
      }
    } catch (error) {
      if (isMissing(error)) continue;
      break scan; // partial or failed read: the newest segments are unknown
    }
    for (const [sessionId, found] of names) {
      if (seen.has(sessionId)) continue;
      if (seen.size >= MAX_SEEN_CONVERSATIONS) break scan;
      seen.add(sessionId);
      if (found.nonRegular || found.ties) continue;
      // Mtime lookups have their own per-page budget, so exhausting the listing
      // budget never forces an idle page ahead of a fresh file in a finished day.
      if (lookups <= 0) {
        yield page();
        remaining = maxEntries;
        lookups = maxEntries;
        nowMs = now();
      }
      lookups--;
      const modified = await fs.fileMtimeMs(found.path).catch(() => null);
      if (modified !== null && modified >= nowMs - windowMs) {
        ready.push({ path: found.path, sessionId, modified });
      }
    }
  }
  while (ready.length > maxSessions) yield page();
  return page();
}

export function createCodexSessionReader(options: {
  readonly rateLimitAt?: number;
  readonly sessionsRoot: string;
  readonly fs: LocalFs;
}): CodexSessionReader {
  const { sessionsRoot, fs } = options;
  const located = new Map<string, Promise<string>>();
  const locate = (sessionId: string, signal: AbortSignal) => {
    const known = located.get(sessionId) ?? findCodexRollout(sessionsRoot, sessionId, fs, signal);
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
      return latestRateLimitLine(text, coversFile, options.rateLimitAt);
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

  /** Skips one value; returns its undecoded source text when that is at most `maxChars` long. */
  shortValue(maxChars: number): string | undefined {
    const start = this.peek() === "" ? this.fail() : this.i;
    this.skipValue();
    return this.i - start <= maxChars ? this.text.slice(start, this.i) : undefined;
  }

  /** Decodes one value; undefined when its source text is longer than `maxChars`. */
  shortParsedValue(maxChars: number): unknown {
    const raw = this.shortValue(maxChars);
    if (raw === undefined) return undefined;
    try {
      return JSON.parse(raw);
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

/** Claude Code's cached feature values, the preferred name first. */
const FEATURE_CACHE_KEYS = ["cachedGrowthBookFeatures", "cachedFeatureFlags"] as const;
const NOTICE_LIST_KEY = "tengu_rate_limit_promo_notices";
/** Five times the roughly 2,000 entries seen; a cache beyond it is not looked at. */
const MAX_FEATURE_ENTRIES = 10_000;
const MAX_TIMESTAMP_CHARS = 32;
/** A short list of one-line notices, of which at most 200 characters are ever shown. */
const MAX_NOTICE_LIST_CHARS = 4 * 1024;
/**
 * The limit on a dated entry's source text, decoration included. The entry seen was 2,368
 * characters as compact JSON, and longer in the file, which is indented. 16 KB leaves room for a
 * promotion with several times that decoration, and still rules out a value of another kind.
 * Only the four short members that `matchDatedBoost` needs are decoded, never the decoration.
 */
const MAX_DATED_ENTRY_CHARS = 16 * 1024;
const MAX_DATED_FIELD_CHARS = 1024;

const malformed = () => new CapacitySourceError("malformed");

/** Decodes the named members of a possible dated entry; anything unreadable is no match. */
function datedBoostIn(raw: string): DatedBoost | null {
  const fields = new Map<string, unknown>();
  try {
    const scan = new ConfigScanner(raw);
    scan.members((key) => {
      if (!DATED_BOOST_FIELDS.some((field) => field === key)) return scan.skipValue();
      if (fields.has(key)) throw malformed();
      fields.set(key, scan.shortParsedValue(MAX_DATED_FIELD_CHARS));
    });
  } catch {
    // intentional-swallow: one unreadable entry is not a dated boost and says nothing else
    return null;
  }
  return matchDatedBoost(Object.fromEntries(fields));
}

interface FeatureScan {
  readonly texts: readonly string[] | null;
  readonly dated: readonly DatedBoost[];
}

function scanFeatures(scan: ConfigScanner): FeatureScan {
  const nothing: FeatureScan = { texts: null, dated: [] };
  if (!scan.peekObject()) {
    scan.skipValue();
    return nothing;
  }
  let entries = 0;
  let list: unknown;
  let listed = false;
  // Kept undecoded: the list may follow them, and without a notice they are never read.
  const possible: string[] = [];
  scan.members((key) => {
    if (++entries > MAX_FEATURE_ENTRIES) return scan.skipValue();
    if (key === NOTICE_LIST_KEY) {
      if (listed) throw malformed();
      listed = true;
      list = scan.shortParsedValue(MAX_NOTICE_LIST_CHARS);
    } else if (scan.peekObject()) {
      const raw = scan.shortValue(MAX_DATED_ENTRY_CHARS);
      if (raw !== undefined && DATED_BOOST_FIELDS.every((field) => raw.includes(`"${field}"`))) {
        possible.push(raw);
      }
    } else scan.skipValue();
  });
  const texts = entries > MAX_FEATURE_ENTRIES ? null : noticeTexts(list);
  if (texts === null) return nothing;
  return { texts, dated: possible.flatMap((raw) => datedBoostIn(raw) ?? []) };
}

/**
 * The promotion notice Claude Code cached (mt#5799), or null when it caches none. Separate from
 * `scanClaudeConfig`, so nothing about a notice can change an identity or a usage reading.
 *
 * Returns only the notices' texts, the entries shaped like a dated boost (reduced to window and
 * factor) and the cache's own timestamp. Other entries are discarded undecoded.
 */
export function scanClaudePromotionNotice(text: string): PromotionNoticeSource | null {
  const scan = new ConfigScanner(text);
  const caches = new Map<string, FeatureScan>();
  const stamps = new Map<string, unknown>();
  scan.members((key) => {
    const cache = FEATURE_CACHE_KEYS.find((name) => key === name || key === `${name}At`);
    if (cache === undefined) return scan.skipValue();
    if (caches.has(key) || stamps.has(key)) throw malformed();
    if (key === cache) caches.set(key, scanFeatures(scan));
    else stamps.set(key, scan.shortParsedValue(MAX_TIMESTAMP_CHARS));
  });
  scan.end();
  const name = FEATURE_CACHE_KEYS.find((key) => caches.has(key));
  const found = name === undefined ? undefined : caches.get(name);
  if (!found?.texts) return null;
  const stamp = stamps.get(`${name}At`);
  return {
    cachedAt: typeof stamp === "number" ? stamp : null,
    texts: found.texts,
    dated: found.dated,
  };
}

const PLAN_NAME_KEY = "planDisplayName";
const PROFILE_TIME_KEY = "profileFetchedAt";
/** Room for any plan name or account id; a longer value is not looked at. */
const MAX_PROFILE_FIELD_CHARS = 64;

/** What Claude Code's state file says about the plan of its signed-in account (mt#5961). */
export interface ClaudePlanSource {
  readonly signedIn: boolean;
  /** The plan name as written there; unchecked text, so a caller must match it to a known name. */
  readonly planName: string | null;
  /** When Claude Code last fetched the profile that holds the name. */
  readonly profileAt: number | null;
}

/**
 * Separate from `scanClaudeConfig`, so a plan name cannot change an identity or a usage reading.
 * The account id is not decoded: only whether there is one is returned.
 */
export function scanClaudePlan(text: string): ClaudePlanSource {
  const scan = new ConfigScanner(text);
  const fields = new Map<string, unknown>();
  let seen = false;
  scan.members((key) => {
    if (key !== OAUTH_ACCOUNT_KEY) return scan.skipValue();
    if (seen) throw malformed();
    seen = true;
    if (!scan.peekObject()) return scan.skipValue();
    scan.members((inner) => {
      const isId = inner === ACCOUNT_UUID_KEY;
      if (!isId && inner !== PLAN_NAME_KEY && inner !== PROFILE_TIME_KEY) return scan.skipValue();
      if (fields.has(inner)) throw malformed();
      fields.set(
        inner,
        isId
          ? /^".+"$/.test(scan.shortValue(MAX_PROFILE_FIELD_CHARS) ?? "")
          : scan.shortParsedValue(MAX_PROFILE_FIELD_CHARS)
      );
    });
  });
  scan.end();
  const planName = fields.get(PLAN_NAME_KEY);
  const profileAt = fields.get(PROFILE_TIME_KEY);
  return {
    signedIn: fields.get(ACCOUNT_UUID_KEY) === true,
    planName: typeof planName === "string" ? planName : null,
    profileAt: typeof profileAt === "number" ? profileAt : null,
  };
}

export interface ClaudeStateSource {
  readonly configPath: string;
  readonly fs: LocalFs;
  readonly maxBytes?: number;
}

export interface ClaudeStateReader<T> {
  read(signal: AbortSignal): Promise<T>;
}

/** Reads the same file as `createClaudeConfigReader`, under the same size cap. */
function claudeStateReader<T>(
  { configPath, fs, maxBytes = MAX_CLAUDE_CONFIG_BYTES }: ClaudeStateSource,
  scan: (text: string) => T
): ClaudeStateReader<T> {
  return {
    async read(signal) {
      const { text, coversFile } = await fs.read(configPath, { from: "start", maxBytes });
      if (!coversFile) throw new CapacitySourceError("too-large");
      checkAborted(signal);
      return scan(text);
    },
  };
}

export const createClaudeNoticeReader = (source: ClaudeStateSource) =>
  claudeStateReader(source, scanClaudePromotionNotice);

export const createClaudePlanReader = (source: ClaudeStateSource) =>
  claudeStateReader(source, scanClaudePlan);
