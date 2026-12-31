import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { lstatSync, realpathSync } from "node:fs";
import type { ClientSideConnection } from "@agentclientprotocol/sdk";
import { liveAccountDeps, verifyLiveAccount } from "@minsky/domain/capacity/live-account";
import { readLocalSignIn, type LocalSignIn } from "../commands/ops/codex-identity";
import { API_PROVIDER } from "./codex-drive-launch";
import type { DriverAuthMode } from "./driver-transport";

// Codex truncates auth.json before it writes a renewed token. Look again over half a second.
const SIGN_IN_READS = 6;
const SIGN_IN_READ_PAUSE_MS = 100;
// The launch is synchronous, so its looks are shorter: 50 ms in all, and only during a write.
const SPAWN_READ_PAUSE_MS = 10;

/** The sign-in just before the child starts. Every later check compares with it. */
export function signInAtSpawn(
  read: () => LocalSignIn,
  pause: () => void = () => Bun.sleepSync(SPAWN_READ_PAUSE_MS)
): LocalSignIn {
  let signIn = read();
  for (let tries = 1; signIn === "unreadable" && tries < SIGN_IN_READS; tries++) {
    pause();
    signIn = read();
  }
  return signIn;
}

export type ReadCodexAccount = (prior: string | null, email: string) => Promise<string | null>;

/** Reject ambiguous traversal before join() can collapse a link followed by "..".
 * A missing login still fails closed in readLocalSignIn. Never follow an auth-root symlink. */
export function bindCodexHome(env: NodeJS.ProcessEnv): boolean {
  const base = env.CODEX_HOME ?? env.HOME ?? homedir();
  if (!isAbsolute(base) || base.trim() !== base || base.split(sep).includes("..")) return false;
  const root = env.CODEX_HOME ?? join(base, ".codex");
  try {
    const stat = lstatSync(root, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) return false;
    env.CODEX_HOME = stat ? realpathSync(root) : root;
    return true;
  } catch {
    // intentional-swallow: a checked refusal replaces private filesystem diagnostics.
    return false;
  }
}

function bindLocalAccount(env: NodeJS.ProcessEnv): ReadCodexAccount {
  const root = env.CODEX_HOME ?? join(env.HOME ?? homedir(), ".codex");
  // authentication/status identifies a login, not the workspace within that login. Read the
  // workspace before spawn, so a sign-in replaced later cannot supply a different owner.
  const atSpawn = signInAtSpawn(() => readLocalSignIn(root));
  const current = async (email: string): Promise<string | null> => {
    let signIn = readLocalSignIn(root, email);
    for (let tries = 1; signIn === "unreadable" && tries < SIGN_IN_READS; tries++) {
      await new Promise((resolve) => setTimeout(resolve, SIGN_IN_READ_PAUSE_MS));
      signIn = readLocalSignIn(root, email);
    }
    return typeof signIn === "string" ||
      typeof atSpawn === "string" ||
      signIn.account !== atSpawn.account
      ? null
      : signIn.account;
  };
  return async (prior, email) => {
    const account = await current(email);
    if (!account || !prior) return account;
    const matches = await verifyLiveAccount(
      { provider: "openai", sessionId: prior },
      account,
      liveAccountDeps({ env })
    );
    return matches ? current(email) : null;
  };
}

/** Verify the running adapter. Calling authenticate would start a new login, possibly replacing
 * the user's stored sign-in. No account values or RPC diagnostics may reach the drive event log. */
export function codexAuthCheck(
  mode: DriverAuthMode,
  prior: string | null,
  env: NodeJS.ProcessEnv,
  reader?: ReadCodexAccount
): (connection: ClientSideConnection) => Promise<void> {
  const readAccount = mode === "subscription" ? (reader ?? bindLocalAccount(env)) : undefined;
  let bound: string | null = null;
  return async (connection) => {
    const subscription = mode === "subscription";
    const error = new Error(
      subscription
        ? "Cannot verify this drive's ChatGPT subscription. Check codex login status and the original account, then retry."
        : "Cannot verify Codex API mode. Check the configured OpenAI key and the Codex billing route, then retry."
    );
    try {
      const status = await connection.extMethod("authentication/status", {});
      if (!subscription) {
        if (status.type !== "gateway" || status.name !== API_PROVIDER) throw error;
      } else {
        if (
          status.type !== "chat-gpt" ||
          typeof status.email !== "string" ||
          !status.email.trim() ||
          !readAccount
        )
          throw error;
        const account = await readAccount(bound ? null : prior, status.email);
        if (!account || (bound && account !== bound)) throw error;
        bound = account;
      }
    } catch {
      // Sanitize all errors at the provider boundary.
      throw error;
    }
  };
}
