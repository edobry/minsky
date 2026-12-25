/**
 * When a conversation was last condensed (mt#6159): what it was shown before
 * that is gone from its context, so the rules come again.
 *
 * The call to a file tool does not say so, but the repository records it. Claude
 * Code runs the SessionStart hook with `source: "compact"` after it condensed a
 * conversation, and that hook writes `conversation-by-pid/<pid>.json` with the
 * conversation's id, the source and the time (`@minsky/shared/conversation-pid-map`,
 * `.minsky/hooks/session-start.ts`). Those small local files are read here, at
 * most once per five seconds. No database is involved.
 *
 * What this record does not show:
 * - It holds the latest SessionStart of one Claude Code process. A condensing is
 *   seen until that process resumes or clears to something else, or ends.
 * - Whether the hook also runs when a worker's own context is condensed is not
 *   known. If it does not, the time limit in `scoped-rule-delivery.ts` covers it.
 * - A client without this hook (Codex, a chat started in another project).
 *
 * The other record of compactions, `conversation_run_state.last_compaction_at`
 * (PreCompact and PostCompact hooks), is in the database and is not read: a
 * file tool must not wait for a database.
 *
 * Nothing here throws: an unreadable folder means "nothing known".
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { getConversationPidMapDir } from "@minsky/shared/conversation-pid-map";
import { readTextFileSync } from "@minsky/shared/fs";

/** The SessionStart `source` Claude Code sends after it condensed a conversation. */
const CONDENSED_SOURCE = "compact";
/** The folder is read at most this often, whatever the number of file tool calls. */
const SCAN_INTERVAL_MS = 5_000;

export interface RenewalIo {
  list(dir: string): string[];
  read(path: string): string;
}

const realRenewalIo: RenewalIo = {
  list: (dir) => readdirSync(dir),
  read: (path) => readTextFileSync(path),
};

export interface RenewalSignalDeps {
  pidMapDir: string;
  now: () => number;
  io: RenewalIo;
}

/** Milliseconds since the epoch of a conversation's last condensing; 0 when none is known. */
export type RenewedAt = (conversationId: string) => number;

function scan(io: RenewalIo, dir: string): Map<string, number> {
  const found = new Map<string, number>();
  let names: string[] = [];
  try {
    names = io.list(dir).filter((name) => name.endsWith(".json"));
  } catch {
    // intentional-swallow: no such folder yet means no hook has recorded anything
  }
  for (const name of names) {
    try {
      const parsed: unknown = JSON.parse(io.read(join(dir, name)));
      if (parsed === null || typeof parsed !== "object") continue;
      const { conversationId, source, updatedAt } = parsed as Record<string, unknown>;
      if (source !== CONDENSED_SOURCE || typeof conversationId !== "string") continue;
      const at = Date.parse(String(updatedAt));
      const id = conversationId.toLowerCase();
      if (Number.isFinite(at) && at > (found.get(id) ?? 0)) found.set(id, at);
    } catch {
      // intentional-swallow: a file being rewritten by its hook; read again at the next scan
    }
  }
  return found;
}

export function createRenewalSignals(deps: Partial<RenewalSignalDeps> = {}): RenewedAt {
  const now = deps.now ?? Date.now;
  const io = deps.io ?? realRenewalIo;
  let scannedAt = Number.NEGATIVE_INFINITY;
  let condensed = new Map<string, number>();

  return (conversationId) => {
    try {
      if (now() - scannedAt >= SCAN_INTERVAL_MS) {
        condensed = scan(io, deps.pidMapDir ?? getConversationPidMapDir());
        scannedAt = now();
      }
      return condensed.get(conversationId.toLowerCase()) ?? 0;
    } catch {
      // intentional-swallow: a rule is an addition; without a signal the time limit applies
      return 0;
    }
  };
}
