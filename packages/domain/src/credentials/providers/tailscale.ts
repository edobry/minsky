/**
 * Tailscale OAuth client secret provider.
 *
 * Minsky creates one-time keys for cloud workers with it. The check asks for an
 * access token, which creates nothing on the Tailnet.
 */
import { requestAccessToken } from "../../tailscale/worker-keys";
import { httpFailure, unanswered, unreadable } from "../check-results";
import type { CredentialCheckResult, CredentialProvider } from "../types";

const REQUIRED_SCOPE = "auth_keys";

async function checkClientSecret(token: string): Promise<CredentialCheckResult> {
  const reply = await requestAccessToken(token, (url, init) => fetch(url, init));
  if (!reply.ok) {
    switch (reply.reason) {
      case "status":
        if (reply.status !== 401) return httpFailure(reply.status);
        return {
          ok: false,
          detail: "401 Unauthorized — client secret invalid or revoked",
          unauthorized: true,
        };
      case "no-token":
        return { ok: false, detail: "unexpected response shape — no access token" };
      case "unreadable":
        return unreadable(reply.error);
      case "unanswered":
        return unanswered(reply.error);
    }
  }
  if (reply.scopes !== null && !reply.scopes.includes(REQUIRED_SCOPE)) {
    return {
      ok: true,
      scopeGap: true,
      detail: "the client works but lacks the auth_keys scope, so it cannot create worker keys",
      status: "auth_keys scope missing",
    };
  }
  return { ok: true, detail: "client secret accepted", status: "client secret accepted" };
}

export const tailscaleProvider: CredentialProvider = {
  id: "tailscale",
  displayName: "Tailscale",
  configPath: "tailscale.oauthClientSecret",
  acquireUrl: "https://login.tailscale.com/admin/settings/trust-credentials",
  scopeGuidance:
    "Client secret (`tskey-client-`) of an OAuth client with only the Auth Keys: Write scope " +
    "(`auth_keys`) and only the tag of the cloud workers. Used to create one-time worker keys.",
  validate: checkClientSecret,
  test: checkClientSecret,
};
