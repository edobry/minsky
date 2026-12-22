/**
 * Token use read from Claude Code transcript lines (mt#5839): parse, count each
 * message once, bucket and weigh. Pure: no file, clock or network access.
 *
 * Privacy: transcripts hold private text. Only token counts, timestamps, stop
 * reasons, message ids (used to deduplicate, never returned), and pattern-checked
 * model, agent type and record ids leave this module.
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
  startMs: number | null;
  lastMs: number | null;
  unreadableLines: number;
  /** The final line was still being written, or was cut off. */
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

const MODEL_PATTERN = /^claude-[a-z0-9.-]{1,40}(\[1m\])?$/;
const AGENT_TYPE_PATTERN = /^[A-Za-z][A-Za-z0-9_:.-]{0,39}$/;
const RECORD_ID_PATTERN =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|a[0-9a-f]{8,40})$/;

export const safeModel = (value: unknown): string =>
  typeof value === "string" && MODEL_PATTERN.test(value) ? value : "other";

export const safeAgentType = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  return AGENT_TYPE_PATTERN.test(value) ? value : "other";
};

/** Harness ids pass through; anything else (it can carry a chosen name) is hashed. */
export const safeRecordId = (value: string): string =>
  RECORD_ID_PATTERN.test(value)
    ? value
    : `h-${createHash("sha256").update(value).digest("hex").slice(0, 16)}`;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

const TIMESTAMP = /"timestamp":"(\d{4}-\d\d-\d\dT[\d:.]+Z)"/;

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

const addTokens = (into: Tokens, from: Tokens): void => {
  into.input += from.input;
  into.output += from.output;
  into.cacheWrite += from.cacheWrite;
  into.cacheRead += from.cacheRead;
};

const zeroTokens = (): Tokens => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });

/** Usage carried by one parsed assistant line, or null. */
function usageOf(entry: Json): RawUsage | null {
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
  const timeMs = Date.parse(String(entry.timestamp));
  if (!Number.isFinite(timeMs)) return null;
  return {
    ...tokens,
    cacheWrite,
    cacheWrite1h: oneHour,
    cacheWriteUnsplit: cacheWrite - oneHour - fiveMinute,
    fast: usage.speed === "fast",
    messageId: message.id,
    model: safeModel(message.model),
    timeMs,
  };
}

/**
 * Consumes one file line by line. Only lines that can carry usage are parsed;
 * the rest are checked for shape and scanned for a timestamp.
 */
export function createFileAccumulator() {
  const usages: RawUsage[] = [];
  let firstMs: number | null = null;
  let lastLine = "";
  let unreadableLines = 0;
  let cutOff = false;
  let turnEnded = false;

  const timeIn = (line: string): number | null => {
    const found = TIMESTAMP.exec(line)?.[1];
    return found === undefined ? null : Date.parse(found);
  };

  return {
    /** `terminated` is false only for a final line with no newline after it. */
    push(line: string, terminated: boolean): void {
      if (line.length === 0) return;
      let parsed: unknown;
      const whole = line.startsWith("{") && line.endsWith("}");
      const candidate = whole && line.includes('"usage"');
      if (candidate || (!terminated && whole)) {
        try {
          parsed = JSON.parse(line);
        } catch {
          // intentional-swallow: counted and reported as an unreadable line
          parsed = undefined;
        }
      }
      if (!whole || (candidate && parsed === undefined)) {
        unreadableLines += 1;
        if (!terminated) cutOff = true;
        return;
      }
      firstMs ??= timeIn(line);
      lastLine = line;
      const usage = isObject(parsed) ? usageOf(parsed) : null;
      if (usage !== null) usages.push(usage);
      if (isObject(parsed) && parsed.type === "assistant" && isObject(parsed.message)) {
        const stop = parsed.message.stop_reason;
        turnEnded = stop === "end_turn" || stop === "stop_sequence";
      } else if (line.includes('"type":"user"')) {
        turnEnded = false;
      }
    },
    finish(): FileUsage {
      return {
        usages,
        startMs: firstMs,
        lastMs: timeIn(lastLine) ?? usages.at(-1)?.timeMs ?? null,
        unreadableLines,
        cutOff,
        turnEnded,
      };
    },
  };
}

/**
 * One entry per message id across all lines and files. Repeated lines differ
 * while a reply streams, so each class takes its largest value. A main chat owns
 * a message ahead of a worker that copied it, then the older file.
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
      Object.assign(seen, larger(seen, usage));
      seen.cacheWrite1h = Math.max(seen.cacheWrite1h, usage.cacheWrite1h);
      seen.cacheWriteUnsplit = Math.min(seen.cacheWriteUnsplit, usage.cacheWriteUnsplit);
      seen.fast ||= usage.fast;
      seen.timeMs = Math.min(seen.timeMs, usage.timeMs);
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
  unreadableFiles: number;
  skippedOldFiles: number;
  bucketMs?: number;
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** The whole answer, totals first. */
export function buildUsageReport(sources: readonly SourceUsage[], options: ReportOptions) {
  const { range } = options;
  const counted = dedupeMessages(sources).filter((m) => inRange(m, range));
  const owned = sources.map((): CountedMessage[] => []);
  const totals = emptyTotals();
  for (const m of counted) {
    owned[m.owner]?.push(m);
    addMessage(totals, m);
  }

  const records = sources.flatMap((s, index) => {
    // A file whose only in-range messages belong to another file still ran.
    if (!s.usages.some((u) => inRange(u, range))) return [];
    const mine = owned[index] ?? [];
    const sum = emptyTotals();
    for (const m of mine) addMessage(sum, m);
    const models = modelTotals(mine);
    return [
      {
        id: safeRecordId(s.id),
        kind: s.kind,
        agentType: s.kind === "worker" ? safeAgentType(s.agentType) : null,
        model: models[0]?.model ?? safeModel(s.usages.at(-1)?.model),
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
    range: { since: iso(range.sinceMs), until: iso(range.untilMs) },
    totals: {
      ...totals,
      mainChats: records.filter((r) => r.kind === "main").length,
      workers: records.filter((r) => r.kind === "worker").length,
    },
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
