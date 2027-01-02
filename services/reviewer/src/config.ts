/**
 * Environment configuration for the minsky-reviewer service.
 *
 * Separated from the rest of the code so the shape of required config is
 * documented in one place, and so the service can fail fast at boot if
 * required variables are missing.
 */

import { parsePositiveIntEnvWithPrefix } from "@minsky/shared/parse-positive-int-env";
import { log } from "./logger";
import { CLAUDE_EFFORTS, type ClaudeEffort } from "./claude-effort";

/**
 * The model providers the reviewer can be configured to use.
 *
 * Array first, type derived — same reason as `REASONING_EFFORTS` in
 * `providers.ts`: `loadConfig` and the eval runner both VALIDATE a runtime
 * string against this set, and a hand-enumerated copy in either place drifts
 * silently the day a provider is added or removed.
 */
export const REVIEWER_PROVIDERS = ["openai", "google", "anthropic", "grok"] as const;

export type ReviewerProvider = (typeof REVIEWER_PROVIDERS)[number];

/**
 * How the OpenAI provider authenticates. `api-key` is metered API usage. `subscription`
 * uses the operator's ChatGPT plan through a one-time browser sign-in
 * (`bun scripts/openai-subscription.ts login`) and needs no API key.
 */
export const OPENAI_AUTH_MODES = ["api-key", "subscription"] as const;

export type OpenAIAuthMode = (typeof OPENAI_AUTH_MODES)[number];

/**
 * How the Anthropic provider authenticates. `api-key` is metered API usage. `subscription`
 * runs each review through the operator's own `claude` CLI login (or a
 * `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`) and needs no API key.
 */
export const ANTHROPIC_AUTH_MODES = ["api-key", "subscription"] as const;

export type AnthropicAuthMode = (typeof ANTHROPIC_AUTH_MODES)[number];

/**
 * How the Google provider authenticates. `api-key` is metered `GOOGLE_AI_API_KEY` usage.
 * `subscription` runs each review through the operator's signed-in `agy` CLI and needs no
 * API key.
 */
export const GOOGLE_AUTH_MODES = ["api-key", "subscription"] as const;

export type GoogleAuthMode = (typeof GOOGLE_AUTH_MODES)[number];

/**
 * How the Grok provider authenticates. Only `subscription` is in scope: the signed-in
 * `grok` CLI. `XAI_API_KEY` is metered and is not a reviewer auth path.
 */
export const GROK_AUTH_MODES = ["subscription"] as const;

export type GrokAuthMode = (typeof GROK_AUTH_MODES)[number];

/** The model family that wrote a pull request, as far as its text shows. */
export type ImplementerFamily = "anthropic" | "openai" | "unknown";

/** Why a config is in a route. Carried on the config so the review can report it. */
export interface ReviewRoute {
  family: ImplementerFamily;
  /** `primary` is the first choice for this pull request; `fallback` runs only after a usage limit. */
  role: "primary" | "fallback";
  /** False when the routed provider is not `REVIEWER_PROVIDER`; the model experiment then does not apply. */
  isDefaultProvider: boolean;
  /** A line for the review header. Set when a reader would otherwise assume a cross-family review. */
  note?: string;
}

export interface ReviewerConfig {
  appId: number;
  privateKey: string;
  installationId: number;
  webhookSecret: string;

  // Reviewer model provider — MUST be different from the implementer's model
  // family for real architectural independence. See the Structural Review
  // position paper, section "Nine levers — lever 2: Model diversity."
  provider: ReviewerProvider;
  providerApiKey: string;
  providerModel: string;
  /** Absent means `api-key`. Only read by the OpenAI provider. */
  openaiAuth?: OpenAIAuthMode;
  /** Absent means `api-key`. Only read by the Anthropic provider. */
  anthropicAuth?: AnthropicAuthMode;
  /** Absent means `api-key`. Only read by the Google provider. */
  googleAuth?: GoogleAuthMode;
  /** Absent means `subscription`. Only read by the Grok provider. */
  grokAuth?: GrokAuthMode;
  /** Reasoning effort for `claude` CLI review runs. Absent means the provider's default. */
  claudeEffort?: ClaudeEffort;
  /**
   * How many parts of one split review run at the same time. Absent means
   * `DEFAULT_CHUNK_CONCURRENCY`; 1 reviews them one after another.
   */
  chunkConcurrency?: number;
  /**
   * Whether a change that can delete files or data, or migrates a database, gets a second,
   * fresh review before its approval counts (`second-review.ts`). Absent means off.
   */
  secondReviewEnabled?: boolean;
  /** Set by per-PR routing (`reviewer-routing.ts`). Absent when routing is off. */
  route?: ReviewRoute;

  tier2Enabled: boolean;

  // Optional Minsky MCP endpoint, for sending `pr.review_posted` events and for
  // the adoption sweeper. Tier and task spec come from the database, not from
  // here. A startup warning is logged when either field is absent.
  mcpUrl: string | undefined;
  mcpToken: string | undefined;

  /**
   * Bearer token for `POST /retrigger` and nothing else. When it is absent the route
   * accepts `mcpToken`. It is separate because `mcpToken` also switches on MCP calls and
   * the adoption sweeper, which a locally supervised reviewer must not gain by the way.
   */
  retriggerToken?: string;

  port: number;
  logLevel: "debug" | "info" | "warn" | "error";

  // mt#1086: per-operation network-call timeouts. Bun's fetch has no
  // default timeout; without these the webhook response stays open until
  // the platform kills the worker. Defaults are deliberately generous:
  // gpt-5 reviewer runs can take 60-90s; GitHub API calls should always
  // return within seconds even on cold paths.
  modelTimeoutMs: number;
  githubTimeoutMs: number;
}

/**
 * Additional reviewer env vars NOT bound through ReviewerConfig but read at
 * call time. This is the single place their names are written down, and as of
 * mt#4619 that is enforced rather than promised: every reader indexes this
 * object instead of spelling the string, so an operator auditing reviewer
 * configuration can find the whole set here without grepping the source tree.
 *
 * Before mt#4619 the promise was kept by only one of the three entries.
 * `EXPERIMENT_MODEL` went through `config-arm.ts`; the two toolloop names were
 * ALSO spelled literally at each read — six sites for
 * `TOOLLOOP_RETRY_ON_TIMEOUT` across source and test fixtures — so a rename
 * here could update this object and leave every reader compiling against the
 * old name.
 *
 * Two drift directions, closed by two mechanisms, because only one is a type:
 *
 *  - **A reader naming an entry this object does not have** cannot compile.
 *    Readers index a property of an `as const` object, so `.TOOLOOP_RETRY` is
 *    a type error rather than an `undefined` that silently reads no env var.
 *  - **An entry here that nothing reads** is invisible to the compiler —
 *    nothing can require a call site to EXIST — and is covered by
 *    `calltime-env-var-wiring.test.ts`.
 *
 * Why call-time rather than ReviewerConfig: the production callers don't
 * thread a per-call retry config through, and reading at call time keeps the
 * surface narrow while still being operator-tunable. If operational
 * complexity grows (more retry knobs, hot-reload, etc.) the proper fix is
 * to plumb them through ReviewerConfig.
 *
 * This paragraph used to also claim `providers.ts` is "a sealed module without
 * imports from `./config`". That was not true when written — `providers.ts`
 * already imported `ReviewerConfig` as a type — and it is not a constraint:
 * `config.ts` imports only `./logger`, so nothing here can close a cycle back
 * on a module that imports it.
 *
 * Defaults live with their readers in `providers.ts`
 * (`DEFAULT_TOOLLOOP_RETRY_TIMEOUT_MS = 120000`; the enable flag defaults
 * `"true"` — see `parseToolloopRetryEnabled`).
 *
 * mt#1969; enforced by mt#4619.
 */
export const REVIEWER_CALLTIME_ENV_VAR_NAMES = {
  /** Enable single retry on toolloop `TimeoutError`. Default `"true"`. */
  TOOLLOOP_RETRY_ON_TIMEOUT: "REVIEWER_TOOLLOOP_RETRY_ON_TIMEOUT",
  /** Timeout ceiling for the retry attempt (matches primary). Default `120000` ms. */
  TOOLLOOP_RETRY_TIMEOUT_MS: "REVIEWER_TOOLLOOP_RETRY_TIMEOUT_MS",
  /**
   * Candidate model for a per-PR A/B arm (mt#4569). Unset — the default —
   * means no experiment is running and every PR uses `REVIEWER_MODEL`. When
   * set, even-numbered PRs are reviewed by this model and odd-numbered PRs by
   * `REVIEWER_MODEL`, so both arms occupy the same window and a cohort
   * comparison needs no time predicate. Read in `config-arm.ts`; unsetting it
   * ends the experiment with no deploy of new code.
   */
  EXPERIMENT_MODEL: "REVIEWER_EXPERIMENT_MODEL",
  /**
   * `"true"` chooses the reviewer per pull request: a provider from a different model
   * family than the one that wrote the change, falling back to the other provider when
   * a subscription plan has no usage left. Unset, every review uses `REVIEWER_PROVIDER`.
   * Read in `reviewer-routing.ts`.
   */
  ROUTE_BY_AUTHOR: "REVIEWER_ROUTE_BY_AUTHOR",
  /** Model for the OpenAI provider when routing selects it and it is not `REVIEWER_PROVIDER`. */
  MODEL_OPENAI: "REVIEWER_MODEL_OPENAI",
  /** Model for the Anthropic provider when routing selects it and it is not `REVIEWER_PROVIDER`. */
  MODEL_ANTHROPIC: "REVIEWER_MODEL_ANTHROPIC",
  /** How the Google fallback authenticates: `subscription` uses the signed-in `agy` CLI. */
  GOOGLE_AUTH: "REVIEWER_GOOGLE_AUTH",
  /** How the Grok fallback authenticates: `subscription` uses the signed-in `grok` CLI. */
  GROK_AUTH: "REVIEWER_GROK_AUTH",
  /** Model for the Google provider when routing selects it and it is not `REVIEWER_PROVIDER`. */
  MODEL_GOOGLE: "REVIEWER_MODEL_GOOGLE",
  /** Model for the Grok provider when routing selects it and it is not `REVIEWER_PROVIDER`. */
  MODEL_GROK: "REVIEWER_MODEL_GROK",
  /**
   * `"false"` keeps the workspace of a merged pull request. Set it where the workspace
   * folders are out of reach, as in a container: the cleanup would find no folder and
   * delete the record, and the real folder would stay behind with nothing pointing to it.
   * Unset, the domain's own rule decides. Read in `at-merge-sync.ts`.
   */
  WORKSPACE_CLEANUP: "REVIEWER_WORKSPACE_CLEANUP",
} as const;

/**
 * Sets `ReviewerConfig.retriggerToken`. `scripts/local-start.ts` fills it from `mcp.auth.token`.
 *
 * No `MINSKY_` prefix: the Minsky config loader, which also runs in this process, would read
 * `MINSKY_REVIEWER_RETRIGGER_TOKEN` as an unknown key of its strict `reviewer` section and fail.
 */
export const RETRIGGER_TOKEN_ENV_VAR = "REVIEWER_RETRIGGER_TOKEN";

/** The model each provider uses when none is configured. */
export const DEFAULT_PROVIDER_MODELS = {
  openai: "gpt-5",
  google: "gemini-2.5-pro",
  anthropic: "claude-opus-5-6",
  grok: "grok-4.7",
} as const;

/** Models used when Gemini or Grok review on a signed-in CLI plan. */
export const DEFAULT_CLI_PROVIDER_MODELS = {
  google: "gemini-4-neon-high",
  grok: "grok-4.7",
} as const;

/**
 * Parse a positive-integer env var with a default fallback. Throws at
 * config-load time on `=abc`, `=-5`, `=0`, `=NaN`, `=3.14`, `= ` — any
 * non-positive-integer value. This is mt#1086's stricter cousin of the
 * loose `parseInt` pattern used elsewhere in this file; only the new
 * timeout fields use it, to make misconfigured timeouts a fail-fast
 * boot error rather than a silent NaN that triggers infinite waits.
 *
 * Exported for tests.
 */
export function parsePositiveIntEnv(name: string, fallback: number): number {
  return parsePositiveIntEnvWithPrefix("minsky-reviewer", name, fallback);
}

const CHUNK_CONCURRENCY_ENV_VAR = "REVIEWER_CHUNK_CONCURRENCY";

/**
 * With a subscription each part is a `claude` process, and several reviews may run at
 * once, so this multiplies the processes on the host. Most split reviews have 2 or 3 parts.
 */
export const DEFAULT_CHUNK_CONCURRENCY = 3;

/**
 * Unlike the timeouts above, an invalid value does not stop the service: the reviews are
 * the same with any limit. `loadConfig` runs once, so the warning is logged once.
 */
export function parseChunkConcurrency(
  raw: string | undefined,
  logger: Pick<typeof log, "warn"> = log
): number {
  if (raw === undefined || raw === "") return DEFAULT_CHUNK_CONCURRENCY;
  const value = /^\d+$/.test(raw) ? Number(raw) : 0;
  if (Number.isSafeInteger(value) && value > 0) return value;
  logger.warn("reviewer.chunk_concurrency_invalid", {
    event: "reviewer.chunk_concurrency_invalid",
    name: CHUNK_CONCURRENCY_ENV_VAR,
    value: raw,
    used: DEFAULT_CHUNK_CONCURRENCY,
  });
  return DEFAULT_CHUNK_CONCURRENCY;
}

const SECOND_REVIEW_ENV_VAR = "REVIEWER_SECOND_REVIEW";

/**
 * Off: a reviewer that nobody configured reviews every change once, as before. The second
 * review costs one more full review for each change the rule names, and whether that is
 * worth it is decided by switching it on, not by deploying this code.
 */
export const DEFAULT_SECOND_REVIEW = false;

/**
 * `"true"` switches the second review on, `"false"` off. Unset or empty is the default, off.
 * Anything else is not read as on: a misspelt value must not quietly switch on something that
 * costs a review per change, so the default applies and a warning says so. `loadConfig` runs
 * once, so the warning is logged once.
 */
export function parseSecondReview(
  raw: string | undefined,
  logger: Pick<typeof log, "warn"> = log
): boolean {
  if (raw === undefined || raw === "") return DEFAULT_SECOND_REVIEW;
  if (raw === "true") return true;
  if (raw === "false") return false;
  logger.warn("reviewer.second_review_setting_invalid", {
    event: "reviewer.second_review_setting_invalid",
    name: SECOND_REVIEW_ENV_VAR,
    value: raw,
    used: DEFAULT_SECOND_REVIEW,
  });
  return DEFAULT_SECOND_REVIEW;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `minsky-reviewer: required env var ${name} is not set. See services/reviewer/README.md for setup.`
    );
  }
  return value;
}

function optionalEnv(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

export function loadConfig(): ReviewerConfig {
  const provider = requireEnv("REVIEWER_PROVIDER") as ReviewerConfig["provider"];
  if (!REVIEWER_PROVIDERS.includes(provider)) {
    throw new Error(
      `minsky-reviewer: REVIEWER_PROVIDER must be one of ${REVIEWER_PROVIDERS.join("|")}, got "${provider}"`
    );
  }

  const openaiAuth = optionalEnv("REVIEWER_OPENAI_AUTH", "api-key") as OpenAIAuthMode;
  if (!OPENAI_AUTH_MODES.includes(openaiAuth)) {
    throw new Error(
      `minsky-reviewer: REVIEWER_OPENAI_AUTH must be one of ${OPENAI_AUTH_MODES.join("|")}, got "${openaiAuth}"`
    );
  }

  const anthropicAuth = optionalEnv("REVIEWER_ANTHROPIC_AUTH", "api-key") as AnthropicAuthMode;
  if (!ANTHROPIC_AUTH_MODES.includes(anthropicAuth)) {
    throw new Error(
      `minsky-reviewer: REVIEWER_ANTHROPIC_AUTH must be one of ${ANTHROPIC_AUTH_MODES.join("|")}, got "${anthropicAuth}"`
    );
  }

  const googleAuth = optionalEnv("REVIEWER_GOOGLE_AUTH", "api-key") as GoogleAuthMode;
  if (!GOOGLE_AUTH_MODES.includes(googleAuth)) {
    throw new Error(
      `minsky-reviewer: REVIEWER_GOOGLE_AUTH must be one of ${GOOGLE_AUTH_MODES.join("|")}, got "${googleAuth}"`
    );
  }

  const grokAuth = optionalEnv("REVIEWER_GROK_AUTH", "subscription") as GrokAuthMode;
  if (!GROK_AUTH_MODES.includes(grokAuth)) {
    throw new Error(
      `minsky-reviewer: REVIEWER_GROK_AUTH must be one of ${GROK_AUTH_MODES.join("|")}, got "${grokAuth}"`
    );
  }

  const claudeEffortRaw = process.env["REVIEWER_CLAUDE_EFFORT"];
  if (claudeEffortRaw && !CLAUDE_EFFORTS.includes(claudeEffortRaw as ClaudeEffort)) {
    throw new Error(
      `minsky-reviewer: REVIEWER_CLAUDE_EFFORT must be one of ${CLAUDE_EFFORTS.join("|")}, got "${claudeEffortRaw}"`
    );
  }
  const claudeEffort = claudeEffortRaw ? (claudeEffortRaw as ClaudeEffort) : undefined;

  const providerApiKey = (() => {
    switch (provider) {
      case "openai":
        return openaiAuth === "subscription" ? "" : requireEnv("OPENAI_API_KEY");
      case "google":
        return googleAuth === "subscription" ? "" : requireEnv("GOOGLE_AI_API_KEY");
      case "anthropic":
        return anthropicAuth === "subscription" ? "" : requireEnv("ANTHROPIC_API_KEY");
      case "grok":
        return "";
    }
  })();

  const providerModel = optionalEnv(
    "REVIEWER_MODEL",
    provider === "google" && googleAuth === "subscription"
      ? DEFAULT_CLI_PROVIDER_MODELS.google
      : DEFAULT_PROVIDER_MODELS[provider]
  );

  const mcpUrl = process.env["MINSKY_MCP_URL"] ?? undefined;
  const mcpToken = process.env["MINSKY_MCP_AUTH_TOKEN"] ?? undefined;

  if (!mcpUrl || !mcpToken) {
    log.warn(
      "minsky-reviewer: MINSKY_MCP_URL or MINSKY_MCP_AUTH_TOKEN is not set, so no " +
        "pr.review_posted event is sent to a Minsky server."
    );
  }

  return {
    appId: parseInt(requireEnv("MINSKY_REVIEWER_APP_ID"), 10),
    privateKey: requireEnv("MINSKY_REVIEWER_PRIVATE_KEY"),
    installationId: parseInt(requireEnv("MINSKY_REVIEWER_INSTALLATION_ID"), 10),
    webhookSecret: requireEnv("MINSKY_REVIEWER_WEBHOOK_SECRET"),

    provider,
    providerApiKey,
    providerModel,
    openaiAuth,
    anthropicAuth,
    googleAuth,
    grokAuth,
    claudeEffort,
    chunkConcurrency: parseChunkConcurrency(process.env[CHUNK_CONCURRENCY_ENV_VAR]),
    secondReviewEnabled: parseSecondReview(process.env[SECOND_REVIEW_ENV_VAR]),

    tier2Enabled: optionalEnv("MINSKY_REVIEWER_TIER2_ENABLED", "false") === "true",

    mcpUrl,
    mcpToken,
    retriggerToken: process.env[RETRIGGER_TOKEN_ENV_VAR] || undefined,

    port: parseInt(optionalEnv("PORT", "3000"), 10),
    logLevel: optionalEnv("LOG_LEVEL", "info") as ReviewerConfig["logLevel"],

    // mt#1086 — timeout budgets sized to production traffic:
    //   model: 120s per tool-loop round. Production data (2026-05-24):
    //          successful reviews complete in 50-60s; transient timeouts
    //          recover via callToolloopWithRetry in 10-20s.
    //   toolloop retry: 120s (matches primary; see providers.ts).
    //   github: 30s — every GitHub REST call returns in <5s on the happy
    //          path; 30s buys headroom for transient slow paths.
    modelTimeoutMs: parsePositiveIntEnv("REVIEWER_MODEL_TIMEOUT_MS", 120_000),
    githubTimeoutMs: parsePositiveIntEnv("REVIEWER_GITHUB_TIMEOUT_MS", 30_000),
  };
}
