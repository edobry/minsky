/**
 * Access tokens for OpenAI "Sign in with ChatGPT" plan usage.
 *
 * The sign-in itself is a one-time browser flow (`scripts/openai-subscription.ts login`)
 * that writes a token file. This module turns that file into a fresh access token on
 * demand: it refreshes shortly before expiry, persists the rotated refresh token before
 * handing the new access token out, and serializes refreshes so two reviews running at
 * once cannot both spend the same single-use refresh token.
 *
 * Serialization is per token source, so every caller in a process must share one source per
 * token file: use `sharedSubscriptionTokenSource`. Two reviewer processes sharing one token file
 * could still race; the service runs as a single process.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { SubscriptionTokenError } from "./subscription-limit-error";
import { parseJsonText } from "@minsky/domain/configuration/parse-config-text";

export const OPENAI_SUBSCRIPTION_TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
export const OPENAI_SUBSCRIPTION_API_BASE = "https://api.openai.com/v1";

/** Refresh this long before the recorded expiry, so a token cannot lapse mid-request. */
const EXPIRY_SKEW_MS = 60_000;
const TOKEN_REQUEST_TIMEOUT_MS = 30_000;
const TOKEN_FILE_MODE = 0o600;

export interface LinkRegistration {
  issuer: string;
  subject: string;
  clientId: string;
  hostId: string;
}

export interface SubscriptionTokenState {
  registration?: LinkRegistration;
  hostId: string;
  revocationOnly?: true;
  previousRefreshToken?: string;
  clientId?: string;
  accessToken?: string;
  refreshToken?: string;
  idToken?: string;
  scope?: string;
  expiresAtMs?: number;
}

export interface SubscriptionTokenStore {
  exclusivePlan?: boolean;
  beginRenewal?(): void;
  finishRenewal?(): void;
  quarantine?(state: SubscriptionTokenState): void;
  read(): SubscriptionTokenState | null;
  write(state: SubscriptionTokenState): void;
}

export interface SubscriptionTokenSource {
  /** A token valid for at least the skew window, refreshing first if needed. */
  getAccessToken(): Promise<string>;
  /** Refresh regardless of recorded expiry — for a 401 on a token believed fresh. */
  forceRefresh(): Promise<string>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export function subscriptionTokenFilePath(
  env: Record<string, string | undefined>,
  home: string
): string {
  const xdg = env["XDG_CONFIG_HOME"];
  const base = xdg && xdg !== "" ? xdg : `${home}/.config`;
  return `${base}/minsky/reviewer-siwc.json`;
}

interface TokenPublication {
  mkdir(directory: string): void;
  write(path: string, data: string): void;
  protect(path: string): void;
  publish(temp: string, path: string): void;
}

const publication: TokenPublication = {
  mkdir: (directory) => {
    mkdirSync(directory, { recursive: true });
  },
  write: (path, data) => writeFileSync(path, data, { mode: TOKEN_FILE_MODE }),
  protect: (path) => chmodSync(path, TOKEN_FILE_MODE),
  publish: renameSync,
};

/** File-backed store. Writes go to a temp file and are renamed into place. */
export function createFileTokenStore(
  path: string,
  files: TokenPublication = publication
): SubscriptionTokenStore {
  return {
    read() {
      if (!existsSync(path)) return null;
      return parseJsonText(readFileSync(path, "utf8")) as SubscriptionTokenState;
    },
    write(state) {
      files.mkdir(dirname(path));
      const temp = `${path}.${process.pid}.tmp`;
      files.write(temp, JSON.stringify(state, null, 2));
      files.protect(temp);
      files.publish(temp, path);
    },
  };
}

function validRenewal(tokens: TokenEndpointResponse): boolean {
  const present = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  return (
    !!tokens &&
    present(tokens.access_token) &&
    (tokens.refresh_token === undefined || present(tokens.refresh_token)) &&
    (tokens.id_token === undefined || present(tokens.id_token)) &&
    (tokens.scope === undefined ||
      (typeof tokens.scope === "string" &&
        tokens.scope.split(" ").includes("chatgpt.tokens.use.direct"))) &&
    Number.isSafeInteger(tokens.expires_in) &&
    tokens.expires_in * 1000 > EXPIRY_SKEW_MS
  );
}

interface TokenEndpointResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in: number;
  scope?: string;
}

const NOT_SIGNED_IN =
  "OpenAI subscription auth is not signed in. Run `bun scripts/openai-subscription.ts login` in services/reviewer.";

export function createSubscriptionTokenSource(
  store: SubscriptionTokenStore,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
  now: () => number = Date.now
): SubscriptionTokenSource {
  let inFlight: Promise<string> | null = null;
  let recoveryRequired = false;
  const recoveryError = () => new SubscriptionTokenError("Subscription requires offline recovery");
  function finishRenewal() {
    store.finishRenewal?.();
    recoveryRequired = false;
  }

  async function refresh(staleAccessToken: string | undefined): Promise<string> {
    // Re-read: another caller may have refreshed while this one waited its turn.
    const state = store.read();
    if (!state?.clientId || state.revocationOnly || !state.refreshToken)
      throw new SubscriptionTokenError(NOT_SIGNED_IN);
    if (
      state.accessToken &&
      state.accessToken !== staleAccessToken &&
      (state.expiresAtMs ?? 0) - EXPIRY_SKEW_MS > now()
    ) {
      return state.accessToken;
    }
    // The exclusive store creates a durable intent before spending the handle.
    // A throw at any later boundary leaves this source and its successors fenced.
    if (store.exclusivePlan) {
      recoveryRequired = !!store.beginRenewal || !!store.quarantine;
      store.beginRenewal?.();
    }
    const response = await fetchImpl(OPENAI_SUBSCRIPTION_TOKEN_URL, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: state.clientId,
        refresh_token: state.refreshToken,
        resource: OPENAI_SUBSCRIPTION_API_BASE,
      }).toString(),
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      if (store.exclusivePlan) throw new SubscriptionTokenError("Plan renewal failed");
      // The endpoint's error body carries an error code, never a token.
      const body = await response.text();
      throw new SubscriptionTokenError(
        `OpenAI subscription token refresh failed (HTTP ${response.status}): ${safeTruncate(body, 500, "head")}. ` +
          "If the refresh token is expired or revoked, sign in again."
      );
    }
    const quarantine = (replacement: unknown) => {
      // A missing replacement retains the previous handle. A rejected renewal
      // must also invalidate any still-fresh access token and prior scope.
      const rotated = typeof replacement === "string" && replacement.trim() !== "";
      store.quarantine?.({
        ...(state.registration && { registration: state.registration }),
        hostId: state.hostId,
        clientId: state.clientId,
        revocationOnly: true,
        refreshToken: rotated ? replacement : state.refreshToken,
        previousRefreshToken: state.refreshToken,
      });
      finishRenewal();
    };
    let tokens: TokenEndpointResponse;
    try {
      tokens = (await response.json()) as TokenEndpointResponse;
    } catch {
      // The provider may already have rotated. No trustworthy handle is known.
      // Leave the intent and in-memory fence armed for offline disconnection.
      throw Error("Invalid renewal response");
    }
    if (store.exclusivePlan && !validRenewal(tokens)) {
      // Only a decoded token response can establish omission of a replacement.
      // Never clear a durable marker on an ambiguous handle.
      if (
        tokens &&
        typeof tokens === "object" &&
        !Array.isArray(tokens) &&
        ((typeof tokens.refresh_token === "string" && tokens.refresh_token.trim()) ||
          (tokens.refresh_token === undefined &&
            typeof tokens.scope === "string" &&
            tokens.scope.trim()))
      ) {
        quarantine(tokens.refresh_token);
      }
      throw Error("Invalid plan renewal");
    }
    // Persist before returning: the old refresh token is already spent.
    store.write({
      ...state,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? state.refreshToken,
      idToken: tokens.id_token ?? state.idToken,
      scope: tokens.scope ?? state.scope,
      expiresAtMs: now() + tokens.expires_in * 1000,
    });
    finishRenewal();
    return tokens.access_token;
  }

  function serialized(staleAccessToken: string | undefined): Promise<string> {
    if (!inFlight) {
      inFlight = refresh(staleAccessToken).finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  }

  return {
    async getAccessToken() {
      if (inFlight) return inFlight;
      if (recoveryRequired) throw recoveryError();
      const state = store.read();
      if (!state?.accessToken || state.revocationOnly)
        throw new SubscriptionTokenError(NOT_SIGNED_IN);
      if ((state.expiresAtMs ?? 0) - EXPIRY_SKEW_MS > now()) return state.accessToken;
      return serialized(state.accessToken);
    },
    forceRefresh() {
      if (inFlight) return inFlight;
      if (recoveryRequired) return Promise.reject(recoveryError());
      return serialized(store.read()?.accessToken);
    },
  };
}

const sharedSources = new Map<string, SubscriptionTokenSource>();

/**
 * The process-wide token source for a token file. Concurrent reviews must go through the same
 * source, or each would refresh on its own and the second would present a refresh token the
 * first had already spent.
 */
export function sharedSubscriptionTokenSource(
  path: string,
  ownedStore?: SubscriptionTokenStore
): SubscriptionTokenSource {
  let source = sharedSources.get(path);
  if (source && ownedStore) throw Error("Subscription source already initialized");
  if (!source) {
    source = createSubscriptionTokenSource(ownedStore ?? createFileTokenStore(path));
    sharedSources.set(path, source);
  }
  return source;
}
