import { homedir } from "node:os";
import { join } from "node:path";
import type { ClientSideConnection } from "@agentclientprotocol/sdk";
import { liveAccountDeps, verifyLiveAccount } from "@minsky/domain/capacity/live-account";
import { localAccount, signInStamp } from "../commands/ops/codex-identity";
import { API_PROVIDER } from "./codex-drive-launch";
import type { DriverAuthMode } from "./driver-transport";

export type ReadCodexAccount = (prior: string | null, email: string) => Promise<string | null>;

function bindLocalAccount(env: NodeJS.ProcessEnv): ReadCodexAccount {
  const root = env.CODEX_HOME ?? join(env.HOME ?? homedir(), ".codex");
  // authentication/status identifies a login, not the workspace within that login.
  // Stamp the native files before spawn so a replacement cannot supply a different owner.
  const stamp = signInStamp(root);
  return async (prior, email) => {
    const account = await localAccount({ root, stamp, email });
    if (!account || !prior) return account;
    const matches = await verifyLiveAccount(
      { provider: "openai", sessionId: prior },
      account,
      liveAccountDeps({ env })
    );
    return matches && signInStamp(root) === stamp ? account : null;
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
