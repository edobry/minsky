/**
 * Token use read from Claude Code transcript lines (mt#5839): parse, count each
 * message once, bucket and weigh. Pure: no file, clock or network access.
 *
 * Privacy: transcripts hold private text. Sources keep token counts, timestamps,
 * stop reasons, message ids, and the model and agent type names as written.
 * Only `buildUsageReport` output is safe to print: it drops message ids, shows a
 * model only when it is in the price table and an agent type only when it is
 * built in or the caller trusts it, and labels every other name `other-<n>`.
 */
import { createHash } from "node:crypto";
import {
  PRICE_READ_ON,
  PRICE_SOURCE,
  REFERENCE_INPUT_RATE,
  REFERENCE_MODEL,
  priceFor,
} from "./transcript-usage-prices";

export interface Tokens {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

export interface RawUsage extends Tokens {
  messageId: string;
  model: string;
  timeMs: number;
  /** Part of `cacheWrite` written with the one-hour lifetime. */
  cacheWrite1h: number;
  /** Part of `cacheWrite` whose lifetime the transcript does not state. */
  cacheWriteUnsplit: number;
  fast: boolean;
}

export interface FileUsage {
  usages: RawUsage[];
  /** Every assistant line that names a message, with or without usage. */
  snapshots: { messageId: string; timeMs: number }[];
  /** The timestamp of every line that has one, except attachments. */
  activityMs: number[];
  startMs: number | null;
  lastMs: number | null;
  unreadableLines: number;
  /** The final line is not whole: still being written, or cut off. */
  cutOff: boolean;
  /** The last turn ended and nothing was said after it. */
  turnEnded: boolean;
}

export interface SourceUsage extends FileUsage {
  id: string;
  kind: "main" | "worker";
  /** Lower wins when two files of the same kind hold the same message. */
  order: number;
  agentType: string | null;
  metaModel: string | null;
  metaFinished: boolean;
}

export interface CountedMessage extends RawUsage {
  /** Index into the sources array of the file that owns this message. */
  owner: number;
}

export interface Range {
  sinceMs: number;
  untilMs: number;
}

export interface Totals {
  messages: number;
  tokens: Tokens;
  /** Weighted units over priced messages only. */
  weighted: number;
  unweightedMessages: number;
}

const RECORD_ID_PATTERN =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|a[0-9a-f]{8,40})$/;

/** Agent types the harness ships with. */
export const BUILT_IN_AGENT_TYPES: readonly string[] = [
  "claude",
  "claude-code-guide",
  "Explore",
  "fork",
  "general-purpose",
  "output-style-setup",
  "Plan",
  "statusline-setup",
  "web-fetch",
  "workflow-subagent",
];

/** Passes trusted names through; gives each other name one `other-<n>` label. */
function labeler(trusted: (name: string) => boolean) {
  const labels = new Map<string, string>();
  return (name: string): string => {
    if (trusted(name)) return name;
    let label = labels.get(name);
    if (label === undefined) labels.set(name, (label = `other-${labels.size + 1}`));
    return label;
  };
}

/** Harness ids pass through; anything else (it can carry a chosen name) is hashed. */
export const safeRecordId = (value: string): string =>
  RECORD_ID_PATTERN.test(value)
    ? value
    : `h-${createHash("sha256").update(value).digest("hex").slice(0, 16)}`;

/** Replaces every untrusted name, in a fixed order so labels are repeatable. */
function relabel(sources: readonly SourceUsage[], agentTypes: ReadonlySet<string>): SourceUsage[] {
  const model = labeler((name) => priceFor(name) !== undefined);
  const trustedAgents = new Set([...BUILT_IN_AGENT_TYPES, ...agentTypes]);
  const agent = labeler((name) => trustedAgents.has(name));
  return [...sources]
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    .map((s) => ({
      ...s,
      agentType: s.agentType === null ? null : agent(s.agentType),
      metaModel: s.metaModel === null ? null : model(s.metaModel),
      usages: s.usages.map((u) => ({ ...u, model: model(u.model) })),
    }));
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

function countsOf(usage: Json): Tokens {
  return {
    input: count(usage.input_tokens),
    output: count(usage.output_tokens),
    cacheWrite: count(usage.cache_creation_input_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
  };
}

const larger = (a: Tokens, b: Tokens): Tokens => ({
  input: Math.max(a.input, b.input),
  output: Math.max(a.output, b.output),
  cacheWrite: Math.max(a.cacheWrite, b.cacheWrite),
  cacheRead: Math.max(a.cacheRead, b.cacheRead),
});

/** Cache writes a line states were written for five minutes; `cacheWriteUnsplit` is not stated. */
const statedFiveMinute = (u: RawUsage): number =>
  u.cacheWrite - u.cacheWrite1h - u.cacheWriteUnsplit;

const addTokens = (into: Tokens, from: Tokens): void => {
  into.input += from.input;
  into.output += from.output;
  into.cacheWrite += from.cacheWrite;
  into.cacheRead += from.cacheRead;
};

const zeroTokens = (): Tokens => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });

/** Usage carried by one parsed assistant line, or null. */
function usageOf(entry: Json, timeMs: number): RawUsage | null {
  const message = entry.message;
  if (entry.type !== "assistant" || !isObject(message) || !isObject(message.usage)) return null;
  if (typeof message.id !== "string") return null;
  const usage = message.usage;
  // Some lines report zeros at the top and the real counts under `iterations`.
  const summed = zeroTokens();
  if (Array.isArray(usage.iterations)) {
    for (const item of usage.iterations) if (isObject(item)) addTokens(summed, countsOf(item));
  }
  const tokens = larger(countsOf(usage), summed);
  const split = isObject(usage.cache_creation) ? usage.cache_creation : null;
  const oneHour = count(split?.ephemeral_1h_input_tokens);
  const fiveMinute = count(split?.ephemeral_5m_input_tokens);
  const cacheWrite = Math.max(tokens.cacheWrite, oneHour + fiveMinute);
  if (tokens.input + tokens.output + cacheWrite + tokens.cacheRead === 0) return null;
  return {
    ...tokens,
    cacheWrite,
    cacheWrite1h: oneHour,
    cacheWriteUnsplit: cacheWrite - oneHour - fiveMinute,
    fast: usage.speed === "fast",
    messageId: message.id,
    model: typeof message.model === "string" ? message.model : "",
    timeMs,
  };
}

function parseLine(line: string): Json | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return isObject(parsed) ? parsed : null;
  } catch {
    // intentional-swallow: counted and reported as an unreadable line
    return null;
  }
}

/** Consumes one file line by line. Every line is checked to be a JSON record. */
export function createFileAccumulator() {
  const usages: RawUsage[] = [];
  const snapshots: FileUsage["snapshots"] = [];
  const activityMs: number[] = [];
  let startMs: number | null = null;
  let lastMs: number | null = null;
  let unreadableLines = 0;
  let cutOff = false;
  let turnEnded = false;

  return {
    push(line: string): void {
      if (line.trim().length === 0) return;
      const entry = parseLine(line);
      // Only the final line decides whether the file is cut off.
      cutOff = entry === null;
      if (entry === null) {
        unreadableLines += 1;
        return;
      }
      const timeMs = Date.parse(String(entry.timestamp));
      const timed = Number.isFinite(timeMs);
      // Attachments can be copies from a parent chat, carrying its old times.
      if (timed && entry.type !== "attachment") {
        activityMs.push(timeMs);
        startMs = startMs === null ? timeMs : Math.min(startMs, timeMs);
        lastMs = lastMs === null ? timeMs : Math.max(lastMs, timeMs);
      }
      const message = entry.message;
      if (entry.type === "assistant" && isObject(message)) {
        const stop = message.stop_reason;
        turnEnded = stop === "end_turn" || stop === "stop_sequence";
        if (!timed) return;
        if (typeof message.id === "string") snapshots.push({ messageId: message.id, timeMs });
        const usage = usageOf(entry, timeMs);
        if (usage !== null) usages.push(usage);
      } else if (entry.type === "user") {
        turnEnded = false;
      }
    },
    finish(): FileUsage {
      return {
        usages,
        snapshots,
        activityMs,
        startMs,
        lastMs,
        unreadableLines,
        cutOff,
        turnEnded,
      };
    },
  };
}

/**
 * One entry per message id across all lines and files. Repeated lines differ
 * while a reply streams, so each class takes its largest value. Its time is that
 * of the earliest snapshot in any file, whether or not that snapshot had usage.
 * A main chat owns a message ahead of a worker that copied it, then the older
 * file.
 */
export function dedupeMessages(sources: readonly SourceUsage[]): CountedMessage[] {
  const rank = (index: number): [number, number, string] => {
    const s = sources[index];
    return [s?.kind === "main" ? 0 : 1, s?.order ?? 0, s?.id ?? ""];
  };
  const order = sources
    .map((_, index) => index)
    .sort((a, b) => {
      const [ka, oa, ia] = rank(a);
      const [kb, ob, ib] = rank(b);
      return ka - kb || oa - ob || ia.localeCompare(ib);
    });
  const byId = new Map<string, CountedMessage>();
  for (const owner of order) {
    for (const usage of sources[owner]?.usages ?? []) {
      const seen = byId.get(usage.messageId);
      if (seen === undefined) {
        byId.set(usage.messageId, { ...usage, owner });
        continue;
      }
      // Merge what was stated, then derive what was not: the smallest or largest unstated
      // count of two lines is wrong when one of them is an earlier, smaller snapshot.
      const fiveMinute = Math.max(statedFiveMinute(seen), statedFiveMinute(usage));
      Object.assign(seen, larger(seen, usage));
      seen.cacheWrite1h = Math.max(seen.cacheWrite1h, usage.cacheWrite1h);
      seen.cacheWriteUnsplit = Math.max(0, seen.cacheWrite - seen.cacheWrite1h - fiveMinute);
      seen.fast ||= usage.fast;
    }
  }
  for (const source of sources) {
    for (const snapshot of source.snapshots) {
      const seen = byId.get(snapshot.messageId);
      if (seen !== undefined) seen.timeMs = Math.min(seen.timeMs, snapshot.timeMs);
    }
  }
  return [...byId.values()];
}

/** Weighted units for one message, or null when its model or speed is unlisted. */
export function weighMessage(m: RawUsage): number | null {
  const price = priceFor(m.model);
  if (price === undefined || (m.fast && price.fast === undefined)) return null;
  const long = price.longPrompt;
  const rates =
    long !== undefined && m.input + m.cacheWrite + m.cacheRead > long.overTokens
      ? long.rates
      : price.rates;
  const usd =
    m.input * rates.input +
    m.output * rates.output +
    m.cacheRead * rates.cacheRead +
    m.cacheWrite1h * rates.cacheWrite1h +
    (m.cacheWrite - m.cacheWrite1h) * rates.cacheWrite5m;
  return (usd * (m.fast ? (price.fast ?? 1) : 1)) / REFERENCE_INPUT_RATE;
}

const emptyTotals = (): Totals => ({
  messages: 0,
  tokens: zeroTokens(),
  weighted: 0,
  unweightedMessages: 0,
});

function addMessage(into: Totals, m: RawUsage): void {
  into.messages += 1;
  addTokens(into.tokens, m);
  const weight = weighMessage(m);
  if (weight === null) into.unweightedMessages += 1;
  else into.weighted += weight;
}

const inRange = (m: RawUsage, r: Range) => m.timeMs >= r.sinceMs && m.timeMs < r.untilMs;

function modelTotals(messages: readonly RawUsage[]) {
  const models = new Map<string, Totals>();
  for (const m of messages) {
    let totals = models.get(m.model);
    if (totals === undefined) models.set(m.model, (totals = emptyTotals()));
    addMessage(totals, m);
  }
  return [...models]
    .map(([model, t]) => ({
      model,
      ...t,
      weighted: t.unweightedMessages === t.messages ? null : t.weighted,
    }))
    .sort((a, b) => (b.weighted ?? 0) - (a.weighted ?? 0) || a.model.localeCompare(b.model));
}

/** Usage in fixed-width UTC buckets; empty buckets are omitted. */
export function bucketUsage(messages: readonly RawUsage[], range: Range, widthMs: number) {
  const buckets = new Map<number, RawUsage[]>();
  for (const m of messages) {
    if (!inRange(m, range)) continue;
    const start = Math.floor(m.timeMs / widthMs) * widthMs;
    const list = buckets.get(start);
    if (list === undefined) buckets.set(start, [m]);
    else list.push(m);
  }
  return [...buckets]
    .sort(([a], [b]) => a - b)
    .map(([start, list]) => {
      const totals = emptyTotals();
      for (const m of list) addMessage(totals, m);
      return { start: new Date(start).toISOString(), ...totals, byModel: modelTotals(list) };
    });
}

export interface ReportOptions {
  range: Range;
  /** Agent types to show by name, beyond the built-in ones. */
  agentTypes: ReadonlySet<string>;
  unreadableFiles: number;
  skippedOldFiles: number;
  bucketMs?: number;
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** The whole answer, totals first. */
export function buildUsageReport(raw: readonly SourceUsage[], options: ReportOptions) {
  const { range } = options;
  const sources = relabel(raw, options.agentTypes);
  const counted = dedupeMessages(sources).filter((m) => inRange(m, range));
  const owned = sources.map((): CountedMessage[] => []);
  const totals = emptyTotals();
  for (const m of counted) {
    owned[m.owner]?.push(m);
    addMessage(totals, m);
  }

  const records = sources.flatMap((s, index) => {
    // Listed for any line in the range, or for owning a counted message: its time
    // can come from another file, and records must add up to the totals.
    const mine = owned[index] ?? [];
    const active = s.activityMs.some((ms) => ms >= range.sinceMs && ms < range.untilMs);
    if (!active && mine.length === 0) return [];
    const sum = emptyTotals();
    for (const m of mine) addMessage(sum, m);
    const models = modelTotals(mine);
    return [
      {
        id: safeRecordId(s.id),
        kind: s.kind,
        agentType: s.kind === "worker" ? s.agentType : null,
        model: models[0]?.model ?? s.metaModel,
        start: iso(s.startMs),
        lastActivity: iso(s.lastMs),
        looksFinished: !s.cutOff && (s.metaFinished || s.turnEnded),
        cutOff: s.cutOff,
        ...sum,
        byModel: Object.fromEntries(models.map((m) => [m.model, m.tokens])),
      },
    ];
  });
  records.sort((a, b) => b.weighted - a.weighted || a.id.localeCompare(b.id));

  const byModel = modelTotals(counted);
  return {
    totals: {
      ...totals,
      mainChats: records.filter((r) => r.kind === "main").length,
      workers: records.filter((r) => r.kind === "worker").length,
    },
    range: { since: iso(range.sinceMs), until: iso(range.untilMs) },
    byModel,
    weighting: {
      note:
        "Weighted totals are an assumption from published list-price ratios, " +
        "not a cost in allowance points.",
      unit: `list price of one ${REFERENCE_MODEL} input token`,
      source: PRICE_SOURCE,
      readOn: PRICE_READ_ON,
      unlistedModels: byModel.filter((m) => priceFor(m.model) === undefined).map((m) => m.model),
      cacheWriteWithoutLifetimeAssumedFiveMinute: counted.reduce(
        (n, m) => n + m.cacheWriteUnsplit,
        0
      ),
    },
    scan: {
      files: sources.length,
      skippedOldFiles: options.skippedOldFiles,
      unreadableFiles: options.unreadableFiles,
      unreadableLines: sources.reduce((n, s) => n + s.unreadableLines, 0),
      cutOffFiles: sources.filter((s) => s.cutOff).length,
    },
    ...(options.bucketMs === undefined
      ? {}
      : { buckets: bucketUsage(counted, range, options.bucketMs) }),
    records,
  };
}

/** The printed document. `summary` leaves out the per-chat and per-worker records. */
export function renderUsageReport(
  report: ReturnType<typeof buildUsageReport>,
  { summary }: { summary: boolean }
): string {
  const { records, ...rest } = report;
  return JSON.stringify(summary ? rest : { ...rest, records }, null, 2);
}
