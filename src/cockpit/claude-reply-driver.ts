/**
 * Runs one chat, reply by reply (mt#7117). There is one of these for the life of the chat, and a
 * Claude process behind it only while a reply runs.
 *
 * It holds nothing that is not also in the chat's folder (./claude-reply-folder.ts). A Cockpit
 * that starts builds a new one, which finds the reply that still runs and follows it from its
 * beginning. Two Cockpits may each have one for the same chat. Both show the reply, and each
 * message and each start is taken by one of them.
 */
import { PassThrough } from "node:stream";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "@minsky/domain/schemas/error";
import {
  DRIVEN_OPERATOR_INPUT_EVENT_TYPE,
  type DriverTransportEvent,
  type ProcessLike,
} from "./driver-transport";
import { classifyStreamEvent } from "./claude-transport-parsing";
import type { ChatFolder, ReplyEnd, StoredMessage } from "./claude-reply-folder";
import {
  followReply,
  isEcho,
  messagesOf,
  untaken,
  withoutFinishedPieces,
  type FollowedReply,
} from "./claude-reply-output";
import {
  endReplyProcess,
  isPresent,
  isSameProcess,
  lastErrors,
  startReplyProcess,
  writeToPipe,
  type ProcessIdentity,
  type ReplyCommand,
} from "./claude-reply-process";

export const REPLY_TIMING = {
  /** Between two looks at the output of a running reply, and at a chat between replies. */
  pollMs: 50,
  idlePollMs: 1000,
  /** A started process has written down its pid long before this. */
  startMs: 5000,
  /** A message that was written in full is taken in long before this, once Claude is free. */
  quietMs: 10_000,
  /** For Claude to act on an interrupt, before it is ended. */
  interruptMs: 3000,
  /** A message that waits longer than this is announced as kept for the next reply. */
  keptMs: 1000,
};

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

interface PipeWrite {
  message: StoredMessage;
  bytes: Uint8Array;
  offset: number;
}

export class ReplyDriver implements ProcessLike {
  readonly pid = undefined;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();

  private readonly folder: ChatFolder;
  private readonly timing: typeof REPLY_TIMING;
  private onEvent: (event: DriverTransportEvent) => void = () => {};
  private reply: FollowedReply | null = null;
  private write: PipeWrite | null = null;
  /** The last reply whose output was read to its end. */
  private seen: number;
  /** Messages the page already shows. */
  private readonly shown = new Set<string>();
  private readonly announced = new Set<string>();
  private named = false;
  private closed = false;
  private wake: () => void = () => {};
  /** Resolves when the loop has ended. */
  finished: Promise<void> = Promise.resolve();

  constructor(private readonly opts: ReplyDriverOptions) {
    this.folder = opts.folder;
    this.timing = { ...REPLY_TIMING, ...opts.timing };
    const last = this.folder.current();
    this.seen = last ? (last.ended() ? last.n : last.n - 1) : 0;
  }

  attach(onEvent: (event: DriverTransportEvent) => void): void {
    this.onEvent = onEvent;
    this.finished = this.loop();
  }

  on(): this {
    return this;
  }

  kill(): boolean {
    return this.stopReply();
  }

  get open(): boolean {
    return !this.closed;
  }

  /** Accept a message. It is on disk when this returns. */
  send(id: string, text: string, line: string): void {
    this.shown.add(id);
    this.folder.enqueue({ id, text, line });
    this.wake();
  }

  /** Stop the reply that runs. False when none does. */
  stopReply(): boolean {
    const files = this.reply?.files ?? this.folder.current();
    if (!files || files.ended()) {
      const waiting = this.folder.waiting();
      this.refuse(waiting, (message) => this.folder.dropWaiting(message));
      return waiting.length > 0;
    }
    files.requestStop();
    this.wake();
    return true;
  }

  endChat(): void {
    if (this.closed) return;
    this.close();
    this.folder.removeReplies();
    this.onEvent({ kind: "processExited", code: 0, signal: null, crashErrorBase: null });
  }

  close(): void {
    this.closed = true;
    this.wake();
  }

  private async loop(): Promise<void> {
    if (!this.opts.endOnly) this.showUntaken();
    while (!this.closed) {
      try {
        await this.step();
      } catch (err) {
        log.error(
          `[driven-session] reply of ${this.folder.localId}: ${getLoggableErrorSummary(err)}`
        );
        await this.pause(this.timing.idlePollMs);
      }
      if (!this.closed) {
        await this.pause(this.reply ? this.timing.pollMs : this.timing.idlePollMs);
      }
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref();
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  private async step(): Promise<void> {
    const reply = (this.reply ??= this.findReply());
    if (!reply) {
      if (this.opts.endOnly) this.close();
      else if (this.folder.waiting().length > 0) this.startNext();
      return;
    }
    this.readOutput(reply);
    const process = reply.files.process();
    const stopped = reply.files.stopRequested();
    if (!process) {
      const waited = Date.now() - reply.since > this.timing.startMs;
      if ((waited || stopped) && reply.files.settleNeverStarted()) return this.finish(reply);
      if (!stopped) this.writeWaiting(reply);
      return;
    }
    if (!isPresent(process.pid) || !(await this.isOurs(reply, process))) {
      this.readOutput(reply);
      return this.finish(reply);
    }
    if (stopped) return this.stop(reply, process);
    if (this.mayEnd(reply)) return endReplyProcess(process);
    this.writeWaiting(reply);
  }

  /** The pid of a reply from before a restart can have gone to another program. */
  private async isOurs(reply: FollowedReply, process: ProcessIdentity): Promise<boolean> {
    if (!reply.adopted || reply.verified) return true;
    reply.verified = await isSameProcess(process);
    return reply.verified;
  }

  private findReply(): FollowedReply | null {
    const files = this.folder.current();
    return files && files.n > this.seen ? followReply(files, true) : null;
  }

  private startNext(): void {
    let command: ReplyCommand;
    try {
      command = this.opts.command();
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.error(
        `[driven-session] not starting a reply of ${this.folder.localId}: ${getLoggableErrorSummary(err)}`
      );
      this.refuse(this.folder.waiting(), (message) => this.folder.dropWaiting(message));
      this.frame({ type: "minsky_reply_ended", how: "cut-off", error });
      return;
    }
    this.nameConversation();
    const files = this.folder.claimNext();
    if (!files) return;
    this.reply = followReply(files, false);
    startReplyProcess(files, command);
    this.writeWaiting(this.reply);
  }

  /** With the first reply, not before, so that a chat nobody wrote in is listed nowhere. */
  private nameConversation(): void {
    if (this.named) return;
    this.named = true;
    const harnessSessionId = this.opts.conversationId;
    const raw = { type: "minsky_conversation", sessionId: harnessSessionId };
    this.onEvent({ kind: "harnessSessionDiscovered", harnessSessionId, raw });
  }

  private frame(raw: Record<string, unknown>): void {
    this.onEvent({ kind: "raw", raw });
  }

  private show(message: StoredMessage): void {
    if (this.shown.has(message.id)) return;
    this.shown.add(message.id);
    const { text, at } = message;
    this.frame({ type: DRIVEN_OPERATOR_INPUT_EVENT_TYPE, text, timestamp: at });
  }

  /** Messages accepted before this Cockpit started, which no output mentions yet. */
  private showUntaken(): void {
    this.reply ??= this.findReply();
    if (this.reply) this.readOutput(this.reply);
    for (const message of [...(this.reply ? untaken(this.reply) : []), ...this.folder.waiting()]) {
      this.show(message);
    }
  }

  private readOutput(reply: FollowedReply): void {
    const payloads = reply.output.read();
    if (payloads.length === 0) return;
    const catchingUp = reply.adopted && !reply.readBefore;
    reply.readBefore = true;
    let result = reply.progress.results;
    for (const payload of payloads) reply.progress.note(payload);
    if (this.opts.endOnly) return;
    for (const payload of catchingUp ? withoutFinishedPieces(payloads) : payloads) {
      if (isEcho(payload)) {
        const id = String(payload["uuid"]);
        const message = messagesOf(reply).find((candidate) => candidate.id === id);
        if (message) this.show(message);
        else if (!this.shown.has(id)) this.frame(payload);
        continue;
      }
      const event = classifyStreamEvent(payload, reply.firstTurn + result);
      if (event.kind !== "turnResult") this.onEvent(event);
      else if (reply.files.claimCost(result++)) this.onEvent(event);
      else this.frame(payload);
    }
  }

  private quietFor(reply: FollowedReply, ms: number): boolean {
    return Date.now() - reply.progress.lastOutputAt > ms;
  }

  private mayEnd(reply: FollowedReply): boolean {
    if (this.write) return false;
    const { progress, files } = reply;
    if (progress.idle) {
      return untaken(reply).length === 0 || this.quietFor(reply, this.timing.quietMs);
    }
    // The first message was cut off by the end of the Cockpit that wrote it. Claude waits for the
    // rest of the line and has done nothing yet, so the message can start over in a new process.
    return (
      progress.echoed.size === 0 &&
      files.writing() !== null &&
      this.quietFor(reply, this.timing.quietMs)
    );
  }

  /**
   * Hand waiting messages to the running reply. One at a time: `writing` belongs to one message,
   * and if a Cockpit died with it, the pipe may hold half a line. Claude ends on a broken line, so
   * nothing more goes into that pipe and later messages wait for the next reply.
   */
  private writeWaiting(reply: FollowedReply): void {
    if (this.opts.endOnly) return;
    for (;;) {
      if (!this.write) {
        const [next] = this.folder.waiting();
        if (!next) return;
        if (reply.progress.idle || !reply.files.claimWrite(next.name)) return this.announceKept();
        this.write = {
          message: next,
          bytes: new TextEncoder().encode(`${next.line}\n`),
          offset: 0,
        };
      }
      const { message, bytes } = this.write;
      this.write.offset += writeToPipe(reply.files, bytes.subarray(this.write.offset));
      if (this.write.offset < bytes.length) return;
      reply.files.markWritten(message.name);
      this.write = null;
    }
  }

  private announceKept(): void {
    for (const message of this.folder.waiting()) {
      if (this.announced.has(message.id)) continue;
      if (Date.now() - Date.parse(message.at) < this.timing.keptMs) continue;
      this.announced.add(message.id);
      this.frame({ type: "minsky_input_kept", text: message.text });
    }
  }

  private async stop(reply: FollowedReply, process: ProcessIdentity): Promise<void> {
    if (reply.interruptedAt === null) {
      reply.interruptedAt = Date.now();
      if (!reply.files.writing()) {
        const request = { subtype: "interrupt" };
        const line = JSON.stringify({ type: "control_request", request_id: "stop", request });
        writeToPipe(reply.files, new TextEncoder().encode(`${line}\n`));
        return;
      }
    }
    const waited = Date.now() - reply.interruptedAt > this.timing.interruptMs;
    if (reply.progress.complete || waited || reply.files.writing()) await endReplyProcess(process);
  }

  /** The process is gone. Settle its messages, then mark the reply as over. */
  private finish(reply: FollowedReply): void {
    this.reply = null;
    this.write = null;
    if (this.opts.endOnly) return this.close();
    const { files, progress } = reply;
    this.seen = files.n;
    const stopped = files.stopRequested();
    const complete = progress.complete;
    const how: ReplyEnd["how"] = stopped ? "stopped" : complete ? "complete" : "cut-off";

    const lost = untaken(reply).filter(({ id }) => !this.opts.conversationHas(id));
    // Claude failed on a message we just gave it. Trying again by itself could go on for ever.
    const failed = !stopped && !complete && !reply.adopted;
    if (stopped || failed) {
      this.refuse(lost, (message) => files.drop(message));
      this.refuse(this.folder.waiting(), (message) => this.folder.dropWaiting(message));
    } else {
      for (const message of lost) files.returnToWaiting(message);
    }
    files.end({
      at: new Date().toISOString(),
      how,
      nextTurn: reply.firstTurn + progress.results,
    });
    // An adopted reply that took in nothing did not begin. Its message goes out again now.
    if (complete && !stopped) return;
    if (!stopped && !failed && progress.echoed.size === 0) return;
    const error = stopped
      ? undefined
      : `Claude ended before its reply was complete.${lastErrors(files)}`;
    this.frame({ type: "minsky_reply_ended", how, ...(error ? { error } : {}) });
  }

  /** Show messages as not sent, with their text, and forget them. */
  private refuse(messages: StoredMessage[], forget: (message: StoredMessage) => void): void {
    for (const message of messages) {
      this.show(message);
      this.frame({ type: "minsky_input_refused", text: message.text });
      forget(message);
    }
  }
}
