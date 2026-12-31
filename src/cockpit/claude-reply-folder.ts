/**
 * The files of a chat whose Claude process runs only while it replies (mt#7117, ADR-047).
 *
 *     <state dir>/drives/<localId>/      0700, files 0600
 *       chat.json                        the conversation's id, and what was counted so far
 *       waiting/<name>.json              messages no reply has been given yet
 *       <n>/                             reply n, kept until the next one starts
 *         reply.json                     when it started, and the number of its first cost row
 *         in                             the named pipe Claude reads from
 *         out.jsonl, err.txt             what Claude wrote
 *         pid                            "<pid> <start time>", made by the process itself
 *         writing                        the message being written into the pipe
 *         sent/<name>.json               messages written in full
 *         stop                           the person stopped this reply
 *         cost-<k>                       result k has its cost row
 *         end.json                       the reply is over and its messages are settled
 *
 * Any Cockpit can die at any line of this file, and two can run at once. So no file is ever
 * changed in place: a step is one rename or one hard link, which happens fully or not at all and
 * for one caller only.
 */
import {
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";

/** How long the output of the last reply is kept after it ended. */
export const KEEP_REPLY_MS = 24 * 60 * 60 * 1000;

export interface ReplyMessage {
  /** Also the message's id in Claude's own conversation file. */
  id: string;
  text: string;
  at: string;
  /** The input line for Claude, without its newline. */
  line: string;
}

export interface StoredMessage extends ReplyMessage {
  name: string;
}

export interface ReplyEnd {
  at: string;
  how: "complete" | "stopped" | "cut-off";
  /** The number the next cost row of this chat gets. */
  nextTurn: number;
}

interface ChatFile {
  conversationId: string;
  replies: number;
  nextTurn: number;
}

function codeOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/** True when `step` worked, false when another caller was first (or the file is gone). */
function won(step: () => void): boolean {
  try {
    step();
    return true;
  } catch (err) {
    const code = codeOf(err);
    if (code === "EEXIST" || code === "ENOENT" || code === "ENOTEMPTY") return false;
    throw err;
  }
}

function readJson<T>(path: string): T | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8") as string;
  } catch (err) {
    if (codeOf(err) === "ENOENT") return null;
    throw err;
  }
  return JSON.parse(text) as T;
}

/** Replace `path` in one step, so a reader sees the old or the new content. */
function writeWhole(path: string, content: string): void {
  const draft = `${path}.${randomUUID()}.tmp`;
  writeFileSync(draft, content, { mode: 0o600 });
  renameSync(draft, path);
}

/** Create `path` with this content unless it exists. */
function createOnce(path: string, content: string): boolean {
  const draft = `${path}.${randomUUID()}.tmp`;
  writeFileSync(draft, content, { mode: 0o600 });
  try {
    return won(() => linkSync(draft, path));
  } finally {
    rmSync(draft, { force: true });
  }
}

function exists(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false }) !== undefined;
}

function messagesIn(dir: string): StoredMessage[] {
  if (!exists(dir)) return [];
  return (readdirSync(dir) as string[])
    .filter((name) => name.endsWith(".json"))
    .sort()
    .flatMap((name) => {
      const message = readJson<ReplyMessage>(join(dir, name));
      return message ? [{ ...message, name }] : [];
    });
}

/** One reply: a folder that appears complete, and is claimed by the one who puts it there. */
export class ReplyFiles {
  constructor(
    readonly dir: string,
    readonly n: number,
    private readonly waitingDir: string
  ) {}

  path(name: string): string {
    return join(this.dir, name);
  }

  meta(): { startedAt: string; firstTurn: number } {
    return (
      readJson<{ startedAt: string; firstTurn: number }>(this.path("reply.json")) ?? {
        startedAt: new Date(0).toISOString(),
        firstTurn: 0,
      }
    );
  }

  /** `null`: not started yet. pid 0: settled that it never will be. */
  process(): { pid: number; startedAt: string } | null {
    let text: string;
    try {
      text = readFileSync(this.path("pid"), "utf8") as string;
    } catch (err) {
      if (codeOf(err) === "ENOENT") return null;
      throw err;
    }
    const [pid = "0", ...rest] = text.trim().split(/\s+/);
    return { pid: Number(pid), startedAt: rest.join(" ") };
  }

  /** Take the place of the process, so that a start still under way ends without running Claude. */
  settleNeverStarted(): boolean {
    return createOnce(this.path("pid"), "0");
  }

  /** The one place a message may be written from. False while another message is in it. */
  claimWrite(name: string): boolean {
    const from = join(this.waitingDir, name);
    if (!won(() => linkSync(from, this.path("writing")))) return false;
    won(() => unlinkSync(from));
    return true;
  }

  /** A message whose writing began. Unless this process is doing it, the pipe may hold half a line. */
  writing(): StoredMessage | null {
    const message = readJson<ReplyMessage>(this.path("writing"));
    return message ? { ...message, name: messageName(message) } : null;
  }

  markWritten(name: string): void {
    won(() => renameSync(this.path("writing"), join(this.path("sent"), name)));
  }

  sent(): StoredMessage[] {
    return messagesIn(this.path("sent"));
  }

  /** Give a message back to the chat, for the next reply. */
  returnToWaiting(message: StoredMessage): void {
    const to = join(this.waitingDir, message.name);
    if (won(() => renameSync(join(this.path("sent"), message.name), to))) return;
    if (this.writing()?.id === message.id) won(() => renameSync(this.path("writing"), to));
  }

  drop(message: StoredMessage): void {
    rmSync(join(this.path("sent"), message.name), { force: true });
    if (this.writing()?.id === message.id) rmSync(this.path("writing"), { force: true });
  }

  requestStop(): void {
    createOnce(this.path("stop"), "");
  }

  stopRequested(): boolean {
    return exists(this.path("stop"));
  }

  /** True for the first caller: that one records the cost of result `k`. */
  claimCost(k: number): boolean {
    return won(() => closeSync(openSync(this.path(`cost-${k}`), "wx", 0o600)));
  }

  ended(): ReplyEnd | null {
    return readJson<ReplyEnd>(this.path("end.json"));
  }

  end(end: ReplyEnd): void {
    createOnce(this.path("end.json"), JSON.stringify(end));
  }
}

let lastStamp = 0;

/** Sorts by the time of sending. Two messages in one millisecond keep their order. */
function messageName(message: ReplyMessage): string {
  return `${String(Date.parse(message.at)).padStart(15, "0")}-${message.id}.json`;
}

export class ChatFolder {
  readonly dir: string;
  private readonly waitingDir: string;

  constructor(
    readonly localId: string,
    root: string = drivesRoot()
  ) {
    // The id comes from the address of a request.
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(localId)) throw new Error("Not the id of a chat");
    this.dir = join(root, localId);
    this.waitingDir = join(this.dir, "waiting");
  }

  exists(): boolean {
    return exists(join(this.dir, "chat.json"));
  }

  chat(): ChatFile | null {
    return readJson<ChatFile>(join(this.dir, "chat.json"));
  }

  open(conversationId: string): void {
    mkdirSync(this.waitingDir, { recursive: true, mode: 0o700 });
    createOnce(
      join(this.dir, "chat.json"),
      JSON.stringify({ conversationId, replies: 0, nextTurn: 0 } satisfies ChatFile)
    );
  }

  /** Once this returns, the message survives the end of this process. */
  enqueue(message: Omit<ReplyMessage, "at">): StoredMessage {
    lastStamp = Math.max(Date.now(), lastStamp + 1);
    const full: ReplyMessage = { ...message, at: new Date(lastStamp).toISOString() };
    const name = messageName(full);
    writeWhole(join(this.waitingDir, name), JSON.stringify(full));
    return { ...full, name };
  }

  waiting(): StoredMessage[] {
    return messagesIn(this.waitingDir);
  }

  dropWaiting(message: StoredMessage): void {
    rmSync(join(this.waitingDir, message.name), { force: true });
  }

  private numbers(): number[] {
    if (!exists(this.dir)) return [];
    return (readdirSync(this.dir) as string[]).filter((name) => /^\d+$/.test(name)).map(Number);
  }

  /** The newest reply, running or over. */
  current(): ReplyFiles | null {
    const n = Math.max(0, ...this.numbers());
    return n > 0 ? new ReplyFiles(join(this.dir, String(n)), n, this.waitingDir) : null;
  }

  /**
   * Put the folder of the next reply in place. Null when the last one is not over, or when another
   * Cockpit was first. The caller that gets it starts the process.
   */
  claimNext(): ReplyFiles | null {
    const last = this.current();
    const end = last?.ended();
    if (last && !end) return null;
    const chat = this.chat();
    const n = Math.max(last?.n ?? 0, chat?.replies ?? 0) + 1;
    const draft = join(this.dir, `draft-${randomUUID()}`);
    mkdirSync(join(draft, "sent"), { recursive: true, mode: 0o700 });
    const made = Bun.spawnSync(["mkfifo", "-m", "600", join(draft, "in")], { timeout: 5000 });
    if (made.exitCode !== 0) {
      rmSync(draft, { recursive: true, force: true });
      throw new Error("Could not create the input of the reply (mkfifo failed)");
    }
    writeFileSync(
      join(draft, "reply.json"),
      JSON.stringify({
        startedAt: new Date().toISOString(),
        firstTurn: end?.nextTurn ?? chat?.nextTurn ?? 0,
      }),
      { mode: 0o600 }
    );
    const dir = join(this.dir, String(n));
    if (!won(() => renameSync(draft, dir))) {
      rmSync(draft, { recursive: true, force: true });
      return null;
    }
    // A caller that was asleep since it read `last` can have taken a number that was already used.
    if (this.current()?.n !== n) {
      rmSync(dir, { recursive: true, force: true });
      return null;
    }
    for (const old of this.numbers()) {
      if (old < n) rmSync(join(this.dir, String(old)), { recursive: true, force: true });
    }
    return new ReplyFiles(dir, n, this.waitingDir);
  }

  /** Remove what the last reply wrote. The counts stay, so that no number is used twice. */
  removeReplies(olderThanMs = 0, now = Date.now()): boolean {
    const last = this.current();
    const end = last?.ended();
    const chat = this.chat();
    if (!last || !end || !chat || now - Date.parse(end.at) < olderThanMs) return false;
    writeWhole(
      join(this.dir, "chat.json"),
      JSON.stringify({ ...chat, replies: last.n, nextTurn: end.nextTurn } satisfies ChatFile)
    );
    for (const n of this.numbers()) {
      if (n <= last.n) rmSync(join(this.dir, String(n)), { recursive: true, force: true });
    }
    return true;
  }
}

export function drivesRoot(): string {
  return join(getMinskyStateDirWithOverride(), "drives");
}

/** Every chat that has a folder. */
export function listChatFolders(root: string = drivesRoot()): ChatFolder[] {
  if (!exists(root)) return [];
  return (readdirSync(root) as string[])
    .filter((name) => /^[A-Za-z0-9_-]{1,128}$/.test(name))
    .map((name) => new ChatFolder(name, root))
    .filter((folder) => folder.exists());
}
