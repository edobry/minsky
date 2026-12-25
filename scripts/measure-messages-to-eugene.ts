#!/usr/bin/env bun
/**
 * Measures, from the Claude Code transcripts on this Mac, how well messages to Eugene work.
 *
 *   bun scripts/measure-messages-to-eugene.ts <start> [end] [--examples]
 *   bun scripts/measure-messages-to-eugene.ts 2026-12-15T00:00Z 2026-12-21T23:00Z
 *
 * Times need a zone (Z or an offset); the end defaults to now. It reads
 * ~/.claude/projects/<project>/<chat>.jsonl, writes nothing and sends nothing. Message text is
 * printed only with --examples.
 *
 * HOW TO READ THE NUMBERS
 * - Compare windows of similar length and similar work. One number alone says little.
 * - Only chats in which Eugene wrote during the window count.
 * - A "closing message" is the text that ends a turn, counted once per message id.
 * - "Waiting when Eugene writes again": the closing messages since his previous message. Those
 *   he has not answered by the end of the window are printed apart, not in the percentiles.
 * - "Asks back" and "acts at once" are recognized by word patterns in his first message after a
 *   closing message. Good for comparing weeks, not for judging one message: of 59 ask-backs
 *   read by hand, 6 were new requests. "Other" replies are in neither.
 * - Messages from him of 900 characters or more, pastes and images are not classified.
 * - "Question put again": the same wording in the app's summary box, again in the same chat.
 *   Reworded questions, and questions asked only in the text, are not seen.
 * - "Not started by Eugene": he had not written since the previous closing message in the
 *   window. It includes wanted answers that a worker's report started. The "waiting" numbers
 *   are the safer measure.
 * - A percentile is the nearest rank: the median of an even count is the upper one.
 * - Left out: side chats and subagents, headless workers, imported Codex chats, copied
 *   request lines, and lines a resumed or forked chat repeats.
 */
import { Glob } from "bun";
import { stat } from "node:fs/promises";
import { safeTruncate } from "../src/utils/safe-truncate";

export interface Window {
  since: string;
  until: string;
}

export type ReplyClass = "asked" | "acted" | "status" | "other";

export type ChatEvent =
  | { kind: "eugene"; text: string; platform?: string }
  | { kind: "text"; messageId: string; words: number; closing: boolean }
  | { kind: "progress"; words: number }
  | { kind: "question"; wording: string };

export interface LineEvents {
  uuid?: string;
  events: ChatEvent[];
}

export interface Pile {
  count: number;
  words: number;
}

export interface ChatStats {
  eugeneMessages: number;
  closings: { words: number; startedByEugene: boolean }[];
  /** Closing messages waiting each time Eugene wrote again. */
  piles: Pile[];
  /** Closing messages he had not answered when the window ended. */
  unanswered: Pile;
  workingBeforeClosing: number[];
  workingWords: number;
  progressWords: number;
  questions: string[];
  replies: { kind: ReplyClass; text: string }[];
}

const ENTRYPOINTS = new Set(["claude-desktop", "cli"]);
const QUESTION_TOOL = "mcp__ccd_turn__wrap_up";
const MAX_REPLY_CHARS = 900;

// ---------------------------------------------------------------------------
// One transcript line -> events
// ---------------------------------------------------------------------------

interface Block {
  type?: string;
  text?: string;
  thinking?: string;
  name?: string;
  input?: { ask?: unknown };
}

interface TranscriptLine {
  type?: string;
  uuid?: string;
  timestamp?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  entrypoint?: string;
  clientPlatform?: string;
  origin?: string | { kind?: string };
  message?: { id?: string; model?: string; stop_reason?: string | null; content?: unknown };
  attachment?: {
    type?: string;
    humanTurn?: boolean;
    origin?: { kind?: string };
    prompt?: unknown;
  };
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

function blocksOf(content: unknown): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? (content as Block[]) : [];
}

function plainText(content: unknown): string {
  return blocksOf(content)
    .map((b) => (b.type === "text" ? (b.text ?? "") : `[${b.type}]`))
    .join("\n")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
}

/** Eugene's messages are told apart by the line's fields, never by its words. */
function eugeneEvent(line: TranscriptLine): ChatEvent | null {
  if (line.type === "user") {
    const kind = typeof line.origin === "string" ? line.origin : line.origin?.kind;
    const content = line.message?.content;
    if (line.isMeta || line.isCompactSummary || kind !== "human") return null;
    if (blocksOf(content).some((b) => b.type === "tool_result")) return null;
    return { kind: "eugene", text: plainText(content), platform: line.clientPlatform };
  }
  const attachment = line.attachment;
  if (line.type !== "attachment" || attachment?.type !== "queued_command") return null;
  if (attachment.humanTurn !== true && attachment.origin?.kind !== "human") return null;
  return { kind: "eugene", text: plainText(attachment.prompt), platform: "queued" };
}

function assistantEvents(line: TranscriptLine): ChatEvent[] {
  const message = line.message;
  // "<synthetic>" marks imported Codex chats and the app's own error notices.
  if (!message || message.model === "<synthetic>") return [];
  const closing = message.stop_reason === "end_turn";
  const events: ChatEvent[] = [];
  for (const block of blocksOf(message.content)) {
    if (block.type === "text") {
      const words = countWords(block.text ?? "");
      if (words) events.push({ kind: "text", messageId: message.id ?? "", words, closing });
    } else if (block.type === "thinking") {
      const words = countWords(block.thinking ?? "");
      if (words) events.push({ kind: "progress", words });
    } else if (block.type === "tool_use" && block.name === QUESTION_TOOL) {
      const ask = block.input?.ask;
      if (typeof ask === "string" && ask) events.push({ kind: "question", wording: ask });
    }
  }
  return events;
}

/** Returns null for a line that does not count: wrong type, side chat, outside the window. */
export function parseLine(raw: string, window: Window): LineEvents | null {
  // Cheap test first: most bytes are tool results and copied requests.
  if (raw.includes('"type":"api-request-blob"')) return null;
  if (!/"type":"(assistant|user)"|"queued_command"/.test(raw)) return null;
  let line: TranscriptLine;
  try {
    line = JSON.parse(raw) as TranscriptLine;
  } catch {
    // intentional-swallow: a half-written last line of a running chat is expected
    return null;
  }
  const at = line?.timestamp;
  if (!at || at < window.since || at >= window.until || line.isSidechain) return null;
  if (line.entrypoint && !ENTRYPOINTS.has(line.entrypoint)) return null;
  if (line.type === "assistant") return { uuid: line.uuid, events: assistantEvents(line) };
  const eugene = eugeneEvent(line);
  return eugene ? { uuid: line.uuid, events: [eugene] } : null;
}

// ---------------------------------------------------------------------------
// Counting
// ---------------------------------------------------------------------------

const ACTS =
  /^(yes|yeah|yep|ok(ay)?|sure|proceed|continue|go ahead|do (it|both|the|all)|start|merge|run|fix|push|publish|open|take|leave|install|restart|pull|file|plan and|use|rename|switch|strip|update|remove|widen|post|cache|set|diff|reinstall|summary only|keep going)\b[^?]{0,70}$/i;
const UNCLEAR =
  /(what (do|does|did) .{0,60}mean|what (is|are|was|were) |what['’]?s (?!next|the (current )?status)|what\?\?|help me understand|explain|remind me|i don.?t (really )?(understand|get)|why (did|do|does|is|are|would|not|can|you)|confus)/i;
const ASKS_WITHOUT_QUESTION_MARK = /explain|help me understand|don.?t understand/i;
const STATUS = /^what['’]?s (next|the (current )?status)|progress\?|are we doing/i;
const NOT_A_REPLY = /^(<pasted|# Response|You are|\[image)/;

/** null: too long, a paste or an image, so not a reply that can be classified. */
export function classifyReply(text: string): ReplyClass | null {
  if (!text || text.length >= MAX_REPLY_CHARS || NOT_A_REPLY.test(text)) return null;
  if (STATUS.test(text)) return "status";
  if ((UNCLEAR.test(text) && text.includes("?")) || ASKS_WITHOUT_QUESTION_MARK.test(text)) {
    return "asked";
  }
  return ACTS.test(text) ? "acted" : "other";
}

export function measureChat(events: ChatEvent[]): ChatStats {
  const stats: ChatStats = {
    eugeneMessages: 0,
    closings: [],
    piles: [],
    unanswered: { count: 0, words: 0 },
    workingBeforeClosing: [],
    workingWords: 0,
    progressWords: 0,
    questions: [],
    replies: [],
  };
  const closingById = new Map<string, number>();
  let wroteSinceClosing = false;
  let working = 0;
  let pile: Pile = { count: 0, words: 0 };

  for (const event of events) {
    if (event.kind === "eugene") {
      stats.eugeneMessages++;
      wroteSinceClosing = true;
      if (!pile.count) continue;
      stats.piles.push(pile);
      pile = { count: 0, words: 0 };
      const kind = classifyReply(event.text);
      if (kind) stats.replies.push({ kind, text: event.text });
    } else if (event.kind === "progress") {
      stats.progressWords += event.words;
    } else if (event.kind === "question") {
      stats.questions.push(event.wording);
    } else if (!event.closing) {
      stats.workingWords += event.words;
      working += event.words;
    } else {
      // A message is written as one line per block: count it once, by its id.
      const seen = closingById.get(event.messageId);
      const earlier = seen === undefined ? undefined : stats.closings[seen];
      if (earlier) {
        earlier.words += event.words;
      } else {
        closingById.set(event.messageId, stats.closings.length);
        stats.closings.push({ words: event.words, startedByEugene: wroteSinceClosing });
        stats.workingBeforeClosing.push(working);
        working = 0;
        wroteSinceClosing = false;
        pile.count++;
      }
      pile.words += event.words;
    }
  }
  stats.unanswered = pile;
  return stats;
}

/** Drops lines an earlier chat already held. Order the chats oldest first. */
export function dedupeChats(chats: LineEvents[][]): ChatEvent[][] {
  const seen = new Set<string>();
  return chats.map((lines) =>
    lines.flatMap(({ uuid, events }) => {
      if (uuid) {
        if (seen.has(uuid)) return [];
        seen.add(uuid);
      }
      return events;
    })
  );
}

export interface Spread {
  median: number;
  p90: number;
  max: number;
}

export function spread(values: number[]): Spread {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
  return { median: at(0.5), p90: at(0.9), max: sorted[sorted.length - 1] ?? 0 };
}

export function summarize(all: ChatStats[]) {
  // A chat with no real agent text is an imported one that was never continued.
  const chats = all.filter((c) => c.eugeneMessages && (c.closings.length || c.workingWords));
  const closings = chats.flatMap((c) => c.closings);
  const piles = chats.flatMap((c) => c.piles);
  const left = chats.map((c) => c.unanswered).filter((p) => p.count);
  const replies = chats.flatMap((c) => c.replies);
  const sum = (values: number[]) => values.reduce((total, v) => total + v, 0);
  const repeated = new Map<string, number>();
  let questions = 0;
  let distinct = 0;
  for (const chat of chats) {
    const times = new Map<string, number>();
    for (const q of chat.questions) times.set(q, (times.get(q) ?? 0) + 1);
    questions += chat.questions.length;
    distinct += times.size;
    for (const [wording, n] of times) {
      if (n > 1) repeated.set(wording, (repeated.get(wording) ?? 0) + n - 1);
    }
  }
  return {
    chats: chats.length,
    eugeneMessages: sum(chats.map((c) => c.eugeneMessages)),
    returns: piles.length,
    messagesWaiting: spread(piles.map((p) => p.count)),
    wordsWaiting: spread(piles.map((p) => p.words)),
    unanswered: {
      chats: left.length,
      messages: sum(left.map((p) => p.count)),
      words: sum(left.map((p) => p.words)),
    },
    asked: replies.filter((r) => r.kind === "asked").length,
    acted: replies.filter((r) => r.kind === "acted").length,
    otherReplies: replies.filter((r) => r.kind === "status" || r.kind === "other").length,
    askedExamples: replies.filter((r) => r.kind === "asked").map((r) => r.text),
    questions,
    distinctQuestions: distinct,
    repeatedExamples: [...repeated].sort((a, b) => b[1] - a[1]),
    closings: closings.length,
    closingWords: sum(closings.map((c) => c.words)),
    closingLength: spread(closings.map((c) => c.words)),
    notStarted: closings.filter((c) => !c.startedByEugene).length,
    workingWords: sum(chats.map((c) => c.workingWords)),
    workingBeforeClosing: spread(chats.flatMap((c) => c.workingBeforeClosing)),
    progressWords: sum(chats.map((c) => c.progressWords)),
  };
}

export type Summary = ReturnType<typeof summarize>;

const percent = (part: number, whole: number) =>
  whole ? `${Math.round((part / whole) * 100)}%` : "n/a";
const three = (s: Spread) => `median ${s.median}, 90th percentile ${s.p90}, largest ${s.max}`;
const oneLine = (text: string) => safeTruncate(text.replace(/\s+/g, " "), 210, "head");

export function formatReport(s: Summary, window: Window, examples: boolean): string {
  const out = [
    `Window ${window.since} to ${window.until}`,
    `Chats in which Eugene wrote: ${s.chats}, with ${s.eugeneMessages} messages from him`,
    "",
    `1. Waiting when Eugene writes again (${s.returns} times)`,
    `   closing messages: ${three(s.messagesWaiting)}`,
    `   words: ${three(s.wordsWaiting)}`,
    `   not yet answered at the end of the window: ${s.unanswered.messages} messages, ` +
      `${s.unanswered.words} words, in ${s.unanswered.chats} chats`,
    "2. What Eugene does next",
    `   asks back ${s.asked}, acts at once ${s.acted} (other replies ${s.otherReplies})`,
    `   asks back, of the two: ${percent(s.asked, s.asked + s.acted)}`,
    "3. Questions in the summary box",
    `   put ${s.questions} times in ${s.distinctQuestions} wordings (per chat), ` +
      `put again ${s.questions - s.distinctQuestions} times`,
    "4. Words",
    `   closing messages: ${s.closings}, ${s.closingWords} words; ${three(s.closingLength)}`,
    `   not started by Eugene: ${s.notStarted} of ${s.closings} (${percent(s.notStarted, s.closings)})`,
    `   text between steps: ${s.workingWords} words; before a closing message: ` +
      `${three(s.workingBeforeClosing)}`,
    `   progress notes: ${s.progressWords} words`,
  ];
  if (examples) {
    out.push("", "Messages in which Eugene asked back:");
    out.push(...s.askedExamples.map((t) => `   - ${oneLine(t)}`));
    out.push("", "Questions put again (extra times):");
    out.push(...s.repeatedExamples.map(([q, n]) => `   - ${n}x ${oneLine(q)}`));
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Files and command line
// ---------------------------------------------------------------------------

export function parseArgs(argv: string[], now: Date = new Date()) {
  const examples = argv.includes("--examples");
  const times = argv.filter((a) => a !== "--examples");
  const iso = (value: string) => {
    if (!/(Z|[+-]\d\d:?\d\d)$/.test(value) || Number.isNaN(Date.parse(value))) {
      throw new Error(`Not a time with a zone: "${value}" (example: 2026-12-15T00:00Z)`);
    }
    return new Date(value).toISOString();
  };
  const [start, end, ...rest] = times;
  if (!start || rest.length) {
    throw new Error("Usage: measure-messages-to-eugene.ts <start> [end] [--examples]");
  }
  const window = { since: iso(start), until: end ? iso(end) : now.toISOString() };
  return { window, examples };
}

async function readChat(path: string, window: Window): Promise<LineEvents[]> {
  const lines: LineEvents[] = [];
  const take = (raw: string) => {
    const parsed = parseLine(raw, window);
    if (parsed) lines.push(parsed);
  };
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of Bun.file(path).stream()) {
    const text = decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n", start)) {
      take(buffer + text.slice(start, end));
      buffer = "";
      start = end + 1;
    }
    buffer += text.slice(start);
  }
  take(buffer + decoder.decode());
  return lines;
}

async function readChats(root: string, window: Window): Promise<LineEvents[][]> {
  const files: { path: string; born: number }[] = [];
  for await (const name of new Glob("*/*.jsonl").scan(root)) {
    const path = `${root}/${name}`;
    const info = await stat(path);
    if (info.mtimeMs >= Date.parse(window.since)) files.push({ path, born: info.birthtimeMs });
  }
  // Oldest first, so a repeated line belongs to the chat that had it first.
  files.sort((a, b) => a.born - b.born || a.path.localeCompare(b.path));
  const chats: LineEvents[][] = new Array(files.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < files.length; i = next++) {
      const file = files[i];
      if (file) chats[i] = await readChat(file.path, window);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return chats;
}

if (import.meta.main) {
  const { window, examples } = parseArgs(process.argv.slice(2));
  const chats = await readChats(`${process.env.HOME}/.claude/projects`, window);
  const summary = summarize(dedupeChats(chats).map(measureChat));
  process.stdout.write(`${formatReport(summary, window, examples)}\n`);
}
