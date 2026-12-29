/**
 * One-time Tailnet keys for cloud workers, through Tailscale's API.
 *
 * The client secret, the access token and the key are secrets. They are in no
 * error here, and neither is anything that Tailscale or the network said: a
 * reply or an error message can repeat what was sent.
 */

const API = "https://api.tailscale.com/api/v2";
const REPLY_LIMIT_MS = 10_000;

/**
 * Tailscale takes the client from the secret and ignores the id. Its own client
 * sends a placeholder too (`feature/oauthkey/oauthkey.go` in tailscale/tailscale).
 */
const IGNORED_CLIENT_ID = "minsky";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type ApiFailure =
  | { ok: false; reason: "unanswered" | "unreadable"; error: unknown }
  | { ok: false; reason: "status"; status: number };

export type AccessTokenReply =
  | {
      ok: true;
      accessToken: string;
      /** Null when the reply names none. */ scopes: string[] | null;
    }
  | ApiFailure
  | { ok: false; reason: "no-token" };

/** One request. A redirect is a failure, so no secret follows it to another address. */
async function call(
  fetch: FetchLike,
  path: string,
  init: RequestInit
): Promise<{ ok: true; response: Response } | ApiFailure> {
  let response: Response;
  try {
    response = await fetch(`${API}${path}`, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(REPLY_LIMIT_MS),
    });
  } catch (error) {
    return { ok: false, reason: "unanswered", error };
  }
  if (!response.ok) return { ok: false, reason: "status", status: response.status };
  return { ok: true, response };
}

async function callForJson(
  fetch: FetchLike,
  path: string,
  init: RequestInit
): Promise<{ ok: true; body: unknown } | ApiFailure> {
  const reply = await call(fetch, path, init);
  if (!reply.ok) return reply;
  try {
    return { ok: true, body: await reply.response.json() };
  } catch (error) {
    return { ok: false, reason: "unreadable", error };
  }
}

/** Exchange the client secret for an access token, which Tailscale lets live for one hour. */
export async function requestAccessToken(
  clientSecret: string,
  fetch: FetchLike
): Promise<AccessTokenReply> {
  const reply = await callForJson(fetch, "/oauth/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: IGNORED_CLIENT_ID,
      client_secret: clientSecret,
    }),
  });
  if (!reply.ok) return reply;
  const body = reply.body as { access_token?: unknown; scope?: unknown } | null;
  const accessToken = body?.access_token;
  if (typeof accessToken !== "string" || accessToken === "")
    return { ok: false, reason: "no-token" };
  const scopes = typeof body?.scope === "string" ? body.scope.split(/\s+/).filter(Boolean) : null;
  return { ok: true, accessToken, scopes };
}
