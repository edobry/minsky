/**
 * What the output of one reply says (mt#7117): which messages Claude took in, and whether the reply
 * is over. The process does not end by itself, because its input pipe never closes, so this decides
 * when it may be ended.
 */
import { closeSync, openSync, readSync } from "node:fs";
import type { ChatFolder, ReplyFiles, StoredMessage } from "./claude-reply-folder";
import type { ReplyCommand } from "./claude-reply-process";
import { NewlineSplitter, parseStreamJsonLine } from "./claude-transport-parsing";

type Payload = Record<string, unknown>;

export const REPLY_TIMING = {
  /** Between two looks at the output of a running reply. A chat between replies does not look. */
  pollMs: 50,
  /** While a message waits that cannot go out yet, and after an error. */
  retryMs: 1000,
  /** A started process has written down its pid long before this. */
  startMs: 5000,
  /** A message that was written in full is taken in long before this, once Claude is free. */
  quietMs: 10_000,
  /** For Claude to act on an interrupt, before it is ended. */
  interruptMs: 3000,
  /** Settling a reply takes milliseconds. A Cockpit that needs longer has ended. */
  settleMs: 5000,
  /** A message that waits longer than this is announced as kept for the next reply. */
  keptMs: 1000,
};

/**
 * Follows a growing file by position. The file stays open: another Cockpit removes it when it starts
 * the next reply, and its end can still be read then.
 */
export class FileFollower {
  private fd: number | null = null;
  private position = 0;
  private readonly lines = new NewlineSplitter();
  private readonly decoder = new TextDecoder();
  private readonly chunk = new Uint8Array(256 * 1024);

  constructor(private readonly path: string) {}

  read(): Payload[] {
    try {
      this.fd ??= openSync(this.path, "r");
    } catch (err) {
      // The process is not started yet, or the file was removed before it was ever opened here.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const payloads: Payload[] = [];
    for (;;) {
      const size = readSync(this.fd, this.chunk, 0, this.chunk.length, this.position);
      if (size === 0) return payloads;
      this.position += size;
      const text = this.decoder.decode(this.chunk.subarray(0, size), { stream: true });
      payloads.push(...this.lines.push(text).map(parseStreamJsonLine));
    }
  }

  close(): void {
    if (this.fd !== null) closeSync(this.fd);
    this.fd = null;
  }
}

/** A woken Claude writes at once. After this long without a word it is not going to. */
const WAKE_QUIET_MS = 30_000;

export class ReplyProgress {
  /** Ids of the messages Claude has taken in. */
  readonly echoed = new Set<string>();
  results = 0;
  /** The last thing Claude did was to finish an answer. */
  private answered = false;
  private wokenAt: number | null = null;
  private backgroundTasks = 0;
  lastOutputAt: number;

  constructor(private readonly now: () => number = Date.now) {
    this.lastOutputAt = now();
  }

  note(payload: Payload): void {
    this.lastOutputAt = this.now();
    const { type, subtype } = payload;
    if (type === "result") {
      this.results += 1;
      this.answered = true;
      this.wokenAt = null;
      return;
    }
    if (type === "system" && subtype === "background_tasks_changed") {
      this.backgroundTasks = Array.isArray(payload["tasks"]) ? payload["tasks"].length : 0;
      return;
    }
    if (type === "system" && subtype === "task_notification") {
      // A finished background command makes Claude answer once more, without a message.
      if (this.answered) this.wokenAt = this.now();
      return;
    }
    if (isEcho(payload) && typeof payload["uuid"] === "string") this.echoed.add(payload["uuid"]);
    if (
      type === "assistant" ||
      type === "user" ||
      type === "stream_event" ||
      (type === "system" && subtype === "init")
    ) {
      this.answered = false;
      this.wokenAt = null;
    }
  }

  /** Every message Claude took in is answered. Background work may still run. */
  get complete(): boolean {
    return this.answered;
  }

  /** The process has nothing left to do. */
  get idle(): boolean {
    if (!this.answered || this.backgroundTasks > 0) return false;
    return this.wokenAt === null || this.now() - this.wokenAt > WAKE_QUIET_MS;
  }
}

/** Claude's receipt for one of our messages (`--replay-user-messages`). */
export function isEcho(payload: Payload): boolean {
  return payload["type"] === "user" && payload["isReplay"] === true;
}

/** The message in Claude's receipt, for one that this Cockpit has no file of. */
export function echoedMessage(payload: Payload): { text: string; at: string } {
  const { content } = (payload["message"] ?? {}) as { content?: unknown };
  const parts = Array.isArray(content) ? (content as Array<{ text?: unknown }>) : [];
  const text = parts.map((part) => (typeof part.text === "string" ? part.text : "")).join("");
  return { text, at: String(payload["timestamp"] ?? new Date().toISOString()) };
}

/**
 * Leave out pieces of text whose whole message follows. A reply that is read again from its start
 * would otherwise fill the event log with them, and push out its own beginning.
 */
export function withoutFinishedPieces(payloads: Payload[]): Payload[] {
  const lastWhole = payloads.findLastIndex(({ type }) => type === "assistant" || type === "result");
  return payloads.filter(({ type }, at) => type !== "stream_event" || at > lastWhole);
}

/** One reply as one Cockpit follows it. */
export interface FollowedReply {
  files: ReplyFiles;
  output: FileFollower;
  progress: ReplyProgress;
  firstTurn: number;
  since: number;
  /** Started by an earlier or another Cockpit. */
  adopted: boolean;
  verified: boolean;
  readBefore: boolean;
  interruptedAt: number | null;
  /** This Cockpit settles its messages. */
  settling: boolean;
}

export function followReply(files: ReplyFiles, adopted: boolean): FollowedReply {
  return {
    files,
    output: new FileFollower(files.path("out.jsonl")),
    progress: new ReplyProgress(),
    firstTurn: files.meta().firstTurn,
    since: Date.now(),
    adopted,
    verified: false,
    readBefore: false,
    interruptedAt: null,
    settling: false,
  };
}

/** The messages this reply was given. */
export function messagesOf({ files }: FollowedReply): StoredMessage[] {
  return files.messages();
}

/** Those Claude has not taken in. */
export function untaken(reply: FollowedReply): StoredMessage[] {
  return messagesOf(reply).filter(({ id }) => !reply.progress.echoed.has(id));
}

/** Whether the process of this reply can be ended. */
export function hasNothingLeft(reply: FollowedReply, quietMs: number): boolean {
  const { progress, files } = reply;
  const quiet = Date.now() - progress.lastOutputAt > quietMs;
  if (progress.idle) return quiet || untaken(reply).length === 0;
  if (progress.echoed.size > 0 || !quiet) return false;
  // Claude has done nothing yet, and nothing more will come: the Cockpit that started it ended
  // before or while it wrote the first message. That one can start over in a new process.
  return files.writing() || files.messages().length === 0;
}

export interface ReplyDriverOptions {
  folder: ChatFolder;
  conversationId: string;
  /** How to start Claude for the next reply. Throws when that is refused. */
  command: () => ReplyCommand;
  /** Whether Claude's own file of this conversation has a message with this id. */
  conversationHas: (messageId: string) => boolean;
  /**
   * Only end the process once its reply is over, and change nothing else. For a reply whose chat
   * this Cockpit does not know.
   */
  endOnly?: boolean;
  timing?: Partial<typeof REPLY_TIMING>;
}
