/**
 * The files of a chat whose Claude process runs only while it replies (mt#7117, ADR-047).
 *
 *     <state dir>/drives/<localId>/      0700, files 0600
 *       chat.json                        the conversation's id, and where its numbers begin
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
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import { createOnce, exists, namesIn, readJson, won, writeWhole } from "./claude-reply-files";
import {
  messageName,
  messagesIn,
  ReplyFiles,
  type ReplyMessage,
  type StoredMessage,
} from "./claude-reply-record";

export { ReplyFiles, type ReplyEnd, type StoredMessage } from "./claude-reply-record";

/** How long the output of the last reply is kept after it ended. */
export const KEEP_REPLY_MS = 24 * 60 * 60 * 1000;

const CHAT_FILE = "chat.json";
/** Begins the name of a folder that is being removed. */
const GONE = "gone-";
/** Nothing takes this long to be put in place. */
export const DRAFT_MS = 60_000;

interface ChatFile {
  conversationId: string;
  replies: number;
  nextTurn: number;
}

let lastStamp = 0;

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

  /**
   * Make the folder, unless it is there. `nextTurn` is given for a chat that had replies before,
   * whose old folder is gone: the number of its next cost row. Its replies then count from the time
   * in seconds, so that another Cockpit does not take a new one for one it has seen.
   */
  open(conversationId: string, nextTurn?: number): void {
    mkdirSync(this.waitingDir, { recursive: true, mode: 0o700 });
    const replies = nextTurn === undefined ? 0 : Math.floor(Date.now() / 1000);
    createOnce(
      join(this.dir, CHAT_FILE),
      JSON.stringify({ conversationId, replies, nextTurn: nextTurn ?? 0 } satisfies ChatFile)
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
        firstTurn: Math.max(end?.nextTurn ?? 0, chat?.nextTurn ?? 0),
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

  /** No reply runs and no message waits. */
  isSettled(): boolean {
    return this.current()?.ended() !== null && this.waiting().length === 0;
  }

  /** Remove a settled chat this long after its last reply. */
  removeSettled(olderThanMs: number, now = Date.now()): boolean {
    const end = this.current()?.ended();
    const since = end ? Date.parse(end.at) : this.lastChange();
    return now - since >= olderThanMs && this.removeIfSettled();
  }

  /**
   * The folder goes in one step, and only then is looked at again: what another Cockpit put there
   * since the first look comes back.
   */
  removeIfSettled(): boolean {
    if (!this.isSettled()) return false;
    const gone = this.moveAway();
    if (!gone) return false;
    if (gone.isSettled()) {
      rmSync(gone.dir, { recursive: true, force: true });
      return true;
    }
    if (!won(() => renameSync(gone.dir, this.dir))) {
      for (const { name } of gone.waiting()) {
        won(() => renameSync(join(gone.waitingDir, name), join(this.waitingDir, name)));
      }
    }
    return false;
  }

  /** Remove the chat's files, also what nobody settled. */
  removeAll(): void {
    const gone = this.moveAway();
    if (gone) rmSync(gone.dir, { recursive: true, force: true });
  }

  /** Null when another Cockpit was first. */
  moveAway(): ChatFolder | null {
    const root = dirname(this.dir);
    const gone = new ChatFolder(`${GONE}${randomUUID()}`, root);
    return won(() => renameSync(this.dir, gone.dir)) ? gone : null;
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
    .filter((name) => /^[A-Za-z0-9_-]{1,128}$/.test(name) && !name.startsWith(GONE))
    .sort()
    .map((name) => new ChatFolder(name, root));
}

/** Finish removals that broke off. */
export function removeLeftovers(root: string = drivesRoot(), olderThanMs = 0): void {
  for (const name of namesIn(root)) {
    if (!name.startsWith(GONE)) continue;
    const path = join(root, name);
    const since = statSync(path, { throwIfNoEntry: false })?.ctimeMs;
    if (since !== undefined && Date.now() - Math.floor(since) >= olderThanMs) {
      rmSync(path, { recursive: true, force: true });
    }
  }
}
