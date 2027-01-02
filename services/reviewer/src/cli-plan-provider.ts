/**
 * Gemini and Grok reviews on the operator's own CLI plans, through the unmodified
 * `agy` and `grok` programs.
 *
 * Isolation matches the Claude CLI path: an empty scratch directory, an allowlisted
 * environment, and schema-constrained output. Metered API keys are withheld so a
 * review cannot fall back to paid usage.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import {
  buildReviewOutputSchema,
  mapStructuredOutput,
  spawnProviderChild,
  structuredOutputInstructions,
  type ClaudeReviewResult,
  type ClaudeReviewUsage,
  type ClaudeScratch,
} from "./claude-cli-provider";
import { SubscriptionSignInError, SubscriptionUsageLimitError } from "./subscription-limit-error";

const ERROR_TEXT_LIMIT = 2000;
const USAGE_LIMIT_TEXT = /usage limit|limit reached|out of (extra )?usage|rate limit|quota/i;
const NO_SIGN_IN_TEXT =
  /authentication required|not logged in|not signed in|please (log|sign) in|unauthenticated/i;

export const CLI_CHILD_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
] as const;

export function buildCliChildEnv(env: Record<string, string | undefined>): Record<string, string> {
  const child: Record<string, string> = {};
  for (const name of CLI_CHILD_ENV_ALLOWLIST) {
    const value = env[name];
    if (value !== undefined && value !== "") child[name] = value;
  }
  // The pod's HOME is /tmp, which is empty after a restart. Sign-in files live on /state.
  if (child.XDG_CONFIG_HOME === "/state") child.HOME = "/state";
  return child;
}

export function buildAgyArgv(
  model: string,
  schemaJson: string,
  printTimeout: string,
  prompt: string
): string[] {
  // `-p` takes the next argument as the prompt. A bare `-p` would swallow `--model`.
  return [
    `-p=${prompt}`,
    "--model",
    model,
    "--sandbox",
    "--disable-slash-commands",
    "--output-format",
    "json",
    "--json-schema",
    schemaJson,
    "--print-timeout",
    printTimeout,
  ];
}

export function buildGrokArgv(model: string, systemPromptFile: string): string[] {
  // Cursor-managed Grok inference rejects --json-schema (live probe 2027-01-02).
  // The prompt already asks for the review schema; the parser reads JSON from the text.
  return [
    "--no-auto-update",
    "-p",
    "--model",
    model,
    "--system-prompt-file",
    systemPromptFile,
    "--output-format",
    "json",
    "--disable-web-search",
    "--no-memory",
    "--no-subagents",
    "--permission-mode",
    "plan",
  ];
}

export interface CliRunRequest {
  argv: string[];
  stdin: string;
  env: Record<string, string>;
  cwd: string;
  signal?: AbortSignal;
}

export interface CliRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type CliRunner = (request: CliRunRequest) => Promise<CliRunResult>;

export interface CliPlanReviewRequest {
  provider: "google" | "grok";
  program: "agy" | "grok";
  model: string;
  systemPrompt: string;
  userPrompt: string;
  timeoutMs: number;
  env?: Record<string, string | undefined>;
  runner?: CliRunner;
  scratch?: ClaudeScratch;
}

interface CliJsonResult {
  status?: string;
  is_error?: boolean;
  error?: string;
  result?: unknown;
  text?: unknown;
  response?: unknown;
  structured_output?: unknown;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_tokens?: number;
    cache_read_input_tokens?: number;
    cached_tokens?: number;
    total_tokens?: number;
  };
}

function usageOf(result: CliJsonResult): ClaudeReviewUsage {
  const usage = result.usage ?? {};
  const cachedTokens =
    usage.cache_read_tokens ?? usage.cache_read_input_tokens ?? usage.cached_tokens ?? 0;
  const promptTokens = (usage.input_tokens ?? 0) + cachedTokens;
  const completionTokens = usage.output_tokens ?? 0;
  return {
    promptTokens,
    completionTokens,
    cachedTokens,
    totalTokens: usage.total_tokens ?? promptTokens + completionTokens,
  };
}

function jsonFromText(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed;
  } catch {
    // intentional-swallow: a non-JSON text field is returned as-is for the mapper to reject.
    return value;
  }
}

function structuredOf(parsed: CliJsonResult): unknown {
  if (parsed.structured_output !== undefined) return parsed.structured_output;
  if (parsed.result !== undefined) return jsonFromText(parsed.result);
  if (parsed.text !== undefined) return jsonFromText(parsed.text);
  if (parsed.response !== undefined) return jsonFromText(parsed.response);
  return parsed;
}

function parseResult(
  provider: "google" | "grok",
  run: CliRunResult
): { structured: unknown; usage: ClaudeReviewUsage } {
  let parsed: CliJsonResult | undefined;
  try {
    parsed = JSON.parse(run.stdout) as CliJsonResult;
  } catch {
    // intentional-swallow: a non-JSON stdout is reported below with the exit code and stderr.
    parsed = undefined;
  }
  const detail = safeTruncate(
    (typeof parsed?.error === "string" && parsed.error) || run.stderr || run.stdout,
    ERROR_TEXT_LIMIT,
    "head"
  );
  const failed =
    run.exitCode !== 0 ||
    parsed === undefined ||
    parsed.is_error === true ||
    (parsed.status !== undefined && parsed.status !== "SUCCESS");
  if (!failed && parsed) return { structured: structuredOf(parsed), usage: usageOf(parsed) };
  if (USAGE_LIMIT_TEXT.test(detail)) {
    throw new SubscriptionUsageLimitError(provider, "usage_limit_text", detail);
  }
  if (NO_SIGN_IN_TEXT.test(detail)) {
    throw new SubscriptionSignInError(provider, detail);
  }
  throw new Error(`${provider} CLI review run failed (exit ${run.exitCode}): ${detail}`);
}

const realScratch: ClaudeScratch = {
  makeDir: () => mkdtemp(join(tmpdir(), "minsky-reviewer-cli-plan-")),
  writeFile: (path, content) => writeFile(path, content, { mode: 0o600 }),
  remove: async (dir) => {
    await rm(dir, { recursive: true, force: true });
  },
};

function spawnCli(program: string, request: CliRunRequest): Promise<CliRunResult> {
  const child = spawnProviderChild(program, request);
  return Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]).then(([stdout, stderr, exitCode]) => ({ exitCode, stdout, stderr }));
}

function printTimeout(timeoutMs: number): string {
  const minutes = Math.max(1, Math.ceil(timeoutMs / 60_000));
  return `${minutes}m`;
}

export async function runCliPlanReview(request: CliPlanReviewRequest): Promise<ClaudeReviewResult> {
  const scratch = request.scratch ?? realScratch;
  const cwd = await scratch.makeDir();
  const schemaJson = JSON.stringify(buildReviewOutputSchema());
  const systemPrompt = `${request.systemPrompt}\n\n${structuredOutputInstructions(false)}\n`;
  try {
    const systemPromptFile = join(cwd, "system-prompt.md");
    await scratch.writeFile(systemPromptFile, systemPrompt);
    const argv =
      request.program === "agy"
        ? buildAgyArgv(
            request.model,
            schemaJson,
            printTimeout(request.timeoutMs),
            `${systemPrompt}\n${request.userPrompt}`
          )
        : buildGrokArgv(request.model, systemPromptFile);
    const runner = request.runner ?? ((run) => spawnCli(request.program, run));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), request.timeoutMs);
    const startedAt = Date.now();
    try {
      const run = await runner({
        argv,
        // Cursor-managed Grok ignores --system-prompt-file, so the constitution rides on stdin.
        stdin:
          request.program === "grok"
            ? `${systemPrompt}\n${request.userPrompt}`
            : request.userPrompt,
        env: buildCliChildEnv(request.env ?? process.env),
        cwd,
        signal: controller.signal,
      });
      const parsed = parseResult(request.provider, run);
      const toolCalls = mapStructuredOutput(parsed.structured);
      const conclude = toolCalls.find((call) => call.name === "conclude_review");
      return {
        text: conclude?.name === "conclude_review" ? conclude.args.summary : "",
        toolCalls,
        usage: parsed.usage,
        concludeReviewGuard: { rejectionCount: 0, boundExhausted: false },
        runLatenciesMs: [Date.now() - startedAt],
      };
    } catch (err) {
      if (controller.signal.aborted) {
        throw new Error(`${request.program} CLI review run timed out after ${request.timeoutMs}ms`);
      }
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new SubscriptionSignInError(
          request.provider,
          `${request.program} CLI not found on PATH`
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await scratch.remove(cwd);
  }
}
