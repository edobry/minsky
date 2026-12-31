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
import { StepLoop } from "./claude-reply-loop";
import { getLoggableErrorSummary } from "@minsky/domain/schemas/error";
import {
  DRIVEN_OPERATOR_INPUT_EVENT_TYPE,
  type DriverTransportEvent,
  type ProcessLike,
} from "./driver-transport";
import { classifyStreamEvent } from "./claude-transport-parsing";
import type { ChatFolder, ReplyEnd, StoredMessage } from "./claude-reply-folder";
import {
  echoedMessage,
  followReply,
  hasNothingLeft,
  isEcho,
  messagesOf,
  REPLY_TIMING,
  untaken,
  withoutFinishedPieces,
  type FollowedReply,
} from "./claude-reply-output";
import {
  endReplyProcess,
  isPresent,
  isSameProcess,
  lastErrors,
  PipeWrite,
  sendInterrupt,
  startReplyProcess,
  type ProcessIdentity,
  type ReplyCommand,
} from "./claude-reply-process";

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

export class ReplyDriver extends StepLoop implements ProcessLike {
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
  private looked = false;
  /** No reply runs and no message waits. */
  private idle = false;

  constructor(private readonly opts: ReplyDriverOptions) {
    const timing = { ...REPLY_TIMING, ...opts.timing };
    super(`reply of ${opts.folder.localId}`, timing.retryMs);
    this.folder = opts.folder;
    this.timing = timing;
    const last = this.folder.current();
    this.seen = last ? (last.ended() ? last.n : last.n - 1) : 0;
  }

  attach(onEvent: (event: DriverTransportEvent) => void): void {
    this.onEvent = onEvent;
    this.start();
  }

  on(): this {
    return this;
  }

  kill(): boolean {
    this.stopReply();
    return true;
  }

  /** Accept a message. It is on disk when this returns. */
  send(id: string, text: string, line: string): void {
    this.shown.add(id);
    this.folder.enqueue({ id, text, line });
    this.wake();
  }

  /**
   * Stop the reply that runs, and give back messages that wait. Between replies there is nothing to
   * stop: a click can come just after the reply it was meant for.
   */
  stopReply(): void {
    const files = this.folder.current();
    const { reply } = this;
    const over = reply?.files.n === files?.n && reply?.progress.idle && untaken(reply).length === 0;
    if (files && !files.ended() && !over) files.requestStop();
    else this.refuse(this.folder.waiting(), (message) => this.folder.dropWaiting(message));
    this.wake();
  }

  endChat(): void {
    if (!this.open) return;
    this.close();
    this.onEvent({ kind: "processExited", code: 0, signal: null, crashErrorBase: null });
  }

  /** Another Cockpit may have begun a reply. Between replies nothing here looks by itself. */
  look(): void {
    this.wake();
  }

  protected pauseMs(): number | null {
    if (this.reply) return this.timing.pollMs;
    return this.idle ? null : this.timing.retryMs;
  }

  protected onStuck(error: string): void {
    if (this.opts.endOnly) return;
    const reason = `The files of this chat cannot be used, so it may not go on. ${error}`;
    this.frame({ type: "minsky_reply_ended", how: "cut-off", error: reason });
  }

  protected onClosed(): void {
    this.reply?.output.close();
  }

  protected async step(): Promise<void> {
    if (!this.looked && !this.opts.endOnly) this.showUntaken();
    this.looked = true;
    this.leaveReplacedReply();
    const reply = (this.reply ??= this.findReply());
    this.idle = !reply && this.folder.waiting().length === 0;
    if (!reply) {
      if (this.opts.endOnly) this.close();
      else if (!this.idle) {
        this.folder.endAgain(this.seen);
        this.startNext();
      }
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
    if (this.mayEnd(reply)) {
      // Closed before the signal, or another Cockpit could still hand a message to a process that
      // is about to end. One that came in just before belongs to this reply, which then goes on.
      reply.files.close();
      if (this.mayEnd(reply)) return endReplyProcess(process);
    }
    this.writeWaiting(reply);
  }

  /** Another Cockpit settled the reply and began the next one, so the folder is gone. */
  private leaveReplacedReply(): void {
    const { reply } = this;
    if (!reply || (this.folder.current()?.n ?? 0) === reply.files.n) return;
    this.readOutput(reply);
    this.leave(reply);
    if (reply.progress.complete) return;
    const error =
      "Another Cockpit went on with this chat. Reload the page to see all of this reply.";
    this.frame({ type: "minsky_reply_ended", how: "elsewhere", error });
  }

  private leave(reply: FollowedReply): void {
    this.reply = null;
    this.write = null;
    this.seen = reply.files.n;
    reply.output.close();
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

  private show(message: Pick<StoredMessage, "id" | "text" | "at">): void {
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
        this.show(message ?? { id, ...echoedMessage(payload) });
        if (this.announced.delete(id)) this.frame({ type: "minsky_input_taken", id });
        continue;
      }
      const event = classifyStreamEvent(payload, reply.firstTurn + result);
      if (event.kind !== "turnResult") this.onEvent(event);
      else if (reply.files.claimCost(result++)) this.onEvent(event);
      else this.frame(payload);
    }
  }

  private mayEnd(reply: FollowedReply): boolean {
    return this.write === null && hasNothingLeft(reply, this.timing.quietMs);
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
        this.write = new PipeWrite(next.line);
      }
      if (!this.write.advance(reply.files)) return;
      reply.files.markWritten();
      this.write = null;
    }
  }

  private announceKept(): void {
    for (const message of this.folder.waiting()) {
      if (this.announced.has(message.id)) continue;
      if (Date.now() - Date.parse(message.at) < this.timing.keptMs) continue;
      this.announced.add(message.id);
      this.frame({ type: "minsky_input_kept", id: message.id, text: message.text });
    }
  }

  private async stop(reply: FollowedReply, process: ProcessIdentity): Promise<void> {
    reply.files.close();
    if (reply.interruptedAt === null) {
      reply.interruptedAt = Date.now();
      if (!reply.files.writing()) {
        sendInterrupt(reply.files);
        return;
      }
    }
    const waited = Date.now() - reply.interruptedAt > this.timing.interruptMs;
    if (reply.progress.complete || waited || reply.files.writing()) await endReplyProcess(process);
  }

  /** The process is gone. Settle its messages, then mark the reply as over. */
  private finish(reply: FollowedReply): void {
    this.write = null;
    if (this.opts.endOnly) return this.close();
    const { files, progress } = reply;
    files.close();
    const end = files.ended();
    if (end) {
      this.leave(reply);
      for (const message of end.refused ?? []) this.showRefused(message);
      return this.tellEnd(reply, end.how);
    }
    reply.settling ||= files.claimSettling(this.timing.settleMs);
    if (!reply.settling) return;
    const stopped = files.stopRequested();
    const complete = progress.complete;
    const how: ReplyEnd["how"] = stopped ? "stopped" : complete ? "complete" : "cut-off";

    const lost = untaken(reply).filter(({ id }) => !this.opts.conversationHas(id));
    // Claude failed on a message we just gave it. Trying again by itself could go on for ever.
    const failed = !stopped && !complete && !reply.adopted;
    const refused: StoredMessage[] = [];
    if (stopped || failed) {
      refused.push(...this.refuse(lost, (message) => files.drop(message)));
      refused.push(...this.refuse(this.folder.waiting(), (m) => this.folder.dropWaiting(m)));
    } else {
      for (const message of lost) files.returnToWaiting(message);
    }
    files.end({
      at: new Date().toISOString(),
      how,
      nextTurn: reply.firstTurn + progress.results,
      refused: refused.map(({ id, text, at }) => ({ id, text, at })),
    });
    // Not earlier: if any of this failed, the next step settles the rest.
    this.leave(reply);
    this.tellEnd(reply, how);
  }

  private tellEnd({ files, progress, adopted }: FollowedReply, how: ReplyEnd["how"]): void {
    if (how === "complete") return;
    // A reply from before that took in nothing did not begin. Its message goes out again now.
    if (how === "cut-off" && adopted && progress.echoed.size === 0) return;
    const error =
      how === "stopped"
        ? undefined
        : `Claude ended before its reply was complete.${lastErrors(files)}`;
    this.frame({ type: "minsky_reply_ended", how, ...(error ? { error } : {}) });
  }

  /**
   * Show messages as not sent, with their text, and forget them. Returns those that were still
   * there: another Cockpit may have given one to a reply since.
   */
  private refuse(
    messages: StoredMessage[],
    forget: (message: StoredMessage) => boolean
  ): StoredMessage[] {
    const refused = messages.filter(forget);
    for (const message of refused) this.showRefused(message);
    return refused;
  }

  private showRefused(message: Pick<StoredMessage, "id" | "text" | "at">): void {
    this.show(message);
    const { id, text } = message;
    this.frame({ type: "minsky_input_refused", id, text });
  }
}
