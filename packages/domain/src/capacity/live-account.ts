/**
 * Verified identity for a live collected account (mt#5587).
 *
 * The collector's snapshot names the account by its lowercase native id. Routing eligibility
 * needs the verifier-issued proof instead (`verifyClaudeAccount` / `verifyCodexAccount`), which
 * cannot be asserted by a label. `verifyLiveAccount` rebuilds that proof from the same local
 * evidence the collector read and accepts it only when it names the SAME native account as the
 * snapshot, so a client that signed in elsewhere between the two reads yields no proof.
 *
 * Reads: the owner-only reference key in the private state directory, and the signed-in client's
 * own config or session header. Nothing is written and no identifier is returned or logged.
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { resolveClaudeJsonPath } from "../mcp/claude-code-paths";
import type { CapacityCollectRequest, ClaudeConfigSubset } from "./collector";
import {
  DEFAULT_DEADLINE_MS,
  defaultCapacityStateDir,
  nodeLocalFs,
  readCapacityKey,
  type LiveCollectOptions,
} from "./live";
import { createClaudeConfigReader, createCodexSessionReader } from "./local-sources";
import { verifyClaudeAccount, verifyCodexAccount, type VerifiedAccount } from "./subscriptions";

export interface LiveAccountDeps {
  readonly readKey: () => Promise<Uint8Array>;
  readonly readClaudeConfig: (signal: AbortSignal) => Promise<ClaudeConfigSubset>;
  readonly readCodexMeta: (sessionId: string, signal: AbortSignal) => Promise<string>;
  readonly deadlineMs: number;
}

export function liveAccountDeps(options: LiveCollectOptions = {}): LiveAccountDeps {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const codexHome = env.CODEX_HOME?.trim() ? env.CODEX_HOME : join(home, ".codex");
  const claude = createClaudeConfigReader({
    configPath: resolveClaudeJsonPath(env, home),
    fs: nodeLocalFs,
  });
  const codex = createCodexSessionReader({
    sessionsRoot: join(codexHome, "sessions"),
    fs: nodeLocalFs,
  });
  return {
    readKey: () => readCapacityKey(options.stateDir ?? defaultCapacityStateDir(home)),
    readClaudeConfig: (signal) => claude.read(signal),
    readCodexMeta: (sessionId, signal) => codex.readMetaLine(sessionId, signal),
    deadlineMs: options.deadlineMs ?? DEFAULT_DEADLINE_MS,
  };
}

/** The proof for the snapshot's own account, or null when it cannot be established. */
export async function verifyLiveAccount(
  request: CapacityCollectRequest,
  snapshotAccountRef: string,
  deps: LiveAccountDeps
): Promise<VerifiedAccount | null> {
  const signal = AbortSignal.timeout(deps.deadlineMs);
  try {
    const key = await deps.readKey();
    const verified =
      request.provider === "openai"
        ? verifyCodexAccount(
            await deps.readCodexMeta(request.sessionId, signal),
            request.sessionId,
            key
          )
        : verifyClaudeAccount(await deps.readClaudeConfig(signal), key);
    return verified.matches(snapshotAccountRef.toLowerCase()) ? verified : null;
  } catch {
    // intentional-swallow: any failure means identity is unproven; error text can carry paths
    return null;
  }
}
