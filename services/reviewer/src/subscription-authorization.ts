/**
 * First registration for OpenAI "Sign in with ChatGPT" plan usage: build the authorize request,
 * exchange the callback for tokens, validate the ID token, and revoke a grant.
 *
 * Every endpoint is pinned. Failures surface as `SubscriptionAuthorizationError` carrying a fixed
 * code and message only: no token, code, URL or upstream error text is propagated or logged.
 * When a token response arrives but fails validation, its refresh token is revoked best-effort.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import {
  OPENAI_SUBSCRIPTION_API_BASE,
  OPENAI_SUBSCRIPTION_TOKEN_URL,
  type LinkRegistration,
  type SubscriptionTokenState,
} from "./openai-subscription-auth";

const ISSUER = "https://auth.openai.com";
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const REVOKE_URL = `${ISSUER}/api/accounts/oauth/revoke`;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const AGENT_NAME_HINT = "minsky-reviewer";
const PLAN_USAGE_SCOPE = "chatgpt.tokens.use.direct";
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_USAGE_SCOPE}`;
const REDIRECT_URI = "http://127.0.0.1:1455/auth/callback";
const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
const HTTP_TIMEOUT_MS = 30_000;
const EXPIRY_SKEW_MS = 60_000;
const ENTROPY_BYTES = 32;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;

const AUTHORIZATION_CODES = [
  "callback",
  "state",
  "provider_error",
  "token_transport",
  "token_http",
  "token_response",
  "scope",
  "id_token",
  "revoke_input",
  "revoke_transport",
  "revoke_http",
  "storage_prepare",
] as const;
export type AuthorizationErrorCode = (typeof AUTHORIZATION_CODES)[number];

const FAILURE_STAGES = [
  ...AUTHORIZATION_CODES,
  "token_expiry",
  "signing_keys",
  "subject",
  "nonce",
  "approval",
  "unknown",
] as const;
const CLEANUP_RESULTS = ["not_attempted", "confirmed", "unconfirmed"] as const;
type Stage = (typeof FAILURE_STAGES)[number];
type Cleanup = (typeof CLEANUP_RESULTS)[number];
export interface EnrollmentFailure {
  stage: Stage | "storage_publish" | "cancelled";
  cleanup: Cleanup;
}

/** Only locally selected codes cross the boundary to the operator. */
export class SubscriptionAuthorizationError extends Error {
  constructor(
    readonly code: AuthorizationErrorCode,
    readonly stage: Stage = code,
    readonly cleanup: Cleanup = "not_attempted"
  ) {
    super(`OpenAI subscription authorization failed (${code})`);
    this.name = "SubscriptionAuthorizationError";
  }
}

export function authorizationFailure(error: unknown): EnrollmentFailure {
  if (error instanceof SubscriptionAuthorizationError) {
    const { stage, cleanup } = error;
    if (FAILURE_STAGES.includes(stage) && CLEANUP_RESULTS.includes(cleanup))
      return { stage, cleanup };
  }
  return { stage: "unknown", cleanup: "not_attempted" };
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface LinkIdentity extends LinkRegistration {
  email: string;
}

export interface AuthorizationDeps {
  expectedSubject?: string;
  /** Explicit opt-in first link: asked only after the signed identity is fully verified. */
  approveLink?: (identity: LinkIdentity) => Promise<boolean>;
  beforeExchange?(): void;
  fetch?: FetchLike;
  now?: () => number;
  /** Key resolver for ID token verification; defaults to the pinned remote JWKS. */
  keys?: JWTVerifyGetKey;
  timeoutMs?: number;
}

export interface AuthorizationAttempt {
  url: string;
  state: string;
  nonce: string;
  verifier: string;
  hostId: string;
  redirectUri: string;
  /** Pin of the issued client and host when this attempt re-authorizes a known registration. */
  registration?: LinkRegistration;
}

const base64Url = (bytes: Buffer): string => bytes.toString("base64url");
const HOST_ID_PATTERN = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validRegistration(value: unknown): value is LinkRegistration {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    Object.keys(r).sort().join(",") === "clientId,hostId,issuer,subject" &&
    r.issuer === ISSUER &&
    typeof r.clientId === "string" &&
    r.clientId !== DYNAMIC_CLIENT_ID &&
    CLIENT_ID_PATTERN.test(r.clientId) &&
    typeof r.hostId === "string" &&
    HOST_ID_PATTERN.test(r.hostId) &&
    typeof r.subject === "string" &&
    r.subject.trim().length > 0
  );
}

export function createAuthorization(registration?: LinkRegistration): AuthorizationAttempt {
  if (registration !== undefined && !validRegistration(registration)) {
    throw new SubscriptionAuthorizationError("callback");
  }
  const pinned = registration && {
    issuer: registration.issuer,
    subject: registration.subject,
    clientId: registration.clientId,
    hostId: registration.hostId,
  };
  const verifier = base64Url(randomBytes(ENTROPY_BYTES));
  const state = base64Url(randomBytes(ENTROPY_BYTES));
  const nonce = base64Url(randomBytes(ENTROPY_BYTES));
  const hostId = pinned?.hostId ?? `urn:uuid:${randomUUID()}`;
  const params = new URLSearchParams({
    client_id: pinned?.clientId ?? DYNAMIC_CLIENT_ID,
    ext_agent_host_id: hostId,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    resource: OPENAI_SUBSCRIPTION_API_BASE,
    state,
    nonce,
    code_challenge_method: "S256",
    code_challenge: base64Url(createHash("sha256").update(verifier).digest()),
  });
  if (!pinned) params.set("agent_name_hint", AGENT_NAME_HINT);
  return {
    url: `${AUTHORIZE_URL}?${params.toString()}`,
    state,
    nonce,
    verifier,
    hostId,
    redirectUri: REDIRECT_URI,
    ...(pinned && { registration: pinned }),
  };
}

function singleParam(url: URL, name: string): string | undefined {
  const values = url.searchParams.getAll(name);
  if (values.length > 1) throw new SubscriptionAuthorizationError("callback");
  return values[0];
}

function validateCallback(
  attempt: AuthorizationAttempt,
  callback: URL
): { code: string; clientId: string } {
  const exact = new URL(REDIRECT_URI);
  if (
    callback.origin !== exact.origin ||
    callback.pathname !== exact.pathname ||
    callback.username !== "" ||
    callback.password !== "" ||
    callback.hash !== ""
  ) {
    throw new SubscriptionAuthorizationError("callback");
  }
  for (const name of new Set(callback.searchParams.keys())) singleParam(callback, name);
  if (singleParam(callback, "state") !== attempt.state) {
    throw new SubscriptionAuthorizationError("state");
  }
  if (callback.searchParams.has("error")) {
    throw new SubscriptionAuthorizationError("provider_error");
  }
  const code = singleParam(callback, "code");
  const supplied = singleParam(callback, "client_id");
  if (attempt.registration) {
    if (!code || (supplied !== undefined && supplied !== attempt.registration.clientId)) {
      throw new SubscriptionAuthorizationError("callback");
    }
    return { code, clientId: attempt.registration.clientId };
  }
  const clientId = supplied;
  if (!code || !clientId || clientId === DYNAMIC_CLIENT_ID || !CLIENT_ID_PATTERN.test(clientId)) {
    throw new SubscriptionAuthorizationError("callback");
  }
  return { code, clientId };
}

async function postForm(
  url: string,
  form: Record<string, string>,
  deps: AuthorizationDeps,
  transport: AuthorizationErrorCode,
  http: AuthorizationErrorCode
): Promise<Response> {
  const fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": FORM_CONTENT_TYPE },
      body: new URLSearchParams(form).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(deps.timeoutMs ?? HTTP_TIMEOUT_MS),
    });
  } catch {
    // intentional-swallow: transport error text may echo request values; only the code is kept.
    throw new SubscriptionAuthorizationError(transport);
  }
  if (!response.ok) throw new SubscriptionAuthorizationError(http);
  return response;
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

interface RawTokens {
  access_token?: unknown;
  refresh_token?: unknown;
  id_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
}

async function readTokens(response: Response): Promise<RawTokens> {
  // Successful headers alone do not establish delivery of the token body.
  const text = await response.text().catch(() => {
    throw new SubscriptionAuthorizationError("token_transport");
  });
  try {
    const body: unknown = JSON.parse(text);
    if (body && typeof body === "object" && !Array.isArray(body)) return body as RawTokens;
  } catch {
    // intentional-swallow: a body that is not JSON is reported as a malformed response below.
  }
  throw new SubscriptionAuthorizationError("token_response");
}

async function verifyIdToken(
  idToken: string,
  attempt: AuthorizationAttempt,
  clientId: string,
  deps: AuthorizationDeps,
  nowMs: number
): Promise<LinkRegistration | undefined> {
  const keys =
    deps.keys ?? createRemoteJWKSet(new URL(JWKS_URL), { timeoutDuration: HTTP_TIMEOUT_MS });
  let stage: Stage = "id_token";
  const resolveKey: JWTVerifyGetKey = async (header, token) => {
    stage = "signing_keys";
    const key = await keys(header, token);
    stage = "id_token";
    return key;
  };
  const { payload } = await jwtVerify(idToken, resolveKey, {
    issuer: ISSUER,
    audience: clientId,
    algorithms: ["RS256"],
    currentDate: new Date(nowMs),
    requiredClaims: ["exp", "sub", "nonce"],
  }).catch(() => {
    // Verifier errors can contain claims and key identifiers.
    throw new SubscriptionAuthorizationError("id_token", stage);
  });
  // jose accepts any matching audience. Linking needs an unambiguous client.
  if (
    (deps.approveLink || attempt.registration) &&
    ((Array.isArray(payload.aud) && payload.aud.length !== 1) ||
      (payload.azp !== undefined && payload.azp !== clientId))
  ) {
    throw new SubscriptionAuthorizationError("id_token");
  }
  const expected = attempt.registration?.subject ?? deps.expectedSubject;
  const approving = deps.approveLink !== undefined;
  if (!isNonEmptyString(payload.sub) || (!approving && payload.sub !== expected)) {
    throw new SubscriptionAuthorizationError("id_token", "subject");
  }
  if (payload.nonce !== attempt.nonce)
    throw new SubscriptionAuthorizationError("id_token", "nonce");
  const subject = payload.sub;
  if (attempt.registration) {
    return { ...attempt.registration, subject };
  }
  if (!deps.approveLink) return undefined;
  const email = payload.email;
  if (payload.email_verified !== true || !isSafeEmail(email)) {
    throw new SubscriptionAuthorizationError("id_token", "approval");
  }
  const identity = { issuer: ISSUER, subject, clientId, hostId: attempt.hostId, email };
  let approved: unknown;
  try {
    approved = await deps.approveLink(identity);
  } catch {
    // intentional-swallow: approver errors may echo the identity; only the stage is kept.
    throw new SubscriptionAuthorizationError("id_token", "approval");
  }
  if (approved !== true) throw new SubscriptionAuthorizationError("id_token", "approval");
  return { issuer: ISSUER, subject, clientId, hostId: attempt.hostId };
}

const SAFE_EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+$/;
function isSafeEmail(value: unknown): value is string {
  return typeof value === "string" && value.length <= 254 && SAFE_EMAIL.test(value);
}

function validateTokens(raw: RawTokens, nowMs: number): number {
  if (
    !isNonEmptyString(raw.access_token) ||
    !isNonEmptyString(raw.refresh_token) ||
    !isNonEmptyString(raw.id_token)
  ) {
    throw new SubscriptionAuthorizationError("token_response");
  }
  if (!isNonEmptyString(raw.scope) || !raw.scope.split(" ").includes(PLAN_USAGE_SCOPE)) {
    throw new SubscriptionAuthorizationError("scope");
  }
  if (typeof raw.expires_in !== "number" || !Number.isFinite(raw.expires_in)) {
    throw new SubscriptionAuthorizationError("token_response", "token_expiry");
  }
  const expiresAtMs = nowMs + raw.expires_in * 1000;
  if (!Number.isFinite(expiresAtMs) || expiresAtMs - EXPIRY_SKEW_MS <= nowMs) {
    throw new SubscriptionAuthorizationError("token_response", "token_expiry");
  }
  return expiresAtMs;
}

export async function exchangeAuthorization(
  attempt: AuthorizationAttempt,
  callback: URL,
  deps: AuthorizationDeps = {}
): Promise<SubscriptionTokenState> {
  if (
    attempt.registration !== undefined &&
    (!validRegistration(attempt.registration) || attempt.hostId !== attempt.registration.hostId)
  ) {
    throw new SubscriptionAuthorizationError("callback");
  }
  const combined =
    deps.approveLink !== undefined &&
    (deps.expectedSubject !== undefined || attempt.registration !== undefined);
  if (combined || (attempt.registration && deps.expectedSubject !== undefined)) {
    throw new SubscriptionAuthorizationError("callback");
  }
  const { code, clientId } = validateCallback(attempt, callback);
  try {
    deps.beforeExchange?.();
  } catch {
    throw new SubscriptionAuthorizationError("storage_prepare");
  }
  const now = deps.now ?? Date.now;
  const response = await postForm(
    OPENAI_SUBSCRIPTION_TOKEN_URL,
    {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: attempt.verifier,
      redirect_uri: REDIRECT_URI,
      resource: OPENAI_SUBSCRIPTION_API_BASE,
    },
    deps,
    "token_transport",
    "token_http"
  );
  const raw = await readTokens(response);
  const nowMs = now();
  try {
    const expiresAtMs = validateTokens(raw, nowMs);
    const registration = await verifyIdToken(
      raw.id_token as string,
      attempt,
      clientId,
      deps,
      nowMs
    );
    return {
      ...(registration && { registration }),
      hostId: attempt.hostId,
      clientId,
      accessToken: raw.access_token as string,
      refreshToken: raw.refresh_token as string,
      idToken: raw.id_token as string,
      scope: raw.scope as string,
      expiresAtMs,
    };
  } catch (error) {
    let cleanup: Cleanup = "not_attempted";
    if (isNonEmptyString(raw.refresh_token)) {
      try {
        await revokeAuthorization(
          { hostId: attempt.hostId, clientId, refreshToken: raw.refresh_token },
          deps
        );
        cleanup = "confirmed";
      } catch {
        cleanup = "unconfirmed";
      }
    }
    if (error instanceof SubscriptionAuthorizationError) {
      throw new SubscriptionAuthorizationError(error.code, error.stage, cleanup);
    }
    throw new SubscriptionAuthorizationError("token_response", "unknown", cleanup);
  }
}

export async function revokeAuthorization(
  grant: SubscriptionTokenState,
  deps: AuthorizationDeps = {}
): Promise<void> {
  if (!isNonEmptyString(grant.refreshToken) || !isNonEmptyString(grant.clientId)) {
    throw new SubscriptionAuthorizationError("revoke_input");
  }
  const response = await postForm(
    REVOKE_URL,
    {
      token: grant.refreshToken,
      token_type_hint: "refresh_token",
      client_id: grant.clientId,
    },
    deps,
    "revoke_transport",
    "revoke_http"
  );
  if (response.status !== 200) throw new SubscriptionAuthorizationError("revoke_http");
}
