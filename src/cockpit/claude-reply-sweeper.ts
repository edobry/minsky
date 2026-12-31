/**
 * The one periodic look at the folders of chats with a process per reply (mt#7117). A chat between
 * replies does not look by itself, so this is what
 *
 * - removes files when their time is over, also in a Cockpit that runs for weeks,
 * - takes the chats over from a Cockpit that has ended, with their replies and messages,
 * - tries a chat again that could not be opened.
 *
 * It reads the folders of chats that had a reply in the last 24 hours, and of those with unfinished
 * work. Without such chats a tick is one attempt to list a folder that does not exist.
 */
import {
  areChatsLoaded,
  pickUpReplies,
  type PickedUpReplies,
  type PickUpRepliesDeps,
} from "./claude-reply-boot";
import { drivenSessionRegistry, type DrivenSessionRegistry } from "./driven-session-host";
import { replyChatDeps } from "./driven-session-launch";
import { createIntervalSweeper, type SweepTickResult } from "./sweepers";

/** One timer serves all chats. */
export const REPLY_SWEEP_INTERVAL_MS = 30_000;

export async function sweepReplies(
  deps: Partial<PickUpRepliesDeps> & { registry?: DrivenSessionRegistry } = {}
): Promise<PickedUpReplies> {
  if (!areChatsLoaded()) return { ok: false, chats: [] };
  const { registry = drivenSessionRegistry, ...own } = deps;
  return pickUpReplies({ ...replyChatDeps(registry), ...own });
}

export function startClaudeReplySweeper(): () => void {
  return createIntervalSweeper({
    name: "claude replies",
    intervalMs: REPLY_SWEEP_INTERVAL_MS,
    tick: async (): Promise<SweepTickResult> => ({ ok: (await sweepReplies()).ok }),
  });
}
