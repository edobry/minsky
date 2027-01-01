/**
 * One-time Tailnet keys for cloud workers, through Tailscale's API.
 *
 * The client secret, the access token and the key are secrets. They are in no
 * error here, and neither is anything that Tailscale or the network said: a
 * reply or an error message can repeat what was sent.
 */

import type { TailscaleConfig } from "../configuration/schemas/tailscale";

const API = "https://api.tailscale.com/api/v2";
const REPLY_LIMIT_MS = 10_000;
/** `-` is the Tailnet that the credential belongs to. */
const KEYS_PATH = "/tailnet/-/keys";
const KEY_DESCRIPTION = "Minsky cloud worker";
const KEYS_PAGE = "the Keys page of Tailscale's console";
export const WORKER_KEY_SECONDS = 900;
/** `created` and `expires` can be rounded to whole seconds in different directions. */
const ROUNDING_MS = 1000;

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

export type WorkerKeyStep = "secret" | "token" | "create" | "check" | "delete";

/** A created key that is still valid at Tailscale. Neither field is secret. */
export interface LeftoverKey {
  id: string;
  /** ISO time, or null when Tailscale's reply had none that can be read. */
  expiresAt: string | null;
}

export class WorkerKeyError extends Error {
  /** Set when a key was created and could not be deleted. */
  readonly leftover?: LeftoverKey;
  /** A key may be valid at Tailscale. Without `leftover` nothing more is known about it. */
  readonly keyMayExist: boolean;

  constructor(
    readonly step: WorkerKeyStep,
    message: string,
    { leftover, keyMayExist }: { leftover?: LeftoverKey; keyMayExist?: boolean } = {}
  ) {
    super(message);
    this.name = "WorkerKeyError";
    this.leftover = leftover;
    this.keyMayExist = keyMayExist ?? leftover !== undefined;
  }
}

export interface WorkerKey {
  id: string;
  /** The secret. Under this name `redact` hides it. */
  authKey: string;
  /** ISO time. */
  expiresAt: string;
}

/** The client secret of the configuration, or an error that says how to store one. */
export function storedClientSecret(config: { tailscale?: TailscaleConfig }): string {
  const secret = config.tailscale?.oauthClientSecret?.trim();
  if (!secret) {
    throw new WorkerKeyError(
      "secret",
      "No Tailscale credential is stored. Request it with credentials.request for the provider tailscale"
    );
  }
  return secret;
}

function reasonOf(failure: ApiFailure): string {
  if (failure.reason === "status") return `HTTP ${failure.status}`;
  if (failure.error instanceof Error && failure.error.name === "TimeoutError")
    return "no reply in time";
  return failure.reason === "unreadable" ? "the reply could not be read" : "the request failed";
}

async function accessToken(clientSecret: string, fetch: FetchLike): Promise<string> {
  const reply = await requestAccessToken(clientSecret, fetch);
  if (reply.ok) return reply.accessToken;
  const reason = reply.reason === "no-token" ? "the reply holds none" : reasonOf(reply);
  const refused = reply.reason === "status" && [400, 401, 403].includes(reply.status);
  const advice = refused
    ? "Check the stored client secret with `minsky config credentials recheck --provider tailscale`"
    : "This says nothing about the client secret; try again later";
  throw new WorkerKeyError("token", `Tailscale gave no access token (${reason}). ${advice}`);
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/**
 * Only a status from 400 to 499 says that no key was made. After 408, a server
 * error, a lost reply or one that cannot be read, Tailscale may have made it.
 */
function creationFailure(failure: ApiFailure): WorkerKeyError {
  const reason = reasonOf(failure);
  const status = failure.reason === "status" ? failure.status : null;
  if (status === null || status === 408 || status < 400 || status >= 500) {
    return new WorkerKeyError(
      "create",
      `It is not known whether Tailscale created a key (${reason}). One may exist: look for ` +
        `"${KEY_DESCRIPTION}" on ${KEYS_PAGE} and revoke it. It was not tried again`,
      { keyMayExist: true }
    );
  }
  let advice = "The request was refused for another reason than the rights of the OAuth client";
  if (status === 429) advice = "There were too many requests; try again later";
  if ([400, 403, 422].includes(status)) {
    advice =
      "The OAuth client needs the auth_keys scope and exactly this worker tag, and Tailscale must accept the expiry";
  }
  return new WorkerKeyError("create", `Tailscale created no key (${reason}). ${advice}`);
}

/** Null when the key is gone, else why it could not be deleted. */
async function removeKey(id: string, token: string, fetch: FetchLike): Promise<string | null> {
  const path = `${KEYS_PATH}/${encodeURIComponent(id)}`;
  const reply = await call(fetch, path, { method: "DELETE", headers: bearer(token) });
  if (reply.ok || (reply.reason === "status" && reply.status === 404)) return null;
  return reasonOf(reply);
}

/** A time from a reply. Written anew, so that no text of the reply gets into a message. */
function timeOf(value: unknown): number | null {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(time) ? null : time;
}

/** The id of a key is public, but a reply is trusted only if it has the form of one. */
function idOf(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9]{1,64}$/.test(value) ? value : null;
}

interface KeyReply {
  id?: unknown;
  key?: unknown;
  created?: unknown;
  expires?: unknown;
  capabilities?: { devices?: { create?: Record<string, unknown> } };
}

/** What is wrong with a created key, in fixed words. */
function faultsOf(reply: KeyReply, tag: string): string[] {
  const faults: string[] = [];
  const created = timeOf(reply.created);
  const expires = timeOf(reply.expires);
  // Both times are Tailscale's own, so a wrong clock on this machine does not matter.
  const lifetime = created === null || expires === null ? null : expires - created;
  if (lifetime === null || lifetime <= 0 || lifetime > WORKER_KEY_SECONDS * 1000 + ROUNDING_MS) {
    faults.push(`it does not expire within ${WORKER_KEY_SECONDS} seconds`);
  }
  const rights = reply.capabilities?.devices?.create;
  // A flag that is off may be left out of the reply; one that must be on may not.
  if (!rights || (rights["reusable"] ?? false) !== false) faults.push("it is not single use");
  if (rights?.["ephemeral"] !== true) faults.push("it is not ephemeral");
  if (rights?.["preauthorized"] !== true) faults.push("it is not pre-approved");
  const tags = rights?.["tags"];
  if (!Array.isArray(tags) || tags.length !== 1 || tags[0] !== tag) {
    faults.push("it does not have exactly the worker tag");
  }
  if (typeof reply.key !== "string" || !reply.key.startsWith("tskey-auth-")) {
    faults.push("the reply holds no auth key");
  }
  return faults;
}

/**
 * Create a key for one worker: single use, ephemeral, pre-approved, with one tag,
 * valid for 15 minutes. A key that comes back with anything else is deleted and
 * not returned.
 */
export async function createWorkerKey(
  { clientSecret, tag }: { clientSecret: string; tag: string },
  fetch: FetchLike
): Promise<WorkerKey> {
  const token = await accessToken(clientSecret, fetch);
  const reply = await callForJson(fetch, KEYS_PATH, {
    method: "POST",
    headers: { ...bearer(token), "Content-Type": "application/json" },
    body: JSON.stringify({
      capabilities: {
        devices: { create: { reusable: false, ephemeral: true, preauthorized: true, tags: [tag] } },
      },
      expirySeconds: WORKER_KEY_SECONDS,
      description: KEY_DESCRIPTION,
    }),
  });
  if (!reply.ok) throw creationFailure(reply);

  const body = (reply.body ?? {}) as KeyReply;
  const id = idOf(body.id);
  const expires = timeOf(body.expires);
  const expiresAt = expires === null ? null : new Date(expires).toISOString();
  const faults = faultsOf(body, tag);
  if (id !== null && expiresAt !== null && faults.length === 0) {
    return { id, authKey: body.key as string, expiresAt };
  }

  if (id === null) faults.push("the reply holds no key id");
  const refused = `Tailscale returned a key that is not as ordered: ${faults.join(", ")}`;
  if (id === null) {
    throw new WorkerKeyError(
      "check",
      `${refused}. Without its id it cannot be deleted here; revoke "${KEY_DESCRIPTION}" on ${KEYS_PAGE}`,
      { keyMayExist: true }
    );
  }
  const notDeleted = await removeKey(id, token, fetch);
  if (notDeleted === null) throw new WorkerKeyError("check", `${refused}. It was deleted`);
  throw new WorkerKeyError("check", `${refused}. ${leftoverText(id, expiresAt, notDeleted)}`, {
    leftover: { id, expiresAt },
  });
}

function leftoverText(id: string, expiresAt: string | null, reason: string): string {
  return (
    `Key ${id} could not be deleted (${reason}) and expires ${expiresAt ?? "at an unknown time"}. ` +
    `Revoke it on ${KEYS_PAGE}`
  );
}

/** Delete a key that was not used. One that is already gone is fine. */
export async function deleteWorkerKey(
  { clientSecret, key }: { clientSecret: string; key: LeftoverKey },
  fetch: FetchLike
): Promise<void> {
  const { id, expiresAt } = key;
  let reason: string | null;
  try {
    reason = await removeKey(id, await accessToken(clientSecret, fetch), fetch);
  } catch (error) {
    if (!(error instanceof WorkerKeyError)) throw error;
    reason = error.message;
  }
  if (reason !== null) {
    throw new WorkerKeyError("delete", leftoverText(id, expiresAt, reason), {
      leftover: { id, expiresAt },
    });
  }
}
