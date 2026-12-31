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
 *         writing                        a message is being written into the pipe
 *         sent/<name>.json               the messages of this reply
 *         closed/                        `sent`, renamed once the reply takes no more messages
 *         settling                       a Cockpit is settling them
 *         stop                           the person stopped this reply
 *         cost-<k>                       result k has its cost row
 *         end.json                       the reply is over and its messages are settled
 *
 * Any Cockpit can die at any line of this file, and two can run at once. So no file is ever
 * changed in place: a step is one rename or one hard link, which happens fully or not at all and
 * for one caller only. Whether a message belongs to a reply is decided in one place: it was moved
 * into `sent` before `sent` was renamed, or it goes to the next reply. A file that is damaged all the same is put aside and counts as missing.
 */
import {
  closeSync,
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
import {
  codeOf,
  createOnce,
  exists,
  namesIn,
  readJson,
  won,
  writeWhole,
} from "./claude-reply-files";

/** How long the output of the last reply is kept after it ended. */
export const KEEP_REPLY_MS = 24 * 60 * 60 * 1000;

const CHAT_FILE = "chat.json";
/** Nothing takes this long to be put in place. */
const DRAFT_MS = 60_000;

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
  /** Messages given back to the person as not sent, for the page of another Cockpit. */
  refused?: Array<Pick<StoredMessage, "id" | "text" | "at">>;
  /** The number the next cost row of this chat gets. */
  nextTurn: number;
}

interface ChatFile {
  conversationId: string;
  replies: number;
  nextTurn: number;
}

function messagesIn(dir: string): StoredMessage[] {
  return namesIn(dir)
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
        startedAt: statSync(this.dir).birthtime.toISOString(),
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

  /**
   * Take a waiting message into this reply and the pipe for writing it. False while another message
   * is being written, and once the reply is closed: then the message still waits.
   */
  claimWrite(name: string): boolean {
    if (!createOnce(this.path("writing"), name)) return false;
    if (won(() => renameSync(join(this.waitingDir, name), join(this.path("sent"), name)))) {
      return true;
    }
    this.markWritten();
    return false;
  }

  markWritten(): void {
    rmSync(this.path("writing"), { force: true });
  }

  /** Unless this process is doing it, the pipe may hold half a line. */
  writing(): boolean {
    return exists(this.path("writing"));
  }

  /** From now on this reply takes no more messages. */
  close(): void {
    won(() => renameSync(this.path("sent"), this.path("closed")));
  }

  messages(): StoredMessage[] {
    return [...messagesIn(this.path("sent")), ...messagesIn(this.path("closed"))];
  }

  /**
   * One Cockpit settles a closed reply. Another takes over if that one has not finished after
   * `afterMs`: it ended in the middle.
   */
  claimSettling(afterMs: number): boolean {
    const path = this.path("settling");
    if (createOnce(path, "")) return true;
    const since = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    return since !== undefined && Date.now() - since > afterMs;
  }

  /** Give a message of a closed reply back to the chat, for the next one. */
  returnToWaiting({ name }: StoredMessage): void {
    won(() => renameSync(join(this.path("closed"), name), join(this.waitingDir, name)));
  }

  /** True for the one caller that removes it. */
  drop({ name }: StoredMessage): boolean {
    return won(() => unlinkSync(join(this.path("closed"), name)));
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

  /** The number of the next cost row, for a reply that nobody settled. */
  nextTurn(): number {
    const written = (readdirSync(this.dir) as string[]).filter((name) => name.startsWith("cost-"));
    return this.meta().firstTurn + written.length;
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

  chat(): ChatFile | null {
    return readJson<ChatFile>(join(this.dir, CHAT_FILE));
  }

  open(conversationId: string): void {
    mkdirSync(this.waitingDir, { recursive: true, mode: 0o700 });
    createOnce(
      join(this.dir, CHAT_FILE),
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

  /** True for the one caller that removes it. */
  dropWaiting({ name }: StoredMessage): boolean {
    return won(() => unlinkSync(join(this.waitingDir, name)));
  }

  private numbers(): number[] {
    return namesIn(this.dir)
      .filter((name) => /^\d+$/.test(name))
      .map(Number);
  }

  /** The newest reply, running or over. */
  current(): ReplyFiles | null {
    const n = Math.max(0, ...this.numbers());
    return n > 0 ? new ReplyFiles(join(this.dir, String(n)), n, this.waitingDir) : null;
  }

  /** Settle the last reply again if its `end.json` was damaged. Up to `known`, all are over. */
  endAgain(known: number): void {
    const last = this.current();
    if (!last || last.n > known || last.ended()) return;
    last.end({ at: new Date().toISOString(), how: "complete", nextTurn: last.nextTurn() });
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
    if (!last || !end || now - Date.parse(end.at) < olderThanMs) return false;
    this.forgetReplies(last.n, end.nextTurn);
    return true;
  }

  private forgetReplies(upTo: number, nextTurn: number): void {
    const chat = this.chat();
    if (chat) {
      const counted = { ...chat, replies: upTo, nextTurn } satisfies ChatFile;
      writeWhole(join(this.dir, CHAT_FILE), JSON.stringify(counted));
    }
    for (const n of this.numbers()) {
      if (n <= upTo) rmSync(join(this.dir, String(n)), { recursive: true, force: true });
    }
  }

  /** Remove everything a person or Claude wrote, also what nobody settled. */
  removeAll(): void {
    const last = this.current();
    if (last) this.forgetReplies(last.n, last.ended()?.nextTurn ?? last.nextTurn());
    for (const name of namesIn(this.waitingDir)) {
      rmSync(join(this.waitingDir, name), { recursive: true, force: true });
    }
  }

  /** When anything was last written here. */
  lastChange(): number {
    const paths = [this.dir, ...(readdirSync(this.dir, { recursive: true }) as string[])];
    return Math.max(
      ...paths.map((path, at) => {
        const info = statSync(at === 0 ? path : join(this.dir, path), { throwIfNoEntry: false });
        return info?.mtimeMs ?? 0;
      })
    );
  }

  /** Remove what a crash left half made, and damaged files. Another Cockpit may be making one now. */
  removeDrafts(now = Date.now()): void {
    const last = this.current();
    for (const dir of [this.dir, this.waitingDir, ...(last ? [last.dir] : [])]) {
      for (const name of namesIn(dir)) {
        const damaged = name.endsWith(".damaged");
        if (!damaged && !name.startsWith("draft-") && !name.endsWith(".tmp")) continue;
        const path = join(dir, name);
        const info = statSync(path, { throwIfNoEntry: false });
        const age = info ? now - info.mtimeMs : 0;
        if (age > (damaged ? KEEP_REPLY_MS : DRAFT_MS))
          rmSync(path, { recursive: true, force: true });
      }
    }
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
    .sort()
    .map((name) => new ChatFolder(name, root));
}
