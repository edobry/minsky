/**
 * Chat Completions over the Responses API, for OpenAI plan usage.
 *
 * The review loop speaks Chat Completions. Plan usage ("Sign in with ChatGPT") is only
 * served by the Responses API, streamed, with `store: false`. This client exposes the one
 * method the loop calls — `chat.completions.create` — and translates each call: request
 * out to a Responses body, the event stream back into a `ChatCompletion`.
 *
 * Route rules this encodes, each measured or documented for plan usage:
 *  - system text travels as `instructions`; system-role input items are rejected;
 *  - `max_completion_tokens` and `prompt_cache_retention` are not accepted, so both drop;
 *  - function tools are declared at the top level of `tools`. A tool inside a namespace
 *    cannot be pinned by `tool_choice`, and the forced passes pin a tool.
 *
 * Not carried between rounds: the model's reasoning items. Function calls are replayed by
 * `call_id` only, so each round reasons afresh.
 *
 * Cache affinity: per the Codex CLI source (`openai/codex`, `codex-rs/core/src/client.rs`),
 * the ChatGPT backend derives prompt-cache affinity from a `session-id` request header and
 * may return an `x-codex-turn-state` token for sticky routing within a turn. Each client is
 * one session, as Codex does it: it sends its own id as both `session-id` and
 * `prompt_cache_key`, replacing the caller's shared key, and once a response carries a
 * turn-state token it replays that token on every later request. Why caching was low
 * without these is not established; that sending them raised the cached share was measured
 * (see the reviewer README).
 */
import { randomUUID } from "node:crypto";
import type OpenAI from "openai";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { sleep } from "@minsky/shared/sleep";
import {
  OPENAI_SUBSCRIPTION_API_BASE,
  type SubscriptionTokenSource,
} from "./openai-subscription-auth";
import { SDK_DEFAULT_MAX_RETRIES, retryDelayMs, shouldRetryResponse } from "./openai-retry-policy";
import { SubscriptionTokenError, SubscriptionUsageLimitError } from "./subscription-limit-error";

type ChatCompletion = OpenAI.Chat.Completions.ChatCompletion;
type ChatMessageParam = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type ChatTool = OpenAI.Chat.Completions.ChatCompletionTool;
type ChatToolChoice = OpenAI.Chat.Completions.ChatCompletionToolChoiceOption;

/** The request fields the review loop sends. Unlisted Chat Completions fields are not translated. */
export interface ReviewerChatCreateParams {
  model: string;
  messages: ChatMessageParam[];
  tools?: ChatTool[];
  tool_choice?: ChatToolChoice;
  reasoning_effort?: OpenAI.Chat.Completions.ChatCompletionCreateParams["reasoning_effort"];
  max_completion_tokens?: number;
  prompt_cache_key?: string;
  prompt_cache_retention?: string;
}

/** The slice of the OpenAI client the review loop uses. `OpenAI` itself satisfies it. */
export interface ReviewerChatClient {
  chat: {
    completions: {
      create(
        body: ReviewerChatCreateParams,
        options?: { signal?: AbortSignal }
      ): Promise<ChatCompletion>;
    };
  };
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const PROVIDER_LABEL = "openai";
const FUNCTION_TYPE = "function";
const ERROR_BODY_LIMIT = 2000;
const HTTP_UNAUTHORIZED = 401;
const USAGE_LIMIT_CODES = new Set([
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_usage_unavailable",
]);

const EVENT_OUTPUT_ITEM_DONE = "response.output_item.done";
const EVENT_COMPLETED = "response.completed";
const EVENT_INCOMPLETE = "response.incomplete";
const EVENT_FAILED = "response.failed";
const EVENT_ERROR = "error";

type ResponsesInputItem =
  | { role: "user" | "assistant"; content: string }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string };

interface ResponsesFunctionTool {
  type: typeof FUNCTION_TYPE;
  name: string;
  description?: string;
  parameters?: unknown;
  strict?: boolean | null;
}

export interface ResponsesRequestBody {
  model: string;
  store: false;
  stream: true;
  instructions?: string;
  input: ResponsesInputItem[];
  tools?: ResponsesFunctionTool[];
  tool_choice?: string | { type: typeof FUNCTION_TYPE; name: string };
  reasoning?: { effort: string };
  prompt_cache_key?: string;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: { type?: string; text?: string }) =>
      part.type === "text" ? (part.text ?? "") : ""
    )
    .join("");
}

/** Translate a Chat Completions request into a plan-usage Responses request body. */
export function toResponsesRequest(params: ReviewerChatCreateParams): ResponsesRequestBody {
  const instructions: string[] = [];
  const input: ResponsesInputItem[] = [];

  for (const message of params.messages) {
    if (message.role === "system" || message.role === "developer") {
      instructions.push(textOf(message.content));
    } else if (message.role === "user") {
      input.push({ role: "user", content: textOf(message.content) });
    } else if (message.role === "assistant") {
      const text = textOf(message.content);
      if (text.length > 0) input.push({ role: "assistant", content: text });
      for (const call of message.tool_calls ?? []) {
        input.push({
          type: "function_call",
          call_id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
      }
    } else if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: message.tool_call_id,
        output: textOf(message.content),
      });
    }
  }

  const body: ResponsesRequestBody = { model: params.model, store: false, stream: true, input };
  if (instructions.length > 0) body.instructions = instructions.join("\n\n");
  if (params.tools && params.tools.length > 0) {
    body.tools = params.tools.map((tool) => ({
      type: FUNCTION_TYPE,
      name: tool.function.name,
      description: tool.function.description,
      parameters: tool.function.parameters,
      ...(tool.function.strict === undefined ? {} : { strict: tool.function.strict }),
    }));
  }
  if (typeof params.tool_choice === "string") {
    body.tool_choice = params.tool_choice;
  } else if (params.tool_choice?.type === FUNCTION_TYPE) {
    body.tool_choice = { type: FUNCTION_TYPE, name: params.tool_choice.function.name };
  }
  if (params.reasoning_effort) body.reasoning = { effort: params.reasoning_effort };
  if (params.prompt_cache_key) body.prompt_cache_key = params.prompt_cache_key;
  return body;
}

interface ResponsesOutputItem {
  type?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: Array<{ type?: string; text?: string }>;
}

interface ResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  input_tokens_details?: { cached_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
}

export interface ResponsesStreamEvent {
  type?: string;
  code?: string;
  message?: string;
  item?: ResponsesOutputItem;
  response?: {
    id?: string;
    usage?: ResponsesUsage;
    error?: { code?: string; message?: string } | null;
    incomplete_details?: { reason?: string } | null;
  };
}

/** Parse a server-sent-events body into its JSON `data:` payloads. Non-JSON frames are skipped. */
export function parseSseEvents(text: string): ResponsesStreamEvent[] {
  const events: ResponsesStreamEvent[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("");
    if (!data || data === "[DONE]") continue;
    try {
      events.push(JSON.parse(data) as ResponsesStreamEvent);
    } catch {
      // intentional-swallow: a keep-alive or malformed frame carries no event; a stream
      // with no terminal event is rejected by foldResponsesStream.
    }
  }
  return events;
}

function failure(code: string | undefined, message: string | undefined): Error {
  if (code && USAGE_LIMIT_CODES.has(code)) {
    return new SubscriptionUsageLimitError(PROVIDER_LABEL, code, message);
  }
  return new Error(`OpenAI Responses stream failed (${code ?? "unknown"}): ${message ?? ""}`);
}

/**
 * Fold a completed Responses event stream into a ChatCompletion.
 *
 * Throws when the stream reports failure or ends without a terminal event: a partial
 * stream is not a review round.
 */
export function foldResponsesStream(
  events: ResponsesStreamEvent[],
  model: string,
  nowMs: number = Date.now()
): ChatCompletion {
  const terminal = events
    .filter((event) =>
      [EVENT_COMPLETED, EVENT_INCOMPLETE, EVENT_FAILED, EVENT_ERROR].includes(event.type ?? "")
    )
    .at(-1);
  if (!terminal) throw new Error("OpenAI Responses stream ended without a terminal event");
  if (terminal.type === EVENT_ERROR) throw failure(terminal.code, terminal.message);
  if (terminal.type === EVENT_FAILED) {
    throw failure(terminal.response?.error?.code, terminal.response?.error?.message);
  }

  const items = events
    .filter((event) => event.type === EVENT_OUTPUT_ITEM_DONE && event.item)
    .map((event) => event.item as ResponsesOutputItem);
  const text = items
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content ?? [])
    .map((part) => (part.type === "output_text" ? (part.text ?? "") : ""))
    .join("");
  const toolCalls = items
    .filter((item) => item.type === "function_call")
    .map((item) => ({
      id: item.call_id ?? "",
      type: FUNCTION_TYPE,
      function: { name: item.name ?? "", arguments: item.arguments ?? "" },
    }));

  const usage = terminal.response?.usage;
  const promptTokens = usage?.input_tokens ?? 0;
  const completionTokens = usage?.output_tokens ?? 0;
  const finishReason =
    terminal.type === EVENT_INCOMPLETE ? "length" : toolCalls.length > 0 ? "tool_calls" : "stop";

  return {
    id: terminal.response?.id ?? "",
    object: "chat.completion",
    created: Math.floor(nowMs / 1000),
    model,
    choices: [
      {
        index: 0,
        finish_reason: finishReason,
        logprobs: null,
        message: {
          role: "assistant",
          content: text.length > 0 ? text : null,
          refusal: null,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: usage?.total_tokens ?? promptTokens + completionTokens,
      prompt_tokens_details: { cached_tokens: usage?.input_tokens_details?.cached_tokens ?? 0 },
      completion_tokens_details: {
        reasoning_tokens: usage?.output_tokens_details?.reasoning_tokens ?? 0,
      },
    },
  } as ChatCompletion;
}

/** The usage-limit code in a JSON error body, if that is what the body reports. */
function usageLimitCode(body: string): string | undefined {
  try {
    const code = (JSON.parse(body) as { error?: { code?: string } }).error?.code;
    return code && USAGE_LIMIT_CODES.has(code) ? code : undefined;
  } catch {
    // intentional-swallow: a non-JSON error body is reported verbatim by the caller.
    return undefined;
  }
}

/** One retry the client is about to make. `status` is null when no response arrived. */
export interface ResponsesRetryInfo {
  /** 1-based: 1 is the first retry. */
  retry: number;
  status: number | null;
  delayMs: number;
}

export interface ResponsesClientOptions {
  /** Retries after the first attempt. Defaults to the SDK's 2; 0 disables them. */
  maxRetries?: number;
  onRetry?: (info: ResponsesRetryInfo) => void;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** This client's session id. Defaults to a random UUID. */
  sessionId?: string;
  /**
   * Called once, after the first successful response, with whether that response carried
   * a turn-state token. A token arriving on a later response is still captured.
   */
  onFirstResponse?: (info: { turnStateReceived: boolean }) => void;
}

const SESSION_ID_HEADER = "session-id";
const TURN_STATE_HEADER = "x-codex-turn-state";

type SendOutcome =
  | { kind: "response"; status: number; ok: boolean; headers: Headers; text: string }
  | { kind: "connection"; error: unknown };

const defaultSleep = sleep;

/**
 * A chat client backed by plan usage. A 401 triggers exactly one forced token refresh,
 * which does not count against the retries below.
 *
 * Retries follow the OpenAI SDK's rules (see `openai-retry-policy.ts`): a request that
 * yields no response, or a 408 / 409 / 429 / 5xx, is sent again after a backoff. Never
 * retried: a caller abort, a plan usage limit (waiting does not restore it), and a stream
 * that arrives with HTTP 200 and then reports a failure.
 */
export function createResponsesChatClient(
  tokens: SubscriptionTokenSource,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
  options: ResponsesClientOptions = {}
): ReviewerChatClient {
  const maxRetries = options.maxRetries ?? SDK_DEFAULT_MAX_RETRIES;
  const sleep = options.sleep ?? defaultSleep;
  const sessionId = options.sessionId ?? randomUUID();
  let turnState: string | null = null;
  let firstResponseSeen = false;

  function noteResponse(headers: Headers): void {
    if (turnState === null) turnState = headers.get(TURN_STATE_HEADER);
    if (firstResponseSeen) return;
    firstResponseSeen = true;
    options.onFirstResponse?.({ turnStateReceived: turnState !== null });
  }

  async function send(
    body: ResponsesRequestBody,
    token: string,
    signal: AbortSignal | undefined
  ): Promise<SendOutcome> {
    try {
      const response = await fetchImpl(`${OPENAI_SUBSCRIPTION_API_BASE}/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          [SESSION_ID_HEADER]: sessionId,
          ...(turnState === null ? {} : { [TURN_STATE_HEADER]: turnState }),
        },
        body: JSON.stringify(body),
        signal,
      });
      // The body is read here so a connection dropped mid-stream counts as no response.
      const text = await response.text();
      return {
        kind: "response",
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        text,
      };
    } catch (error) {
      return { kind: "connection", error };
    }
  }

  return {
    chat: {
      completions: {
        async create(params, requestOptions) {
          const body = { ...toResponsesRequest(params), prompt_cache_key: sessionId };
          const signal = requestOptions?.signal;
          let token = await tokens.getAccessToken();
          let refreshed = false;

          for (let attempt = 0; ; attempt += 1) {
            let outcome = await send(body, token, signal);
            if (outcome.kind === "response" && outcome.status === HTTP_UNAUTHORIZED && !refreshed) {
              refreshed = true;
              token = await tokens.forceRefresh();
              outcome = await send(body, token, signal);
            }

            if (outcome.kind === "response" && outcome.ok) {
              noteResponse(outcome.headers);
              return foldResponsesStream(parseSseEvents(outcome.text), params.model);
            }
            if (outcome.kind === "response") {
              const limitCode = usageLimitCode(outcome.text);
              if (limitCode) throw new SubscriptionUsageLimitError(PROVIDER_LABEL, limitCode);
            }

            const retryable =
              outcome.kind === "connection" || shouldRetryResponse(outcome.status, outcome.headers);
            if (!retryable || attempt >= maxRetries || signal?.aborted) {
              if (outcome.kind === "connection") throw outcome.error;
              const message = `OpenAI Responses request failed (HTTP ${outcome.status}): ${safeTruncate(outcome.text, ERROR_BODY_LIMIT, "head")}`;
              throw outcome.status === HTTP_UNAUTHORIZED
                ? new SubscriptionTokenError(message)
                : new Error(message);
            }

            const delayMs = retryDelayMs(
              attempt,
              outcome.kind === "response" ? outcome.headers : undefined,
              options.random
            );
            options.onRetry?.({
              retry: attempt + 1,
              status: outcome.kind === "response" ? outcome.status : null,
              delayMs,
            });
            await sleep(delayMs);
          }
        },
      },
    },
  };
}
