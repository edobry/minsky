/** Shared passive evidence for the private service tick and the supervisor's local read. */
import { homedir } from "node:os";
import { join } from "node:path";
import { nodeLocalFs, DEFAULT_DEADLINE_MS } from "@minsky/domain/capacity/live";
import { createCodexSessionReader } from "@minsky/domain/capacity/local-sources";
import { withRecentHistory } from "@minsky/domain/capacity/recent-history";
import { readResetHistory } from "@minsky/domain/capacity/reset-history";

async function readNativeEvent(id: string, rateLimitAt: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const home = process.env.CODEX_HOME?.trim() ? process.env.CODEX_HOME : join(homedir(), ".codex");
  const reader = createCodexSessionReader({
    sessionsRoot: join(home, "sessions"),
    fs: nodeLocalFs,
    rateLimitAt,
  });
  const meta = await reader.readMetaLine(id, signal);
  const line = await reader.readLatestRateLimitLine(id, signal);
  return { meta, line };
}

export function readLocalResetHistory(
  key: string,
  now: () => number,
  interval?: Parameters<typeof readResetHistory>[4]
) {
  return withRecentHistory((sql) => {
    // All selected native batches share one timeout, even with a comparison.
    const signal = AbortSignal.timeout(DEFAULT_DEADLINE_MS);
    return readResetHistory(sql, key, now(), (id, at) => readNativeEvent(id, at, signal), interval);
  });
}
