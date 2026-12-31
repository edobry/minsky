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
 *         stop                           the person stopped this reply
 *         end.json                       the reply is over and its messages are settled
 *
 * Beside the chats, `.owner-<k>` names the one Cockpit that works on them (./claude-reply-owner.ts).
 * It can die at any line of this file. So no file is ever changed in place: a step is one rename or
 * one hard link, which happens fully or not at all. A file that is damaged all the same is put
 * aside and counts as missing.
 */
import { mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import { createOnce, exists, namesIn, readJson, writeWhole } from "./claude-reply-files";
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

interface ChatFile {
  conversationId: string;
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
   * Make the folder, unless it is there. `nextTurn` is the number of the chat's next cost row, for
   * one that had replies before and whose old folder is gone.
   */
  open(conversationId: string, nextTurn = 0): void {
    mkdirSync(this.waitingDir, { recursive: true, mode: 0o700 });
    createOnce(
      join(this.dir, CHAT_FILE),
      JSON.stringify({ conversationId, nextTurn } satisfies ChatFile)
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

  /** Remove a message, whether it waits or the last reply was given it. */
  forget({ name }: StoredMessage): void {
    rmSync(join(this.waitingDir, name), { force: true });
    const last = this.current();
    if (last) rmSync(join(last.path("sent"), name), { force: true });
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
  endAgain(known: number, nextTurn: number): void {
    const last = this.current();
    if (!last || last.n > known || last.ended()) return;
    last.end({ at: new Date().toISOString(), how: "complete", nextTurn });
  }

  /** Put the folder of the next reply in place. Null when the last one is not over. */
  claimNext(): ReplyFiles | null {
    const last = this.current();
    const end = last?.ended();
    if (last && !end) return null;
    const chat = this.chat();
    const n = (last?.n ?? 0) + 1;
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
    renameSync(draft, dir);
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
    if (!this.isSettled()) return false;
    const end = this.current()?.ended();
    if (now - (end ? Date.parse(end.at) : this.lastChange()) < olderThanMs) return false;
    this.removeAll();
    return true;
  }

  /** In one step, so that a removal that breaks off leaves nothing that looks like a chat. */
  removeAll(): void {
    const gone = join(dirname(this.dir), `${GONE}${randomUUID()}`);
    renameSync(this.dir, gone);
    rmSync(gone, { recursive: true, force: true });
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

  /** Remove what a crash left half made, and damaged files. */
  removeDrafts(now = Date.now()): void {
    const last = this.current();
    for (const dir of [this.dir, this.waitingDir, ...(last ? [last.dir] : [])]) {
      for (const name of namesIn(dir)) {
        const damaged = name.endsWith(".damaged");
        if (!damaged && !name.startsWith("draft-") && !name.endsWith(".tmp")) continue;
        const path = join(dir, name);
        const since = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? now;
        if (damaged && now - since <= KEEP_REPLY_MS) continue;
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
export function removeLeftovers(root: string = drivesRoot()): void {
  for (const name of namesIn(root)) {
    if (name.startsWith(GONE)) rmSync(join(root, name), { recursive: true, force: true });
  }
}
