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
  return judgeScopes(reply.scopes);
}

/** Tailscale's names for scopes. Any other text in a reply is not repeated. */
const SCOPE_NAME = /^[a-z_]+(:[a-z_]+)*$/;
/** The scope that includes every other. */
const EVERYTHING = "all";

/** The client must have the one scope and no other: more would put more at risk than its job needs. */
function judgeScopes(scopes: string[] | null): CredentialCheckResult {
  const accepted = "client secret accepted";
  if (scopes === null) {
    const detail = `${accepted}; Tailscale did not name its scopes, so they are not checked`;
    return { ok: true, detail, status: "accepted, scopes unknown" };
  }
  const others = scopes
    .filter((scope) => scope !== REQUIRED_SCOPE)
    .map((scope) => (SCOPE_NAME.test(scope) ? scope : "(an unreadable name)"))
    .join(", ");
  if (!scopes.includes(REQUIRED_SCOPE) && !scopes.includes(EVERYTHING)) {
    return {
      ok: true,
      scopeGap: true,
      detail:
        "the client works but lacks the auth_keys scope, so it cannot create worker keys; " +
        `its scopes: ${others || "none"}`,
      status: "auth_keys scope missing",
    };
  }
  if (others) {
    return {
      ok: true,
      scopeGap: true,
      detail: `the client works but may do more than auth_keys: ${others}; it should have that scope only`,
      status: "more scopes than auth_keys",
    };
  }
  return { ok: true, detail: accepted, status: accepted };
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
