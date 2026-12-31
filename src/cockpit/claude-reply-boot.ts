/**
 * What a Cockpit does about replies that run without it (mt#7117), at its start and then regularly
 * (./claude-reply-sweeper.ts).
 *
 * The saved row of a chat is written beside the chat's work and can be behind it. The chat's own
 * folder is written first, so where the two differ the folder is right.
 *
 * All of this runs beside chats that never used the trial. So every folder is read on its own, a
 * folder that cannot be read costs only its chat, and every wait for a chat has a limit.
 */
import { log } from "@minsky/shared/logger";
import { raceAgainstTimeout } from "@minsky/shared/timeout";
import { getLoggableErrorSummary } from "@minsky/domain/schemas/error";
import {
  ChatFolder,
  drivesRoot,
  KEEP_REPLY_MS,
  listChatFolders,
  removeLeftovers,
} from "./claude-reply-folder";
import { ReplyDriver, type ReplyDriverOptions } from "./claude-reply-driver";
import { claimTrialChats, ownsTrialChats } from "./claude-reply-owner";
import { isSameProcess } from "./claude-reply-process";
import { exists } from "./claude-reply-files";
import { TRANSPORT_ID_CLAUDE_PER_REPLY } from "./driver-transport";

const RESUME_TIMEOUT_MS = 15_000;

interface ChatRow {
  localId: string;
  transportId: string;
  harnessSessionId: string | null;
}

/**
 * The row with the conversation its folder names, for a Cockpit that died before it saved that.
 * Null when the folder cannot be read: then nothing is known, and the chat must not be given up.
 */
export function withKnownConversation<T extends ChatRow>(row: T, root?: string): T | null {
  if (row.transportId !== TRANSPORT_ID_CLAUDE_PER_REPLY || row.harnessSessionId !== null)
    return row;
  try {
    const chat = new ChatFolder(row.localId, root).chat();
    return chat ? { ...row, harnessSessionId: chat.conversationId } : row;
  } catch (err) {
    log.error(
      `[driven-session] cannot read the folder of ${row.localId}: ${getLoggableErrorSummary(err)}`
    );
    return null;
  }
}

/** After this many tries a chat is not tried again, until its files are due for removal. */
export const MAX_TRIES = 5;

export interface PickUpRepliesDeps {
  /** Whether the chat is open here. Then it looks after its reply itself. */
  isOpen?: (localId: string) => boolean;
  /** Open a chat, which follows its running reply. */
  resume: (localId: string) => Promise<{ outcome: string; reason?: string }>;
  /** Whether the database has this chat. Rejects when it cannot say. */
  isSaved: (localId: string) => Promise<boolean>;
  /** Tell the chat's page that it is not tried again. */
  giveUp?: (localId: string, reason: string) => void;
  resumeTimeoutMs?: number;
  root?: string;
  now?: number;
  timing?: ReplyDriverOptions["timing"];
}

export interface PickedUpChat {
  localId: string;
  /**
   * `opened` and `locked` (being opened by someone else) are as they should be. `failed`: it was not
   * opened, and its process is ended when the reply is done. `removed`: so were its files.
   */
  result: "opened" | "locked" | "removed" | "failed";
  reason?: string;
}

export interface PickedUpReplies {
  /** False when the folders could not be read, or a chat with unfinished work is not open. */
  ok: boolean;
  chats: PickedUpChat[];
}

/**
 * Open every chat with unfinished work, without waiting for its page: a reply that ended meanwhile
 * has left an idle process, and a message may be waiting. A chat that cannot be opened at least has
 * its process ended when the reply is done. Old output is removed. Does nothing while another Cockpit
 * owns these chats, and takes them over once that one has ended. Never throws.
 */
export async function pickUpReplies(deps: PickUpRepliesDeps): Promise<PickedUpReplies> {
  const root = deps.root ?? drivesRoot();
  const results: PickedUpChat[] = [];
  let ok = true;
  let folders: ChatFolder[] = [];
  try {
    // Without the folder there are no such chats, and nothing to own.
    if (!exists(root) || !(await claimTrialChats(root))) return { ok, chats: [] };
    removeLeftovers(root);
    folders = listChatFolders(root);
  } catch (err) {
    log.error(`[driven-session] cannot list the chats' folders: ${getLoggableErrorSummary(err)}`);
    ok = false;
  }
  for (const folder of folders) {
    const { localId } = folder;
    try {
      const picked = await pickUp(folder, deps);
      if (picked) results.push({ localId, ...picked });
      if (picked?.result === "failed" || (tries.get(folder.dir) ?? 0) >= MAX_TRIES) ok = false;
    } catch (err) {
      ok = false;
      results.push({ localId, result: "failed", reason: String(getLoggableErrorSummary(err)) });
    }
  }
  if (results.length === 0) lastReport = "";
  else {
    const failed = results.some(({ result }) => result === "failed");
    const list = results.map(
      ({ localId, result, reason }) => `${localId} ${result}${reason ? ` (${reason})` : ""}`
    );
    const report = `[driven-session] replies picked up: ${list.join(", ")}`;
    // The same chat can stay in the same state for many looks.
    if (report !== lastReport) log[failed ? "warn" : "info"](report);
    lastReport = report;
  }
  return { ok, chats: results };
}

let loaded = false;

/** Before the start of the server has loaded the chats, opening one here would be undone by it. */
export function chatsAreLoaded(): void {
  loaded = true;
}

export function areChatsLoaded(): boolean {
  return loaded;
}

let lastReport = "";
/** Folders whose process is being ended, so that the next look starts no second follower. */
const ending = new Set<string>();
/** How often opening a chat failed, by its folder. */
const tries = new Map<string, number>();

async function pickUp(
  folder: ChatFolder,
  deps: PickUpRepliesDeps
): Promise<Omit<PickedUpChat, "localId"> | null> {
  const now = deps.now ?? Date.now();
  folder.removeDrafts(now);
  if (deps.isOpen?.(folder.localId) || folder.isSettled()) {
    tries.delete(folder.dir);
    folder.removeSettled(KEEP_REPLY_MS, now);
    return null;
  }

  const tried = tries.get(folder.dir) ?? 0;
  const due = now - folder.lastChange() >= KEEP_REPLY_MS;
  // One more than that: the last try was made too.
  if (tried > MAX_TRIES || (tried === MAX_TRIES && !due)) return null;
  // Before anything unsettled is removed, the database has to answer, and the chat gets a last try.
  const saved = due ? await answerOf(deps.isSaved(folder.localId), deps) : undefined;
  if (due && typeof saved !== "boolean") return { result: "failed", reason: "no database" };

  const opened = await answerOf(deps.resume(folder.localId), deps);
  const { outcome, reason = outcome } = typeof opened === "string" ? { outcome: opened } : opened;
  if (outcome === "resumed" || outcome === "locked") {
    tries.delete(folder.dir);
    return { result: outcome === "resumed" ? "opened" : "locked" };
  }

  const reply = folder.current();
  const process = reply?.ended() === null ? reply.process() : null;
  const runs = process !== null && (await isSameProcess(process));
  if (runs) endWhenDone(folder, deps.timing);
  const forGood = outcome === "unrecoverable" || (outcome === "not-found" && saved === false);
  const times = forGood ? MAX_TRIES : tried + 1;
  // Only for a chat that does not exist or can never be opened. Any other keeps its messages.
  if (due && !runs && forGood) {
    folder.removeAll();
    tries.delete(folder.dir);
    return { result: "removed", reason };
  }
  tries.set(folder.dir, times);
  if (tried < MAX_TRIES && times >= MAX_TRIES) deps.giveUp?.(folder.localId, reason);
  return { result: "failed", reason };
}

/** What `question` resolves to, or in words why it did not. */
async function answerOf<T>(question: Promise<T>, deps: PickUpRepliesDeps): Promise<T | string> {
  try {
    const answer = await raceAgainstTimeout(question, deps.resumeTimeoutMs ?? RESUME_TIMEOUT_MS);
    return answer.timedOut ? "timed out" : answer.value;
  } catch (err) {
    return String(getLoggableErrorSummary(err));
  }
}

/**
 * Stop the running reply of a chat that is not open here. "failed" when a message waits instead,
 * which would still go out, and when another Cockpit runs the chat.
 */
export function stopUnopenedChat(localId: string, root?: string): "done" | "failed" {
  try {
    if (!ownsTrialChats(root)) return "failed";
    const folder = new ChatFolder(localId, root);
    const reply = folder.current();
    if (!reply || reply.ended()) return folder.waiting().length === 0 ? "done" : "failed";
    reply.requestStop();
    endWhenDone(folder, undefined);
    return "done";
  } catch (err) {
    log.error(`[driven-session] could not stop ${localId}: ${getLoggableErrorSummary(err)}`);
    return "failed";
  }
}

/** Follow the running reply only to end its process. The reply stays unsettled. */
function endWhenDone(folder: ChatFolder, timing: ReplyDriverOptions["timing"]): void {
  if (ending.has(folder.dir)) return;
  const driver = new ReplyDriver({
    folder,
    conversationId: folder.chat()?.conversationId ?? "",
    command: () => {
      throw new Error("This reply is only followed to its end");
    },
    conversationHas: () => true,
    endOnly: true,
    timing,
  });
  ending.add(folder.dir);
  driver.attach(() => undefined);
  void driver.finished.finally(() => ending.delete(folder.dir));
}

/**
 * The chat whose folder names this conversation. The folder goes 24 hours after the last reply, so
 * its saved row is asked as well.
 */
export function chatOfConversation(conversationId: string, root?: string): string | null {
  try {
    for (const folder of listChatFolders(root ?? drivesRoot())) {
      const row = { transportId: TRANSPORT_ID_CLAUDE_PER_REPLY, harnessSessionId: null };
      const chat = withKnownConversation<ChatRow>({ ...row, localId: folder.localId }, root);
      if (chat?.harnessSessionId === conversationId) return folder.localId;
    }
  } catch (err) {
    log.error(`[driven-session] cannot list the chats' folders: ${getLoggableErrorSummary(err)}`);
  }
  return null;
}

/** Whether this chat has a running reply or a waiting message, as far as its folder can say. */
export function hasUnfinishedWork(localId: string, root?: string): boolean {
  try {
    return !new ChatFolder(localId, root).isSettled();
  } catch (err) {
    log.error(
      `[driven-session] cannot read the folder of ${localId}: ${getLoggableErrorSummary(err)}`
    );
    return true;
  }
}
