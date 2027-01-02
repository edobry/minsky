/**
 * Claude reviews on the operator's own Claude subscription, through the unmodified
 * `claude` CLI in print mode.
 *
 * The CLI has no way to pin a tool call, so the review comes back as one
 * schema-constrained object (`--json-schema`). Each part of that object is validated by
 * the same parser the OpenAI path uses and becomes the same `ReviewToolCall`s, so
 * everything downstream of the provider is shared.
 *
 * Isolation: the child runs in an empty temp directory with built-in tools off, no
 * settings sources and no MCP servers, and receives an allowlisted environment. No file
 * tools: the reviewer sees the prompt and nothing else.
 */
import { currentLogger } from "./logger";
import { providerDeadline, providerReview } from "./review-drain";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import {
  CONCLUDE_REVIEW_GUARD_CORRECTIVE_MESSAGE,
  evaluateConcludeReviewCall,
} from "./conclude-review-guard";
import type { ClaudeEffort } from "./claude-effort";
import { type FileToolExecutor, startToolRelay, type ToolRelay } from "./claude-tool-relay";
import { LIST_DIRECTORY_TOOL, READ_FILE_TOOL } from "./file-tool-definitions";
import { OUTPUT_TOOL_DEFINITIONS, parseToolCall, type ReviewToolCall } from "./output-tools";
import { SubscriptionSignInError, SubscriptionUsageLimitError } from "./subscription-limit-error";

const PROVIDER_LABEL = "anthropic";
const CLAUDE_BIN = "claude";
const ERROR_TEXT_LIMIT = 2000;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SIGN_IN_REFUSED = 401;
const HTTP_ACCESS_REFUSED = 403;
const FINDING_TOOL = "submit_finding";
const SPEC_VERIFICATION_TOOL = "submit_spec_verification";
const DOC_IMPACT_TOOL = "submit_documentation_impact";
const CONCLUDE_TOOL = "conclude_review";

/** Name the MCP server is registered under; the CLI exposes its tools as `mcp__<name>__<tool>`. */
export const MCP_SERVER_NAME = "reviewer";
export const MCP_FILE_TOOL_NAMES = [READ_FILE_TOOL, LIST_DIRECTORY_TOOL].map(
  (tool) => `mcp__${MCP_SERVER_NAME}__${tool}`
);
const MCP_SERVER_SCRIPT = join(import.meta.dir, "claude-file-tools-mcp.ts");

/**
 * Environment variables the child may inherit. Everything else is withheld: the reviewer's
 * own environment carries the GitHub App key, the webhook secret and the database URL,
 * none of which the CLI needs. `ANTHROPIC_API_KEY` is deliberately absent, so the CLI
 * cannot fall back to metered API billing.
 */
export const CLAUDE_CHILD_ENV_ALLOWLIST = [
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

export function buildClaudeChildEnv(
  env: Record<string, string | undefined>
): Record<string, string> {
  const child: Record<string, string> = {};
  for (const name of CLAUDE_CHILD_ENV_ALLOWLIST) {
    const value = env[name];
    if (value !== undefined && value !== "") child[name] = value;
  }
  return child;
}

export { CLAUDE_EFFORTS, type ClaudeEffort } from "./claude-effort";

/**
 * Reasoning effort for a review run when REVIEWER_CLAUDE_EFFORT is unset. `medium` is what the
 * OpenAI path uses when it has no file tools, which is this path's situation.
 *
 * Measured on one 32K-character diff with claude-sonnet-4-6 (2026-12-16):
 *   low     55s    ~2,800 output tokens   4 findings
 *   medium  147s   ~8,200 output tokens   5 findings
 *   default 262s  ~16,000 output tokens   5 findings
 * Whether the extra findings are better ones was not assessed.
 */
export const DEFAULT_CLAUDE_EFFORT: ClaudeEffort = "medium";

/** Arguments for one isolated, schema-constrained print-mode run. Prompts are not in argv. */
export function buildClaudeArgv(
  model: string,
  systemPromptFile: string,
  schemaJson: string,
  effort: ClaudeEffort = DEFAULT_CLAUDE_EFFORT,
  mcpConfigFile?: string
): string[] {
  // File tools, when on: the one MCP server in the config file, and permission for exactly
  // its two tools. Built-in tools stay off either way.
  const fileTools = mcpConfigFile
    ? ["--mcp-config", mcpConfigFile, "--allowedTools", MCP_FILE_TOOL_NAMES.join(",")]
    : [];
  return [
    "-p",
    "--tools",
    "",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    ...fileTools,
    "--no-session-persistence",
    "--model",
    model,
    "--effort",
    effort,
    "--system-prompt-file",
    systemPromptFile,
    "--output-format",
    "json",
    "--json-schema",
    schemaJson,
  ];
}

function toolParameters(name: string): Record<string, unknown> {
  const definition = OUTPUT_TOOL_DEFINITIONS.find((tool) => tool.function.name === name);
  if (!definition) throw new Error(`Output tool "${name}" is not defined`);
  return definition.function.parameters;
}

/** The single object a review run must return, built from the output tools' own schemas. */
export function buildReviewOutputSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      findings: { type: "array", items: toolParameters(FINDING_TOOL) },
      spec_verifications: { type: "array", items: toolParameters(SPEC_VERIFICATION_TOOL) },
      documentation_impact: toolParameters(DOC_IMPACT_TOOL),
      conclude: toolParameters(CONCLUDE_TOOL),
    },
    required: ["findings", "spec_verifications", "documentation_impact", "conclude"],
    additionalProperties: false,
  };
}

/**
 * Appended to the system prompt. The shared prompt describes a prose review for a reviewer
 * without tools; this replaces only where the review is written.
 */
export const STRUCTURED_OUTPUT_INSTRUCTIONS = `## Output channel

Return the review through the structured output object. Prose outside it is discarded and is not posted to the pull request.

- \`findings\`: one entry per distinct issue. Use severity BLOCKING for issues that must be fixed before merge, NON-BLOCKING for nits and observations, PRE-EXISTING for issues this PR did not introduce. An empty array means you found nothing.
- \`spec_verifications\`: one entry per criterion of the task spec, when a spec is provided. An empty array when there is no spec.
- \`documentation_impact\`: your documentation-impact assessment. Always required.
- \`conclude\`: the event (APPROVE, REQUEST_CHANGES or COMMENT) and a summary. REQUEST_CHANGES requires at least one BLOCKING entry in \`findings\`.

`;

const NO_FILE_TOOLS_INSTRUCTIONS =
  "You cannot read files beyond what the prompt contains. Mark a claim that depends on code you cannot see as needing verification instead of asserting it.";

const FILE_TOOLS_INSTRUCTIONS = `The \`read_file\` and \`list_directory\` tools described above are available to you as \`${MCP_FILE_TOOL_NAMES[0]}\` and \`${MCP_FILE_TOOL_NAMES[1]}\`. They read the repository at this pull request's head commit. Use them to check a claim about code outside the diff before you assert it. Each returns a JSON envelope; \`{"ok":false,...}\` means the call failed and says why.`;

export function structuredOutputInstructions(fileTools: boolean): string {
  return `${STRUCTURED_OUTPUT_INSTRUCTIONS}${fileTools ? FILE_TOOLS_INSTRUCTIONS : NO_FILE_TOOLS_INSTRUCTIONS}`;
}

export interface ClaudeRunRequest {
  argv: string[];
  stdin: string;
  env: Record<string, string>;
  cwd: string;
  signal?: AbortSignal;
}

export interface ClaudeRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type ClaudeRunner = (request: ClaudeRunRequest) => Promise<ClaudeRunResult>;

// Scope the hard service deadline to the app that owns this review.
export function guardProviderChild(child: {
  exited: Promise<number>;
  kill: (signal: "SIGKILL") => void;
}): void {
  const signal = providerDeadline();
  if (!signal) return;
  const kill = () => child.kill("SIGKILL");
  const detach = () => signal.removeEventListener("abort", kill);
  signal.addEventListener("abort", kill, { once: true });
  child.exited.then(detach, detach);
}

/**
 * Delays between the re-checks of a group that answered EPERM. Under a load of 12 CLIs
 * with 6 helpers each on macOS, such a group was gone within 2ms (21 cases, 2026-12-22).
 */
const GROUP_RECHECK_DELAYS_MS = [10, 100, 1000];

/**
 * Returns the stop function for one CLI and its helpers. It never throws: it runs from
 * event listeners and unawaited promises, where a throw would end the whole server and
 * every review in it. What it cannot handle goes to `report`.
 */
export function providerTreeStopper(
  child: {
    pid: number;
    readonly exitCode: number | null;
    readonly signalCode: string | null;
    kill(signal: "SIGKILL"): void;
  },
  ownGroup: boolean,
  signalGroup: (pid: number, signal: "SIGKILL") => void,
  report: (err: unknown) => void,
  schedule: (run: () => void, ms: number) => void = setTimeout
): () => void {
  // The deadline, request abort and exit callback share one group. After
  // successful delivery the numeric group ID can disappear or be reused.
  let groupSignaled = false;
  let rechecking = false;
  const running = () => child.exitCode === null && child.signalCode === null;
  const codeOf = (err: unknown) => (err as { code?: string }).code;

  // macOS answers EPERM, not ESRCH, while the last members of a group are dying.
  // Ask again: a group that still cannot be signalled has survived.
  const recheck = ([delay, ...later]: number[], failure: unknown): void => {
    if (delay === undefined) {
      rechecking = false;
      report(failure);
      return;
    }
    rechecking = true;
    schedule(() => {
      try {
        signalGroup(-child.pid, "SIGKILL");
        groupSignaled = true;
      } catch (err) {
        if (codeOf(err) === "ESRCH") groupSignaled = true;
        else recheck(codeOf(err) === "EPERM" ? later : [], err);
      }
    }, delay);
  };

  return () => {
    if (groupSignaled || rechecking) return;
    if (ownGroup && child.pid > 1) {
      try {
        signalGroup(-child.pid, "SIGKILL");
        groupSignaled = true;
        return;
      } catch (err) {
        if (codeOf(err) === "EPERM" && !running()) {
          recheck(GROUP_RECHECK_DELAYS_MS, err);
          return;
        }
        // ESRCH: a CLI racing its own exit can already have released the group.
        if (codeOf(err) !== "ESRCH") report(err);
      }
    }
    try {
      if (running()) child.kill("SIGKILL");
    } catch (err) {
      report(err);
    }
  };
}

/**
 * Ends a CLI's process group when this process goes away without doing it, for example when it
 * is killed. The run would otherwise go on to its end and use the plan for a review that nobody
 * receives. Returns the function that calls the guard off, once the CLI has exited.
 *
 * The guard is a shell that waits to read from a pipe. Only this process holds the other end, so
 * the system wakes the guard at the moment this process ends, however it ends. It has a group of
 * its own, because whoever kills this process may kill its whole group.
 */
export function endGroupWithThisProcess(group: number): () => void {
  const guard = Bun.spawn(
    ["/bin/sh", "-c", 'read -r _; kill -s KILL -- "-$1"', "sh", String(group)],
    // See spawnProviderChild for `detached`.
    { detached: true, stdin: "pipe", stdout: "ignore", stderr: "ignore" } as {
      stdin: "pipe";
      stdout: "ignore";
      stderr: "ignore";
    }
  );
  guard.unref();
  // Also keeps a reference to `guard`, and so its pipe open, for as long as the CLI runs.
  return () => guard.kill("SIGKILL");
}

type ProviderErrorSink = (message: string, context: Record<string, unknown>) => void;

export function captureProviderChildError(
  write: ProviderErrorSink = currentLogger().error
): ProviderErrorSink {
  const review = providerReview.getStore();
  return (message, context) => write(message, { ...context, review });
}

export function spawnProviderChild(
  bin: string,
  request: ClaudeRunRequest,
  signalGroup: (pid: number, signal: "SIGKILL") => void = process.kill.bind(process),
  report?: ProviderErrorSink
) {
  request.signal?.throwIfAborted();
  providerDeadline()?.throwIfAborted();
  // On POSIX a private group lets us stop the CLI's stdio MCP helper too.
  // Bun's spawn options support detached at runtime before our pinned types do.
  const ownGroup = process.platform !== "win32";
  const options = {
    detached: ownGroup,
    cwd: request.cwd,
    env: request.env,
    stdin: new Blob([request.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  } as const;
  // Read now: the callbacks that report can run outside the review's async context.
  const logError = captureProviderChildError(report);
  const child = Bun.spawn([bin, ...request.argv], options);
  const stopTree = providerTreeStopper(child, ownGroup, signalGroup, (err) => {
    logError("reviewer.claude_group_cleanup_failed", {
      event: "reviewer.claude_group_cleanup_failed",
      pid: child.pid,
      code: (err as { code?: string }).code,
      error: getLoggableErrorSummary(err),
    });
  });
  // The model timeout can precede the service deadline. Signalling only
  // the CLI there would strand its helper outside the supervisor group.
  request.signal?.addEventListener("abort", stopTree, { once: true });
  const cleanup = () => {
    request.signal?.removeEventListener("abort", stopTree);
    // The CLI can exit before its stdio server. Do not leave that server
    // holding our output pipes while spawnClaude waits for EOF.
    if (ownGroup) stopTree();
  };
  child.exited.then(cleanup, cleanup);
  guardProviderChild({ exited: child.exited, kill: stopTree });
  if (ownGroup) {
    try {
      const callOff = endGroupWithThisProcess(child.pid);
      child.exited.then(callOff, callOff);
    } catch (err) {
      // The review runs without its guard. It only matters if this process is killed.
      logError("reviewer.claude_guard_failed", {
        event: "reviewer.claude_guard_failed",
        pid: child.pid,
        error: getLoggableErrorSummary(err),
      });
    }
  }
  return child;
}

export const spawnClaude: ClaudeRunner = async (request) => {
  const child = spawnProviderChild(CLAUDE_BIN, request);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
};

/** The scratch directory a run works in. Injectable so tests need no real filesystem. */
export interface ClaudeScratch {
  makeDir(): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  remove(dir: string): Promise<void>;
}

export const realScratch: ClaudeScratch = {
  makeDir: () => mkdtemp(join(tmpdir(), "minsky-reviewer-claude-")),
  writeFile: (path, content) => writeFile(path, content, { mode: 0o600 }),
  remove: async (dir) => {
    await rm(dir, { recursive: true, force: true });
  },
};

interface ClaudeUsage {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
}

interface ClaudeJsonResult {
  is_error?: boolean;
  subtype?: string;
  result?: unknown;
  structured_output?: unknown;
  api_error_status?: number | null;
  usage?: ClaudeUsage;
}

export interface ClaudeReviewUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

export interface ClaudeReviewResult {
  text: string;
  toolCalls: ReviewToolCall[];
  usage: ClaudeReviewUsage;
  concludeReviewGuard: { rejectionCount: number; boundExhausted: boolean };
  /** One entry per CLI run: one normally, two when the first result was sent back. */
  runLatenciesMs: number[];
  /** File-tool calls the model made, or undefined when the review ran without file tools. */
  fileToolCalls?: number;
}

const USAGE_LIMIT_TEXT = /usage limit|limit reached|out of (extra )?usage|rate limit/i;
/** Without any sign-in the CLI sends nothing, so there is no HTTP status to go by. */
const NO_SIGN_IN_TEXT = /^Not logged in\b/;

function parseResult(run: ClaudeRunResult): ClaudeJsonResult {
  let parsed: ClaudeJsonResult | undefined;
  try {
    parsed = JSON.parse(run.stdout) as ClaudeJsonResult;
  } catch {
    // intentional-swallow: a non-JSON stdout is reported below with the exit code and stderr.
    parsed = undefined;
  }
  const resultText = typeof parsed?.result === "string" ? parsed.result : "";
  // A 429 is a limit however the CLI reports the run's outcome otherwise.
  const rateLimited = parsed?.api_error_status === HTTP_TOO_MANY_REQUESTS;
  const failed =
    run.exitCode !== 0 || parsed === undefined || parsed.is_error === true || rateLimited;
  if (!failed && parsed) return parsed;

  const detail = safeTruncate(resultText || run.stderr || run.stdout, ERROR_TEXT_LIMIT, "head");
  if (rateLimited || USAGE_LIMIT_TEXT.test(detail)) {
    throw new SubscriptionUsageLimitError(
      PROVIDER_LABEL,
      rateLimited ? "http_429" : "usage_limit_text",
      detail
    );
  }
  const status = parsed?.api_error_status;
  if (status === HTTP_ACCESS_REFUSED)
    throw new SubscriptionSignInError(PROVIDER_LABEL, detail, "access");
  if (status === HTTP_SIGN_IN_REFUSED || NO_SIGN_IN_TEXT.test(detail)) {
    throw new SubscriptionSignInError(
      PROVIDER_LABEL,
      `${detail} Sign in again: \`claude\` and /login on the Mac, or a new token from ` +
        "`claude setup-token` where the Reviewer runs in a container."
    );
  }
  throw new Error(
    `claude CLI review run failed (exit ${run.exitCode}, subtype ${parsed?.subtype ?? "none"}): ${detail}`
  );
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Turn the structured object into validated tool calls, in the order the OpenAI path
 * accumulates them. Throws with every validation problem listed, so one corrective run
 * can address them all.
 */
export function mapStructuredOutput(structured: unknown): ReviewToolCall[] {
  if (structured === null || typeof structured !== "object") {
    throw new Error("structured output is missing or is not an object");
  }
  const source = structured as Record<string, unknown>;
  const calls: ReviewToolCall[] = [];
  const problems: string[] = [];
  const add = (name: string, args: unknown): void => {
    try {
      calls.push(parseToolCall(name, JSON.stringify(args)));
    } catch (err) {
      problems.push(err instanceof Error ? err.message : String(err));
    }
  };
  for (const finding of asArray(source["findings"])) add(FINDING_TOOL, finding);
  for (const row of asArray(source["spec_verifications"])) add(SPEC_VERIFICATION_TOOL, row);
  add(DOC_IMPACT_TOOL, source["documentation_impact"]);
  add(CONCLUDE_TOOL, source["conclude"]);
  if (problems.length > 0) {
    throw new Error(`structured output failed validation:\n${problems.join("\n")}`);
  }
  return calls;
}

function usageOf(result: ClaudeJsonResult): ClaudeReviewUsage {
  const usage = result.usage ?? {};
  const cachedTokens = usage.cache_read_input_tokens ?? 0;
  const promptTokens =
    (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + cachedTokens;
  const completionTokens = usage.output_tokens ?? 0;
  return {
    promptTokens,
    completionTokens,
    cachedTokens,
    totalTokens: promptTokens + completionTokens,
  };
}

function addUsage(a: ClaudeReviewUsage, b: ClaudeReviewUsage): ClaudeReviewUsage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

export interface ClaudeReviewRequest {
  model: string;
  systemPrompt: string;
  userPrompt: string;
  timeoutMs: number;
  effort?: ClaudeEffort;
  env?: Record<string, string | undefined>;
  runner?: ClaudeRunner;
  scratch?: ClaudeScratch;
  /** Runs one file-tool call. When present, the review gets read_file and list_directory. */
  fileTools?: FileToolExecutor;
  startRelay?: typeof startToolRelay;
}

type Attempt =
  | { ok: true; toolCalls: ReviewToolCall[] }
  | { ok: false; correction: string; toolCalls: ReviewToolCall[] };

function evaluateAttempt(structured: unknown, rejectionCountSoFar: number): Attempt {
  let toolCalls: ReviewToolCall[];
  try {
    toolCalls = mapStructuredOutput(structured);
  } catch (err) {
    return {
      ok: false,
      correction: err instanceof Error ? err.message : String(err),
      toolCalls: [],
    };
  }
  const conclude = toolCalls.find((call) => call.name === CONCLUDE_TOOL);
  if (conclude?.name !== CONCLUDE_TOOL) return { ok: true, toolCalls };
  const evaluation = evaluateConcludeReviewCall({
    args: conclude.args,
    accumulatedToolCalls: toolCalls.filter((call) => call.name !== CONCLUDE_TOOL),
    rejectionCountSoFar,
    maxRejections: 1,
  });
  if (evaluation.decision === "reject") {
    return {
      ok: false,
      correction:
        `${evaluation.correctiveMessage || CONCLUDE_REVIEW_GUARD_CORRECTIVE_MESSAGE}\n` +
        "In the structured output this means: add a BLOCKING entry to `findings` for each " +
        "blocking issue, or change `conclude.event`.",
      toolCalls,
    };
  }
  return { ok: true, toolCalls };
}

async function runOnce(
  request: ClaudeReviewRequest,
  userPrompt: string,
  cwd: string,
  systemPromptFile: string,
  mcpConfigFile?: string
): Promise<{ result: ClaudeJsonResult; latencyMs: number }> {
  const runner = request.runner ?? spawnClaude;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs);
  const startedAt = Date.now();
  try {
    const run = await runner({
      argv: buildClaudeArgv(
        request.model,
        systemPromptFile,
        JSON.stringify(buildReviewOutputSchema()),
        request.effort,
        mcpConfigFile
      ),
      stdin: userPrompt,
      env: buildClaudeChildEnv(request.env ?? process.env),
      cwd,
      signal: controller.signal,
    });
    return { result: parseResult(run), latencyMs: Date.now() - startedAt };
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(`claude CLI review run timed out after ${request.timeoutMs}ms`);
    }
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new Error(
        `claude CLI not found on PATH. Install Claude Code and sign in ("claude" then /login), ` +
          `or set REVIEWER_ANTHROPIC_AUTH=api-key.`
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run one review. A result that fails validation or the conclude guard is sent back once
 * with the reason; a second incoherent conclusion is accepted and flagged, as the OpenAI
 * path does when its rejection bound is exhausted. A second validation failure throws.
 *
 * Any number of reviews may run at once: each has its own process, scratch directory, file-tool
 * relay and time limit.
 */
export async function runClaudeCliReview(
  request: ClaudeReviewRequest
): Promise<ClaudeReviewResult> {
  const scratch = request.scratch ?? realScratch;
  const cwd = await scratch.makeDir();
  let relay: ToolRelay | undefined;
  try {
    const systemPromptFile = join(cwd, "system-prompt.md");
    await scratch.writeFile(
      systemPromptFile,
      `${request.systemPrompt}\n\n${structuredOutputInstructions(request.fileTools !== undefined)}\n`
    );

    let mcpConfigFile: string | undefined;
    if (request.fileTools) {
      relay = (request.startRelay ?? startToolRelay)(request.fileTools);
      const relayFile = join(cwd, "relay.json");
      await scratch.writeFile(relayFile, JSON.stringify({ url: relay.url, secret: relay.secret }));
      mcpConfigFile = join(cwd, "mcp.json");
      await scratch.writeFile(mcpConfigFile, JSON.stringify(buildMcpConfig(relayFile)));
    }
    const liveRelay = relay;
    const done = (
      toolCalls: ReviewToolCall[],
      usage: ClaudeReviewUsage,
      latencies: number[],
      rejectionCount: number,
      boundExhausted: boolean
    ): ClaudeReviewResult => ({
      ...finish(toolCalls, usage, latencies, rejectionCount, boundExhausted),
      ...(liveRelay ? { fileToolCalls: liveRelay.callCount() } : {}),
    });

    const first = await runOnce(request, request.userPrompt, cwd, systemPromptFile, mcpConfigFile);
    let usage = usageOf(first.result);
    const runLatenciesMs = [first.latencyMs];
    const firstAttempt = evaluateAttempt(first.result.structured_output, 0);
    if (firstAttempt.ok) {
      return done(firstAttempt.toolCalls, usage, runLatenciesMs, 0, false);
    }

    const second = await runOnce(
      request,
      `${request.userPrompt}\n\n## Correction required\n\nYour previous structured output was rejected:\n\n${firstAttempt.correction}\n\nReturn the complete review again with this fixed.`,
      cwd,
      systemPromptFile,
      mcpConfigFile
    );
    usage = addUsage(usage, usageOf(second.result));
    runLatenciesMs.push(second.latencyMs);
    const secondAttempt = evaluateAttempt(second.result.structured_output, 1);
    if (secondAttempt.ok) {
      const incoherent = isIncoherentConclusion(secondAttempt.toolCalls);
      return done(secondAttempt.toolCalls, usage, runLatenciesMs, 1, incoherent);
    }
    throw new Error(
      `claude CLI review output was rejected twice: ${safeTruncate(secondAttempt.correction, ERROR_TEXT_LIMIT, "head")}`
    );
  } finally {
    await relay?.stop();
    await scratch.remove(cwd);
  }
}

/** MCP config naming the one server, started with the Bun binary this process runs on. */
export function buildMcpConfig(relayFile: string): Record<string, unknown> {
  return {
    mcpServers: {
      [MCP_SERVER_NAME]: { command: process.execPath, args: [MCP_SERVER_SCRIPT, relayFile] },
    },
  };
}

function isIncoherentConclusion(toolCalls: ReviewToolCall[]): boolean {
  const conclude = toolCalls.find((call) => call.name === CONCLUDE_TOOL);
  if (conclude?.name !== CONCLUDE_TOOL || conclude.args.event !== "REQUEST_CHANGES") return false;
  return !toolCalls.some((call) => call.name === FINDING_TOOL && call.args.severity === "BLOCKING");
}

function finish(
  toolCalls: ReviewToolCall[],
  usage: ClaudeReviewUsage,
  runLatenciesMs: number[],
  rejectionCount: number,
  boundExhausted: boolean
): ClaudeReviewResult {
  const conclude = toolCalls.find((call) => call.name === CONCLUDE_TOOL);
  return {
    text: conclude?.name === CONCLUDE_TOOL ? conclude.args.summary : "",
    toolCalls,
    usage,
    concludeReviewGuard: { rejectionCount, boundExhausted },
    runLatenciesMs,
  };
}
