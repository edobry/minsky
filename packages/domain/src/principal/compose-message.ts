/**
 * Writes the closing message for the principal from an agent's sheet of facts (mt#6125).
 *
 * The writer is the unmodified `claude` CLI in print mode, on the subscription the machine is
 * signed in to. It gets the tested instructions (`compose-instructions.ts`), the sheet and the
 * last messages, and nothing else: no tools, no MCP servers, no settings, an empty directory.
 *
 * Billing: the child's environment is an allowlist without `ANTHROPIC_API_KEY` or any other
 * provider variable, so no metered key reaches the CLI through the environment. Which account the
 * CLI's own stored sign-in bills is not checked here. There is no second path. When the run fails,
 * the answer is "not composed" and the agent posts its own message.
 *
 * The run cannot start this feature again and leaves no chat behind: without settings no hook
 * runs, without MCP servers it cannot call `principal.compose`, and with
 * `--no-session-persistence` no transcript is written.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "../errors/index";
import { buildComposeArgv, buildComposeInput, type ComposeSheet } from "./compose-instructions";
import {
  parseLastMessages,
  verifyLastMessages,
  type LastMessagesCheck,
  type VisibleChatEvidence,
} from "./visible-chat";
import type { VisibleChatReader } from "./visible-transcript";

/** The agent is answered after this long, composed or not. */
export const COMPOSE_TIMEOUT_MS = 45_000;

const CLAUDE_BIN = "claude";
const DETAIL_LIMIT = 300;
const MS_PER_SECOND = 1000;
export const COMPOSE_LOG_EVENT = "principal.compose";

/**
 * What the child may inherit: enough to find the CLI and its sign-in. The same list the reviewer
 * uses for its subscription runs (`services/reviewer/src/claude-cli-provider.ts`), repeated here
 * because this package cannot import from a service.
 */
export const COMPOSE_CHILD_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const;

export function buildComposeChildEnv(
  env: Record<string, string | undefined>
): Record<string, string> {
  const child: Record<string, string> = {};
  for (const name of COMPOSE_CHILD_ENV_ALLOWLIST) {
    const value = env[name];
    if (value !== undefined && value !== "") child[name] = value;
  }
  return child;
}

export interface ComposeRunRequest {
  argv: string[];
  stdin: string;
  env: Record<string, string>;
  cwd: string;
  timeoutMs: number;
  /** Fires when the caller gives up on the call. */
  signal?: AbortSignal;
}

export interface ComposeRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Set when the run was ended from outside; its output is then not used. */
  stopped: "timeout" | "cancelled" | null;
}

export type ComposeRunner = (request: ComposeRunRequest) => Promise<ComposeRunResult>;

export type ComposeFailureReason =
  | "timeout"
  | "cancelled"
  | "could-not-start"
  | "cli-failed"
  | "bad-output"
  | "empty-message";

/** One line per call. No part of the sheet or of the message is in it. */
export interface ComposeLogFields {
  event: typeof COMPOSE_LOG_EVENT;
  at: string;
  chat: string | null;
  result: "composed" | ComposeFailureReason;
  seconds: number;
  /** Null when the CLI reported no usage, for example when it never answered. */
  inputTokens: number | null;
  outputTokens: number | null;
  model: string | null;
}

export interface ComposeDeps {
  run: ComposeRunner;
  env: Record<string, string | undefined>;
  makeWorkDir: () => Promise<string>;
  removeWorkDir: (dir: string) => Promise<void>;
  now: () => number;
  logEvent: (fields: ComposeLogFields) => void;
  /** Restricted to the named conversation. Missing means evidence is unavailable. */
  readVisibleChat?: VisibleChatReader;
}

export interface ComposeRequest {
  sheet: ComposeSheet;
  lastMessages: string;
  /** The chat the message is for. Drives visible-chat verification and is logged. */
  conversationId?: string;
  signal?: AbortSignal;
}

export type ComposeResult =
  | {
      composed: true;
      message: string;
      seconds: number;
      inputTokens: number;
      outputTokens: number;
      model: string | null;
      lastMessagesCheck?: LastMessagesCheck;
    }
  | {
      composed: false;
      reason: ComposeFailureReason;
      detail: string;
      seconds: number;
      /** What the CLI reported before the run failed; null when it reported nothing. */
      inputTokens: number | null;
      outputTokens: number | null;
      model: string | null;
      lastMessagesCheck?: LastMessagesCheck;
    };

/** The part of a started process the run needs. */
export interface ComposeChild {
  exited: Promise<number>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  kill(signal: "SIGKILL"): void;
}

export type ComposeSpawn = (request: ComposeRunRequest) => ComposeChild;

const NOT_RUN = { exitCode: null, stdout: "", stderr: "" } as const;

/**
 * A run that ends at the deadline or when the caller gives up, whichever process `spawn` starts.
 * A call that was given up before it began starts nothing.
 */
export function createComposeRunner(spawn: ComposeSpawn): ComposeRunner {
  return async (request) => {
    if (request.signal?.aborted) return { ...NOT_RUN, stopped: "cancelled" };
    const child = spawn(request);
    const { promise: stopped, resolve: stop } = Promise.withResolvers<"timeout" | "cancelled">();
    const end = (why: "timeout" | "cancelled") => {
      child.kill("SIGKILL");
      // Answer now, not when the output closes: something the CLI started can hold it open.
      stop(why);
    };
    const cancel = () => end("cancelled");
    const deadline = setTimeout(() => end("timeout"), request.timeoutMs);
    request.signal?.addEventListener("abort", cancel, { once: true });
    const finished = Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    try {
      const outcome = await Promise.race([finished, stopped]);
      if (typeof outcome === "string") {
        // intentional-swallow: the run was ended on purpose and its output is not used.
        finished.catch(() => undefined);
        return { ...NOT_RUN, stopped: outcome };
      }
      const [exitCode, stdout, stderr] = outcome;
      return { exitCode, stdout, stderr, stopped: null };
    } finally {
      clearTimeout(deadline);
      request.signal?.removeEventListener("abort", cancel);
    }
  };
}

/** The real run: the `claude` CLI. */
export const runComposeCli: ComposeRunner = createComposeRunner((request) =>
  Bun.spawn([CLAUDE_BIN, ...request.argv], {
    cwd: request.cwd,
    env: request.env,
    stdin: new Blob([request.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  })
);

export function createRealComposeDeps(): ComposeDeps {
  return {
    run: runComposeCli,
    env: process.env,
    makeWorkDir: () => mkdtemp(join(tmpdir(), "minsky-compose-")),
    removeWorkDir: (dir) => rm(dir, { recursive: true, force: true }),
    now: Date.now,
    logEvent: (fields) => log.info(COMPOSE_LOG_EVENT, { ...fields }),
  };
}

interface CliAnswer {
  isError: boolean;
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** The model the CLI says it ran, which is not necessarily the one asked for. */
  model: string | null;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** The CLI prints one JSON object, or a list whose last entry is the result. */
export function parseComposeOutput(stdout: string): CliAnswer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // intentional-swallow: output that is not JSON is reported as "bad-output" by the caller.
    return null;
  }
  const last: unknown = Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed;
  if (typeof last !== "object" || last === null) return null;
  const answer = last as Record<string, unknown>;
  const usage =
    typeof answer["usage"] === "object" && answer["usage"] !== null
      ? (answer["usage"] as Record<string, unknown>)
      : {};
  return {
    isError: answer["is_error"] === true,
    text: typeof answer["result"] === "string" ? answer["result"] : "",
    inputTokens:
      count(usage["input_tokens"]) +
      count(usage["cache_creation_input_tokens"]) +
      count(usage["cache_read_input_tokens"]),
    outputTokens: count(usage["output_tokens"]),
    model: modelsRun(answer["modelUsage"]),
  };
}

function modelsRun(modelUsage: unknown): string | null {
  if (typeof modelUsage !== "object" || modelUsage === null) return null;
  return Object.keys(modelUsage).sort().join(", ") || null;
}

function short(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > DETAIL_LIMIT ? `${oneLine.slice(0, DETAIL_LIMIT)}…` : oneLine;
}

type Outcome =
  | { ok: true; message: string; inputTokens: number; outputTokens: number; model: string | null }
  | {
      ok: false;
      reason: ComposeFailureReason;
      detail: string;
      inputTokens: number | null;
      outputTokens: number | null;
      model: string | null;
    };

/** `answer` is what the CLI reported, when it reported anything: a failed run can have used tokens. */
function fail(reason: ComposeFailureReason, detail: string, answer?: CliAnswer | null): Outcome {
  return {
    ok: false,
    reason,
    detail,
    inputTokens: answer ? answer.inputTokens : null,
    outputTokens: answer ? answer.outputTokens : null,
    model: answer ? answer.model : null,
  };
}

function readRun(run: ComposeRunResult): Outcome {
  if (run.stopped === "timeout") {
    return fail("timeout", `no answer within ${COMPOSE_TIMEOUT_MS / MS_PER_SECOND} seconds`);
  }
  if (run.stopped === "cancelled") return fail("cancelled", "the call was cancelled");
  const answer = parseComposeOutput(run.stdout);
  if (answer?.isError) {
    return fail("cli-failed", short(answer.text) || "the CLI reported an error", answer);
  }
  if (run.exitCode !== 0) {
    const detail = short(run.stderr) || `the CLI exited with code ${run.exitCode}`;
    return fail("cli-failed", detail, answer);
  }
  if (!answer) return fail("bad-output", "the CLI's output was not the expected JSON");
  const message = answer.text.trim();
  if (message === "") return fail("empty-message", "the writer returned no text", answer);
  return {
    ok: true,
    message,
    inputTokens: answer.inputTokens,
    outputTokens: answer.outputTokens,
    model: answer.model,
  };
}

async function evidenceFor(
  request: ComposeRequest,
  deps: ComposeDeps
): Promise<VisibleChatEvidence> {
  if (request.signal?.aborted) return { status: "unavailable", reason: "cancelled" };
  const conversationId = request.conversationId?.trim();
  if (!conversationId) return { status: "unavailable", reason: "no conversation id" };
  if (!deps.readVisibleChat) return { status: "unavailable", reason: "no evidence reader" };
  return deps.readVisibleChat(conversationId);
}

async function verifiedRequest(
  request: ComposeRequest,
  deps: ComposeDeps
): Promise<{ request: ComposeRequest; check?: LastMessagesCheck }> {
  const hasAssistant = parseLastMessages(request.lastMessages).some(
    (entry) => entry.role === "assistant"
  );
  if (!hasAssistant) return { request };
  const verified = verifyLastMessages(request.lastMessages, await evidenceFor(request, deps));
  return {
    request: { ...request, lastMessages: verified.forWriter },
    check: verified.check,
  };
}

async function runWriter(request: ComposeRequest, deps: ComposeDeps): Promise<Outcome> {
  let workDir: string;
  try {
    workDir = await deps.makeWorkDir();
  } catch (err) {
    log.warn("principal.compose: no working directory", { error: getLoggableErrorSummary(err) });
    return fail("could-not-start", "could not create a working directory");
  }
  try {
    const run = await deps.run({
      argv: buildComposeArgv(),
      stdin: buildComposeInput(request.sheet, request.lastMessages),
      env: buildComposeChildEnv(deps.env),
      cwd: workDir,
      timeoutMs: COMPOSE_TIMEOUT_MS,
      ...(request.signal ? { signal: request.signal } : {}),
    });
    return readRun(run);
  } catch (err) {
    if (request.signal?.aborted) return fail("cancelled", "the call was cancelled");
    log.warn("principal.compose: the CLI did not start", { error: getLoggableErrorSummary(err) });
    return fail("could-not-start", `the ${CLAUDE_BIN} CLI could not be started on this machine`);
  } finally {
    try {
      await deps.removeWorkDir(workDir);
    } catch (err) {
      log.warn("principal.compose: working directory not removed", {
        error: getLoggableErrorSummary(err),
      });
    }
  }
}

/**
 * Never throws: every failure is a `composed: false` result with its reason, and one log line is
 * written either way.
 */
export async function composeMessage(
  request: ComposeRequest,
  deps: ComposeDeps
): Promise<ComposeResult> {
  const startedMs = deps.now();
  const verified = await verifiedRequest(request, deps);
  const outcome = await runWriter(verified.request, deps);
  const seconds = Math.round((deps.now() - startedMs) / 100) / 10;
  deps.logEvent({
    event: COMPOSE_LOG_EVENT,
    at: new Date(startedMs).toISOString(),
    chat: request.conversationId ?? null,
    result: outcome.ok ? "composed" : outcome.reason,
    seconds,
    inputTokens: outcome.inputTokens,
    outputTokens: outcome.outputTokens,
    model: outcome.model,
  });
  const check = verified.check ? { lastMessagesCheck: verified.check } : {};
  if (!outcome.ok) {
    return {
      composed: false,
      reason: outcome.reason,
      detail: outcome.detail,
      seconds,
      inputTokens: outcome.inputTokens,
      outputTokens: outcome.outputTokens,
      model: outcome.model,
      ...check,
    };
  }
  return {
    composed: true,
    message: outcome.message,
    seconds,
    inputTokens: outcome.inputTokens,
    outputTokens: outcome.outputTokens,
    model: outcome.model,
    ...check,
  };
}
