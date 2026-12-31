/**
 * The one periodic look at the folders of chats with a process per reply (mt#7117). A chat between
 * replies does not look by itself, so this is what
 *
 * - removes files when their time is over, also in a Cockpit that runs for weeks,
 * - shows a reply that another Cockpit ran,
 * - picks up a reply or a message whose Cockpit ended while this one ran on.
 *
 * Without such chats a tick is one attempt to list a folder that does not exist.
 */
import { loadedChats, pickUpReplies, type PickedUpChat } from "./claude-reply-boot";
import { ReplyDriver } from "./claude-reply-driver";
import {
  drivenSessionRegistry,
  hasLiveSessionDriver,
  type DrivenSessionRegistry,
} from "./driven-session-host";
import { orchestrateDrivenSessionResume } from "./driven-session-launch";
import { TRANSPORT_ID_CLAUDE_PER_REPLY } from "./driver-transport";
import { createIntervalSweeper, type SweepTickResult } from "./sweepers";

/** A reply of another Cockpit shows up this late at most. One timer serves all chats. */
export const REPLY_SWEEP_INTERVAL_MS = 30_000;

export interface ReplySweepDeps {
  registry?: DrivenSessionRegistry;
  root?: string;
  now?: number;
  resume?: (localId: string) => Promise<{ outcome: string }>;
}

export async function sweepReplies(deps: ReplySweepDeps = {}): Promise<PickedUpChat[]> {
  const loaded = loadedChats();
  if (!loaded) return [];
  const registry = deps.registry ?? drivenSessionRegistry;
  const chats = registry
    .list()
    .filter((record) => record.transportId === TRANSPORT_ID_CLAUDE_PER_REPLY);
  const open = new Map(
    chats.filter(hasLiveSessionDriver).map((record) => [record.localId, record.proc])
  );
  return pickUpReplies({
    chats: chats.map((record) => record.localId),
    mayForget: loaded.mayForget,
    look: (localId) => {
      const driver = open.get(localId);
      if (!(driver instanceof ReplyDriver)) return false;
      driver.look();
      return true;
    },
    resume: deps.resume ?? ((localId) => orchestrateDrivenSessionResume(localId, { registry })),
    root: deps.root,
    now: deps.now,
  });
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
