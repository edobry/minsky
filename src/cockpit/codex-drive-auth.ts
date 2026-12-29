import type { ClientSideConnection } from "@agentclientprotocol/sdk";
import { liveAccountDeps, verifyLiveAccount } from "@minsky/domain/capacity/live-account";
import { localAccount } from "../commands/ops/codex-identity";
import { API_PROVIDER } from "./codex-drive-launch";
import type { DriverAuthMode } from "./driver-transport";

export type ReadCodexAccount = (prior: string | null) => Promise<string | null>;

export const readDriveAccount: ReadCodexAccount = async (prior) => {
  const account = await localAccount();
  if (!account || !prior) return account;
  const matches = await verifyLiveAccount(
    { provider: "openai", sessionId: prior },
    account,
    liveAccountDeps()
  );
  return matches ? account : null;
};

/** Verify the running adapter. Calling authenticate would start a new login, possibly replacing
 * the user's stored sign-in. No account values or RPC diagnostics may reach the drive event log. */
export function codexAuthCheck(
  mode: DriverAuthMode,
  prior: string | null,
  readAccount: ReadCodexAccount
): (connection: ClientSideConnection) => Promise<void> {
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
        if (status.type !== "chat-gpt") throw error;
        const account = await readAccount(bound ? null : prior);
        if (!account || (bound && account !== bound)) throw error;
        bound = account;
      }
    } catch {
      // Sanitize all errors at the provider boundary.
      throw error;
    }
  };
}
