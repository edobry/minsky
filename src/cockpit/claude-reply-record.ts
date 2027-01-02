/** The files of one reply (mt#7117). See ./claude-reply-folder.ts for all of a chat's files. */
import { renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { createOnce, exists, namesIn, readIdentity, readJson, won } from "./claude-reply-files";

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
  /** Ids of messages to give back to the person as not sent. Their files go after that. */
  refused?: string[];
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

/** One reply: a folder that appears complete. */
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
    return readIdentity(this.path("pid"));
  }

  /** Take the place of the process, so that a start still under way ends without running Claude. */
  settleNeverStarted(): boolean {
    return createOnce(this.path("pid"), "0");
  }

  /**
   * Take a waiting message into this reply, and the pipe for writing it. False when a Cockpit ended
   * in the middle of writing one: the pipe may hold half a line.
   */
  claimWrite(name: string): boolean {
    if (!createOnce(this.path("writing"), name)) return false;
    renameSync(join(this.waitingDir, name), join(this.path("sent"), name));
    return true;
  }

  markWritten(): void {
    rmSync(this.path("writing"), { force: true });
  }

  /** Unless this process is doing it, the pipe may hold half a line. */
  writing(): boolean {
    return exists(this.path("writing"));
  }

  messages(): StoredMessage[] {
    return messagesIn(this.path("sent"));
  }

  /** Give a message back to the chat, for the next reply. */
  returnToWaiting({ name }: StoredMessage): void {
    won(() => renameSync(join(this.path("sent"), name), join(this.waitingDir, name)));
  }

  requestStop(): void {
    createOnce(this.path("stop"), "");
  }

  stopRequested(): boolean {
    return exists(this.path("stop"));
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
