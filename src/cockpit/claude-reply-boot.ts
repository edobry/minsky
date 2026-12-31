/**
 * What a starting Cockpit does about replies that ran on without it (mt#7117).
 *
 * The saved row of a chat is written beside the chat's work and can be behind it. The chat's own
 * folder is written first, so where the two differ the folder is right.
 */
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "@minsky/domain/schemas/error";
import {
  ChatFolder,
  drivesRoot,
  KEEP_REPLY_MS,
  listChatFolders,
  type ReplyFiles,
} from "./claude-reply-folder";
import { ReplyDriver } from "./claude-reply-driver";
import { TRANSPORT_ID_CLAUDE_PER_REPLY } from "./driver-transport";

interface ChatRow {
  localId: string;
  transportId: string;
  harnessSessionId: string | null;
}

/** The row with the conversation its folder names, for a Cockpit that died before it saved that. */
export function withKnownConversation<T extends ChatRow>(row: T, root?: string): T {
  if (row.transportId !== TRANSPORT_ID_CLAUDE_PER_REPLY || row.harnessSessionId !== null)
    return row;
  const chat = new ChatFolder(row.localId, root).chat();
  return chat ? { ...row, harnessSessionId: chat.conversationId } : row;
}

/** A reply that is not over, or a message that still waits for one. */
function hasUnfinishedWork(folder: ChatFolder): boolean {
  const last = folder.current();
  return (last !== null && last.ended() === null) || folder.waiting().length > 0;
}

export interface PickUpRepliesDeps {
  /** Ids of the chats that can be opened again. */
  chats: readonly string[];
  /** Open a chat, which follows its running reply. */
  resume: (localId: string) => Promise<unknown>;
  root?: string;
  now?: number;
}

/**
 * Open every chat with unfinished work, without waiting for its page: a reply that ended meanwhile
 * has left an idle process, and a message may be waiting. For a reply whose chat is not known here,
 * only the process is ended when it is done. Old output is removed.
 */
export async function pickUpReplies(deps: PickUpRepliesDeps): Promise<void> {
  const known = new Set(deps.chats);
  for (const folder of listChatFolders(deps.root ?? drivesRoot())) {
    try {
      if (!hasUnfinishedWork(folder)) {
        folder.removeReplies(KEEP_REPLY_MS, deps.now);
        continue;
      }
      if (known.has(folder.localId)) {
        await deps.resume(folder.localId);
        continue;
      }
      const running = folder.current();
      if (running && running.ended() === null) endWhenDone(folder, running);
    } catch (err) {
      log.error(
        `[driven-session] could not pick up the reply of ${folder.localId}: ${getLoggableErrorSummary(err)}`
      );
    }
  }
}

function endWhenDone(folder: ChatFolder, running: ReplyFiles): void {
  log.warn(
    `[driven-session] reply ${running.n} of ${folder.localId} belongs to no saved chat; its process is ended when it is done`
  );
  const never = () => {
    throw new Error("This reply is only followed to its end");
  };
  new ReplyDriver({
    folder,
    conversationId: folder.chat()?.conversationId ?? "",
    command: never,
    conversationHas: () => true,
    endOnly: true,
  }).attach(() => undefined);
}

/**
 * The chat that already has this conversation. Between replies no process holds it, so nothing else
 * would stop a second one from being attached.
 */
export function chatOfConversation(conversationId: string, root?: string): string | null {
  return (
    listChatFolders(root ?? drivesRoot()).find(
      (folder) => folder.chat()?.conversationId === conversationId
    )?.localId ?? null
  );
}
