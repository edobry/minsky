#!/usr/bin/env bun
/**
 * Sign in with ChatGPT for the reviewer's OpenAI subscription auth mode
 * (`REVIEWER_OPENAI_AUTH=subscription`), plus diagnostics for that route.
 *
 * `login` is the one-time browser sign-in (PKCE on a loopback callback) that writes the token
 * file the service reads. `models` lists what the plan offers. `refresh` exercises the refresh
 * grant. `probe` sends small streamed Responses calls in several `tool_choice` shapes.
 *
 *   bun scripts/openai-subscription.ts login            # browser sign-in, stores tokens
 *   bun scripts/openai-subscription.ts models           # list models available on the plan
 *   bun scripts/openai-subscription.ts probe [--model <slug>] [--variants <name,name>]
 *   bun scripts/openai-subscription.ts refresh          # refresh grant, stores the rotated token
 *
 * Egress: auth.openai.com (authorize, token) and api.openai.com (models, responses).
 * `probe` sends a fixed one-line prompt and a toy tool definition; no repository content.
 * Tokens are written to a 0600 file in the Minsky config dir and are never printed.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { minskyConfigDir } from "./local-start-lib";

const AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const API_BASE = "https://api.openai.com/v1";
const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const PLAN_USAGE_SCOPE = "chatgpt.tokens.use.direct";
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_USAGE_SCOPE}`;
const CALLBACK_HOST = "127.0.0.1";
const CALLBACK_PORT = 1455;
const CALLBACK_PATH = "/auth/callback";
const REDIRECT_URI = `http://${CALLBACK_HOST}:${CALLBACK_PORT}${CALLBACK_PATH}`;
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;
const HTTP_TIMEOUT_MS = 120_000;
const EXPIRY_SKEW_MS = 60_000;
const ERROR_BODY_LIMIT = 2000;
const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
const TOOL_NAMESPACE = "reviewer";
const TOOL_NAME = "conclude_review";
const FUNCTION_TYPE = "function";
const PROBE_PROMPT = "Reply with the single word: hello.";

interface StoredState {
  hostId: string;
  clientId?: string;
  accessToken?: string;
  refreshToken?: string;
  idToken?: string;
  scope?: string;
  expiresAtMs?: number;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in: number;
  scope?: string;
}

const stateFile = join(minskyConfigDir(process.env, homedir()), "reviewer-siwc.json");

function loadState(): StoredState {
  if (!existsSync(stateFile)) return { hostId: `urn:uuid:${randomUUID()}` };
  return JSON.parse(readFileSync(stateFile, "utf8")) as StoredState;
}

function saveState(state: StoredState): void {
  mkdirSync(minskyConfigDir(process.env, homedir()), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
  chmodSync(stateFile, 0o600);
}

function base64Url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

function fail(message: string): never {
  console.error(`openai-subscription: ${message}`);
  process.exit(1);
}

async function postToken(form: Record<string, string>): Promise<TokenResponse> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": FORM_CONTENT_TYPE },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) {
    // An error body from the token endpoint carries an error code, not a token.
    fail(
      `token endpoint returned HTTP ${response.status}: ${safeTruncate(text, ERROR_BODY_LIMIT, "head")}`
    );
  }
  return JSON.parse(text) as TokenResponse;
}

function applyTokens(state: StoredState, tokens: TokenResponse): StoredState {
  return {
    ...state,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? state.refreshToken,
    idToken: tokens.id_token ?? state.idToken,
    scope: tokens.scope ?? state.scope,
    expiresAtMs: Date.now() + tokens.expires_in * 1000,
  };
}

interface CallbackResult {
  code?: string;
  error?: string;
  clientId?: string;
}

function waitForCallback(expectedState: string): Promise<CallbackResult> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      server.stop(true);
      reject(new Error("no callback within the sign-in window"));
    }, SIGN_IN_TIMEOUT_MS);
    const server = Bun.serve({
      hostname: CALLBACK_HOST,
      port: CALLBACK_PORT,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname !== CALLBACK_PATH) return new Response("not found", { status: 404 });
        if (url.searchParams.get("state") !== expectedState) {
          return new Response("state mismatch", { status: 400 });
        }
        clearTimeout(timer);
        setTimeout(() => server.stop(true), 100);
        resolve({
          code: url.searchParams.get("code") ?? undefined,
          error: url.searchParams.get("error") ?? undefined,
          clientId: url.searchParams.get("client_id") ?? undefined,
        });
        return new Response("Sign-in received. You can close this tab.");
      },
    });
  });
}

function idTokenNonce(idToken: string | undefined): string | undefined {
  const payload = idToken?.split(".")[1];
  if (!payload) return undefined;
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
    nonce?: string;
  };
  return claims.nonce;
}

async function login(): Promise<void> {
  const state = loadState();
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  const oauthState = base64Url(randomBytes(16));
  const nonce = base64Url(randomBytes(16));
  const firstRegistration = !state.clientId;

  const params = new URLSearchParams({
    client_id: state.clientId ?? DYNAMIC_CLIENT_ID,
    ext_agent_host_id: state.hostId,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    resource: API_BASE,
    state: oauthState,
    nonce,
    code_challenge_method: "S256",
    code_challenge: challenge,
  });
  if (firstRegistration) params.set("agent_name_hint", "minsky-reviewer");

  const callback = waitForCallback(oauthState);
  const authorizeUrl = `${AUTHORIZE_URL}?${params.toString()}`;
  console.log(`Opening the browser for sign-in. If it does not open, visit:\n${authorizeUrl}`);
  Bun.spawn(["open", authorizeUrl], { stdout: "ignore", stderr: "ignore" });

  const result = await callback;
  if (result.error || !result.code) fail(`authorization failed: ${result.error ?? "no code"}`);
  if (!firstRegistration && result.clientId && result.clientId !== state.clientId) {
    fail("callback client_id does not match the stored client");
  }
  const clientId = result.clientId ?? state.clientId;
  if (!clientId) fail("callback carried no client_id on first registration");

  const tokens = await postToken({
    grant_type: "authorization_code",
    client_id: clientId,
    code: result.code,
    code_verifier: verifier,
    redirect_uri: REDIRECT_URI,
    resource: API_BASE,
  });
  if (idTokenNonce(tokens.id_token) !== nonce) fail("id_token nonce does not match");
  saveState(applyTokens({ ...state, clientId }, tokens));

  const granted = (tokens.scope ?? "").split(" ");
  console.log(
    JSON.stringify(
      {
        signedIn: true,
        firstRegistration,
        clientId,
        scope: tokens.scope,
        planUsageGranted: granted.includes(PLAN_USAGE_SCOPE),
        expiresInSeconds: tokens.expires_in,
        refreshTokenIssued: Boolean(tokens.refresh_token),
        stateFile,
      },
      null,
      2
    )
  );
}

async function refresh(): Promise<StoredState> {
  const state = loadState();
  if (!state.clientId || !state.refreshToken) fail("not signed in; run `login` first");
  const tokens = await postToken({
    grant_type: "refresh_token",
    client_id: state.clientId,
    refresh_token: state.refreshToken,
    resource: API_BASE,
  });
  const next = applyTokens(state, tokens);
  saveState(next);
  console.log(
    JSON.stringify(
      {
        refreshed: true,
        refreshTokenRotated:
          Boolean(tokens.refresh_token) && tokens.refresh_token !== state.refreshToken,
        expiresInSeconds: tokens.expires_in,
        scope: tokens.scope,
      },
      null,
      2
    )
  );
  return next;
}

async function freshAccessToken(): Promise<string> {
  let state = loadState();
  if (!state.accessToken) fail("not signed in; run `login` first");
  if ((state.expiresAtMs ?? 0) - EXPIRY_SKEW_MS < Date.now()) state = await refresh();
  return state.accessToken as string;
}

interface ModelEntry {
  slug?: string;
  id?: string;
  display_name?: string;
  visibility?: string;
}

async function listModels(
  token: string
): Promise<{ status: number; models: ModelEntry[]; raw?: string }> {
  const response = await fetch(`${API_BASE}/models`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok)
    return {
      status: response.status,
      models: [],
      raw: safeTruncate(text, ERROR_BODY_LIMIT, "head"),
    };
  const body = JSON.parse(text) as { models?: ModelEntry[]; data?: ModelEntry[] };
  return { status: response.status, models: body.models ?? body.data ?? [] };
}

const TOOL_PARAMETERS = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "request_changes"] },
    summary: { type: "string" },
  },
  required: ["verdict", "summary"],
  additionalProperties: false,
};

const FUNCTION_TOOL = {
  type: FUNCTION_TYPE,
  name: TOOL_NAME,
  description: "Record the final review verdict.",
  parameters: TOOL_PARAMETERS,
};

const NAMESPACED_TOOLS = [
  {
    type: "namespace",
    name: TOOL_NAMESPACE,
    description: "Review conclusion tools.",
    tools: [FUNCTION_TOOL],
  },
];

interface Variant {
  name: string;
  body: Record<string, unknown>;
}

const FORCE_BY_NAME = { type: FUNCTION_TYPE, name: TOOL_NAME };

const TOP_LEVEL_TOOLS = [FUNCTION_TOOL];

/**
 * Every measured request shape. Forcing a namespaced tool by name is rejected on this route
 * (first three entries), so `reasoning` and `prompt_cache_key` are measured on the top-level
 * form that is accepted.
 */
const VARIANTS: Variant[] = [
  { name: "namespaced-forced", body: { tools: NAMESPACED_TOOLS, tool_choice: FORCE_BY_NAME } },
  {
    name: "namespaced-forced-with-namespace-field",
    body: { tools: NAMESPACED_TOOLS, tool_choice: { ...FORCE_BY_NAME, namespace: TOOL_NAMESPACE } },
  },
  {
    name: "namespaced-forced-qualified-name",
    body: {
      tools: NAMESPACED_TOOLS,
      tool_choice: { type: FUNCTION_TYPE, name: `${TOOL_NAMESPACE}.${TOOL_NAME}` },
    },
  },
  {
    name: "namespaced-allowed-tools-required",
    body: {
      tools: NAMESPACED_TOOLS,
      tool_choice: { type: "allowed_tools", mode: "required", tools: [FORCE_BY_NAME] },
    },
  },
  { name: "namespaced-required", body: { tools: NAMESPACED_TOOLS, tool_choice: "required" } },
  { name: "top-level-forced", body: { tools: TOP_LEVEL_TOOLS, tool_choice: FORCE_BY_NAME } },
  {
    name: "top-level-forced+reasoning",
    body: { tools: TOP_LEVEL_TOOLS, tool_choice: FORCE_BY_NAME, reasoning: { effort: "low" } },
  },
  {
    name: "top-level-forced+prompt_cache_key",
    body: {
      tools: TOP_LEVEL_TOOLS,
      tool_choice: FORCE_BY_NAME,
      prompt_cache_key: "reviewer-probe",
    },
  },
];

interface ProbeResult {
  variant: string;
  httpStatus: number;
  errorBody?: string;
  terminalEvent?: string;
  eventTypes?: Record<string, number>;
  functionCalls?: Array<{ name?: string; namespace?: string; arguments?: string }>;
  outputTextChars?: number;
  usage?: unknown;
  reasoningEcho?: unknown;
  promptCacheKeyEcho?: unknown;
  streamError?: unknown;
}

interface SseEvent {
  type?: string;
  delta?: string;
  item?: { type?: string; name?: string; namespace?: string; arguments?: string };
  response?: {
    usage?: unknown;
    reasoning?: unknown;
    prompt_cache_key?: unknown;
    error?: unknown;
    incomplete_details?: unknown;
  };
}

const TERMINAL_EVENTS = ["response.completed", "response.failed", "response.incomplete", "error"];

function parseSse(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of text.split("\n\n")) {
    const data = block
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("");
    if (!data || data === "[DONE]") continue;
    try {
      events.push(JSON.parse(data) as SseEvent);
    } catch {
      // intentional-swallow: a non-JSON data frame is counted as unparsed, not fatal to the probe
      events.push({ type: "unparsed" });
    }
  }
  return events;
}

async function runVariant(token: string, model: string, variant: Variant): Promise<ProbeResult> {
  const response = await fetch(`${API_BASE}/responses`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      store: false,
      stream: true,
      input: [{ role: "user", content: PROBE_PROMPT }],
      ...variant.body,
    }),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) {
    return {
      variant: variant.name,
      httpStatus: response.status,
      errorBody: safeTruncate(text, ERROR_BODY_LIMIT, "head"),
    };
  }
  const events = parseSse(text);
  const eventTypes: Record<string, number> = {};
  for (const event of events) {
    const type = event.type ?? "untyped";
    eventTypes[type] = (eventTypes[type] ?? 0) + 1;
  }
  const terminal = events.filter((event) => TERMINAL_EVENTS.includes(event.type ?? "")).at(-1);
  const functionCalls = events
    .filter(
      (event) => event.type === "response.output_item.done" && event.item?.type === "function_call"
    )
    .map((event) => ({
      name: event.item?.name,
      namespace: event.item?.namespace,
      arguments: event.item?.arguments,
    }));
  const outputTextChars = events
    .filter((event) => event.type === "response.output_text.delta")
    .reduce((total, event) => total + (event.delta?.length ?? 0), 0);
  return {
    variant: variant.name,
    httpStatus: response.status,
    terminalEvent: terminal?.type,
    eventTypes,
    functionCalls,
    outputTextChars,
    usage: terminal?.response?.usage,
    reasoningEcho: terminal?.response?.reasoning,
    promptCacheKeyEcho: terminal?.response?.prompt_cache_key,
    streamError: terminal?.response?.error ?? terminal?.response?.incomplete_details,
  };
}

function forcedToolCalled(result: ProbeResult): boolean {
  return (
    result.terminalEvent === "response.completed" &&
    (result.functionCalls ?? []).some((call) => call.name === TOOL_NAME)
  );
}

async function probe(modelFlag: string | undefined, only: string[] | undefined): Promise<void> {
  const token = await freshAccessToken();
  let model = modelFlag;
  if (!model) {
    const listed = await listModels(token);
    const first = listed.models.find((entry) => entry.visibility === "list") ?? listed.models[0];
    model = first?.slug ?? first?.id;
    if (!model)
      fail(`no model available (GET /models → HTTP ${listed.status} ${listed.raw ?? ""})`);
  }
  const selected = only ? VARIANTS.filter((variant) => only.includes(variant.name)) : VARIANTS;
  if (selected.length === 0)
    fail(`no variant matches; known: ${VARIANTS.map((v) => v.name).join(", ")}`);
  const results: ProbeResult[] = [];
  for (const variant of selected) results.push(await runVariant(token, model, variant));
  console.log(
    JSON.stringify(
      {
        model,
        prompt: PROBE_PROMPT,
        results: results.map((result) => ({
          ...result,
          forcedToolCalled: forcedToolCalled(result),
        })),
      },
      null,
      2
    )
  );
}

async function models(): Promise<void> {
  const listed = await listModels(await freshAccessToken());
  console.log(
    JSON.stringify(
      {
        httpStatus: listed.status,
        errorBody: listed.raw,
        models: listed.models.map((entry) => ({
          slug: entry.slug ?? entry.id,
          displayName: entry.display_name,
          visibility: entry.visibility,
        })),
      },
      null,
      2
    )
  );
}

function flagValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const command = process.argv[2];
if (command === "login") await login();
else if (command === "models") await models();
else if (command === "probe")
  await probe(flagValue("--model"), flagValue("--variants")?.split(","));
else if (command === "refresh") await refresh();
else
  fail(
    "usage: openai-subscription.ts <login|models|probe [--model <slug>] [--variants <names>]|refresh>"
  );
