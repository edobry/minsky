/**
 * The one periodic look at the folders of chats with a process per reply (mt#7117). A chat between
 * replies does not look by itself, so this is what
 *
 * - removes files when their time is over, also in a Cockpit that runs for weeks,
 * - shows a reply that another Cockpit ran,
 * - picks up a reply or a message whose Cockpit ended while this one ran on.
 *
 * It reads the folders of chats that had a reply in the last 24 hours, and of those with unfinished
 * work. Without such chats a tick is one attempt to list a folder that does not exist.
 */
import {
  areChatsLoaded,
  pickUpReplies,
  type PickedUpChat,
  type PickUpRepliesDeps,
} from "./claude-reply-boot";
import { drivenSessionRegistry, type DrivenSessionRegistry } from "./driven-session-host";
import { replyChatDeps } from "./driven-session-launch";
import { createIntervalSweeper, type SweepTickResult } from "./sweepers";

/** A reply of another Cockpit shows up this late at most. One timer serves all chats. */
export const REPLY_SWEEP_INTERVAL_MS = 30_000;

export async function sweepReplies(
  deps: Partial<PickUpRepliesDeps> & { registry?: DrivenSessionRegistry } = {}
): Promise<PickedUpChat[]> {
  if (!areChatsLoaded()) return [];
  const { registry = drivenSessionRegistry, ...own } = deps;
  return pickUpReplies({ ...replyChatDeps(registry), ...own });
}

export function startClaudeReplySweeper(): () => void {
  return createIntervalSweeper({
    name: "claude replies",
    intervalMs: REPLY_SWEEP_INTERVAL_MS,
    tick: async (): Promise<SweepTickResult> => {
      const results = await sweepReplies();
      return { ok: results.every(({ result }) => result !== "failed") };
    },
  });
}
