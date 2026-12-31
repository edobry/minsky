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
import { ChatFolder, drivesRoot, KEEP_REPLY_MS, listChatFolders } from "./claude-reply-folder";
import { ReplyDriver, type ReplyDriverOptions } from "./claude-reply-driver";
import { isSameProcess } from "./claude-reply-process";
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

export interface PickUpRepliesDeps {
  /** Ids of the chats that can be opened again. */
  chats: readonly string[];
  /** Whether `chats` is complete. Only then may an unknown chat's unsettled files be removed. */
  mayForget: boolean;
  /** Have a chat that is open here look at its folder. False when it is not open. */
  look?: (localId: string) => boolean;
  /** Open a chat, which follows its running reply. */
  resume: (localId: string) => Promise<{ outcome: string }>;
  resumeTimeoutMs?: number;
  root?: string;
  now?: number;
  timing?: ReplyDriverOptions["timing"];
}

export interface PickedUpChat {
  localId: string;
  /**
   * `opened` and `locked` (another Cockpit has it) are as they should be. `ending`: the chat is not
   * known, its process is ended when it is done. `removed`: so were its files.
   */
  result: "opened" | "locked" | "ending" | "removed" | "failed";
  reason?: string;
}

/**
 * Open every chat with unfinished work, without waiting for its page: a reply that ended meanwhile
 * has left an idle process, and a message may be waiting. A chat that cannot be opened at least has
 * its process ended when the reply is done. Old output is removed. Never throws.
 */
export async function pickUpReplies(deps: PickUpRepliesDeps): Promise<PickedUpChat[]> {
  const results: PickedUpChat[] = [];
  let folders: ChatFolder[] = [];
  try {
    folders = listChatFolders(deps.root ?? drivesRoot());
  } catch (err) {
    log.error(`[driven-session] cannot list the chats' folders: ${getLoggableErrorSummary(err)}`);
  }
  for (const folder of folders) {
    const { localId } = folder;
    try {
      const picked = await pickUp(folder, deps);
      if (picked) results.push({ localId, ...picked });
    } catch (err) {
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
  return results;
}

/**
 * Null until the start of the server has loaded the chats: before that every chat would look
 * unknown. Then whether that list was complete, so that an unknown chat's files may be removed.
 */
let loaded: { mayForget: boolean } | null = null;

export function chatsAreLoaded(mayForget: boolean): void {
  loaded = { mayForget };
}

export function loadedChats(): typeof loaded {
  return loaded;
}

let lastReport = "";
/** Folders whose process is being ended, so that the next look starts no second follower. */
const ending = new Set<string>();

async function pickUp(
  folder: ChatFolder,
  deps: PickUpRepliesDeps
): Promise<Omit<PickedUpChat, "localId"> | null> {
  const now = deps.now ?? Date.now();
  folder.removeDrafts(now);
  if (deps.look?.(folder.localId)) {
    folder.removeReplies(KEEP_REPLY_MS, now);
    return null;
  }
  const last = folder.current();
  const running = last !== null && last.ended() === null;
  if (!running && folder.waiting().length === 0) {
    folder.removeReplies(KEEP_REPLY_MS, now);
    return null;
  }

  if (deps.chats.includes(folder.localId)) {
    const opened = await raceAgainstTimeout(
      deps.resume(folder.localId),
      deps.resumeTimeoutMs ?? RESUME_TIMEOUT_MS
    ).catch((err: unknown) => ({
      timedOut: false as const,
      value: { outcome: String(getLoggableErrorSummary(err)) },
    }));
    const outcome = opened.timedOut ? "timed out" : opened.value.outcome;
    if (outcome === "resumed") return { result: "opened" };
    if (outcome === "locked") return { result: "locked" };
    if (running) endWhenDone(folder, deps.timing);
    return { result: "failed", reason: outcome };
  }

  const process = running ? last.process() : null;
  if (process && (await isSameProcess(process))) {
    endWhenDone(folder, deps.timing);
    return { result: "ending" };
  }
  // Another Cockpit's database may know the chat, so its files stay as long as any other's.
  if (!deps.mayForget || now - folder.lastChange() < KEEP_REPLY_MS) return null;
  folder.removeAll();
  return { result: "removed" };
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
 * The chat that already has this conversation. Between replies no process holds it, so nothing else
 * would stop a second one from being attached.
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

/** Whether a reply of this chat is not over, as far as its folder can say. */
export function hasOpenReply(localId: string, root?: string): boolean {
  try {
    return new ChatFolder(localId, root).current()?.ended() === null;
  } catch (err) {
    log.error(
      `[driven-session] cannot read the folder of ${localId}: ${getLoggableErrorSummary(err)}`
    );
    return true;
  }
}
