/** The files of one reply (mt#7117). See ./claude-reply-folder.ts for all of a chat's files. */
import {
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { codeOf, createOnce, exists, namesIn, readJson, won } from "./claude-reply-files";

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

export function messagesIn(dir: string): StoredMessage[] {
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

/** Sorts by the time of sending. Two messages in one millisecond keep their order. */
export function messageName(message: ReplyMessage): string {
  return `${String(Date.parse(message.at)).padStart(15, "0")}-${message.id}.json`;
}
