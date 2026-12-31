import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { lstatSync, realpathSync } from "node:fs";
import type { ClientSideConnection } from "@agentclientprotocol/sdk";
import { liveAccountDeps, verifyLiveAccount } from "@minsky/domain/capacity/live-account";
import {
  readLocalSignIn,
  type LocalSignIn,
  type SignInRefusal,
} from "../commands/ops/codex-identity";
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

/** Fixed text for the operator. No account value or file content goes in. */
class SignInError extends Error {}
const SIGN_IN_FAULTS: Record<SignInRefusal | "writing" | "changed" | "owner" | "mode", string> = {
  missing:
    "Codex has no file-based ChatGPT sign-in for the Cockpit service. Run codex login with the file credential store, then retry.",
  unsafe:
    "The ChatGPT sign-in of Codex is not private to the Cockpit service account. That account must own the Codex folder, and auth.json must be a regular file of its own with chmod 600. Correct this, then retry.",
  config:
    "The Codex config.toml does not fit this ChatGPT sign-in. It is damaged, other accounts can write to it, or it selects another credential store, login method or workspace. Correct it, then retry.",
  login:
    "The saved ChatGPT sign-in does not confirm the login that Codex uses, or its workspace. Check codex login status, sign in again if needed, then retry.",
  writing: "The ChatGPT sign-in of Codex was being written and could not be read. Retry.",
  changed:
    "The ChatGPT sign-in is not the one this drive started with. Sign in to the original account, then reload the page.",
  owner:
    "This conversation does not belong to the ChatGPT account that is signed in, or its saved owner cannot be read. Sign in to the original account, then retry.",
  mode: "Codex is not signed in with ChatGPT. Check codex login status, then retry.",
};

/** Returns the account that owns the drive. Throws a {@link SignInError} that names a known fault. */
export type ReadCodexAccount = (prior: string | null, email: string) => Promise<string | null>;

/**
 * Give the child and every later check one canonical Codex home. Returns why that is not possible,
 * or null. Rejects traversal before join() can collapse a link followed by "..", and never follows
 * a link at the root. A missing folder is left to the sign-in check.
 */
export function bindCodexHome(env: NodeJS.ProcessEnv): string | null {
  const base = env.CODEX_HOME ?? env.HOME ?? homedir();
  if (!isAbsolute(base) || base.trim() !== base || base.split(sep).includes(".."))
    return "Check the Cockpit service CODEX_HOME, or its HOME. Use an absolute path without parent traversal or outer spaces, then retry.";
  const root = env.CODEX_HOME ?? join(base, ".codex");
  try {
    const stat = lstatSync(root, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory())
      return "The Codex folder is a symlink or not a folder. Set the Cockpit service CODEX_HOME to the real folder, then retry.";
    env.CODEX_HOME = stat ? realpathSync(root) : root;
    return null;
  } catch {
    // intentional-swallow: a checked refusal replaces private filesystem diagnostics.
    return "The Cockpit service cannot read the Codex folder. Check its access rights, then retry.";
  }
}

function bindLocalAccount(env: NodeJS.ProcessEnv): ReadCodexAccount {
  const root = env.CODEX_HOME ?? join(env.HOME ?? homedir(), ".codex");
  // authentication/status identifies a login, not the workspace within that login. Read the
  // workspace before spawn, so a sign-in replaced later cannot supply a different owner.
  const atSpawn = signInAtSpawn(() => readLocalSignIn(root));
  const current = async (email: string): Promise<string> => {
    let signIn = readLocalSignIn(root, email);
    for (let tries = 1; signIn === "unreadable" && tries < SIGN_IN_READS; tries++) {
      await new Promise((resolve) => setTimeout(resolve, SIGN_IN_READ_PAUSE_MS));
      signIn = readLocalSignIn(root, email);
    }
    if (signIn === "unreadable") throw new SignInError(SIGN_IN_FAULTS.writing);
    if ("refused" in signIn) throw new SignInError(SIGN_IN_FAULTS[signIn.refused]);
    if (typeof atSpawn === "string" || "refused" in atSpawn || atSpawn.account !== signIn.account)
      throw new SignInError(SIGN_IN_FAULTS.changed);
    return signIn.account;
  };
  return async (prior, email) => {
    const account = await current(email);
    if (!prior) return account;
    const matches = await verifyLiveAccount(
      { provider: "openai", sessionId: prior },
      account,
      liveAccountDeps({ env })
    );
    if (!matches) throw new SignInError(SIGN_IN_FAULTS.owner);
    return current(email);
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
        if (status.type !== "chat-gpt" || typeof status.email !== "string" || !status.email.trim())
          throw new SignInError(SIGN_IN_FAULTS.mode);
        const account = await readAccount?.(bound ? null : prior, status.email);
        if (!account) throw error;
        if (bound && account !== bound) throw new SignInError(SIGN_IN_FAULTS.changed);
        bound = account;
      }
    } catch (cause) {
      // Sanitize all errors at the provider boundary. Only our own fixed texts pass.
      throw cause instanceof SignInError ? cause : error;
    }
  };
}
