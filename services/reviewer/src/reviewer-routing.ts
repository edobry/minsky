/**
 * Per-PR reviewer routing.
 *
 * A review is more independent when the reviewer's model family differs from the family
 * that wrote the change. With routing on, a pull request written with Claude is reviewed
 * by the OpenAI provider and one written with an OpenAI model is reviewed by the Anthropic
 * provider. When the chosen provider's subscription plan has no usage left, the review
 * runs on the other provider and says so in its header.
 *
 * Routing is off unless the `ROUTE_BY_AUTHOR` variable in `config.ts` is `true`. Off, every review uses
 * `REVIEWER_PROVIDER` as before.
 */

import type { Octokit } from "@octokit/rest";
import {
  DEFAULT_PROVIDER_MODELS,
  REVIEWER_CALLTIME_ENV_VAR_NAMES,
  type ImplementerFamily,
  type ReviewRoute,
  type ReviewerConfig,
  type ReviewerProvider,
} from "./config";
import { fetchCommitMessagesSince } from "./github-client";
import { SubscriptionUsageLimitError } from "./subscription-limit-error";
import { withTimeout } from "./with-timeout";

export type { ImplementerFamily, ReviewRoute };

type Env = Record<string, string | undefined>;

const ANTHROPIC_SIGNALS: readonly RegExp[] = [
  /co-authored-by:\s*claude\b/i,
  /noreply@anthropic\.com/i,
  /generated with \[?claude code/i,
];

// No Codex-authored commit exists in this repository to derive a signal from, so these are
// the explicit markers only. A pull request written with an OpenAI model that carries none
// of them is `unknown` and gets the default reviewer.
const OPENAI_SIGNALS: readonly RegExp[] = [
  /co-authored-by:\s*(codex|chatgpt|openai|gpt[- ]?\d)/i,
  /noreply@openai\.com/i,
  /generated with \[?(openai )?(codex|chatgpt)/i,
];

/**
 * Read the implementer's model family from the pull request body and commit messages.
 * Text carrying both families' markers is `unknown`: neither reviewer is cross-family
 * for all of it.
 */
export function detectImplementerFamily(signals: {
  prBody: string;
  commitMessages: readonly string[];
}): ImplementerFamily {
  const text = [signals.prBody, ...signals.commitMessages].join("\n");
  const anthropic = ANTHROPIC_SIGNALS.some((pattern) => pattern.test(text));
  const openai = OPENAI_SIGNALS.some((pattern) => pattern.test(text));
  if (anthropic === openai) return "unknown";
  return anthropic ? "anthropic" : "openai";
}

export function isRoutingEnabled(env: Env = process.env): boolean {
  return env[REVIEWER_CALLTIME_ENV_VAR_NAMES.ROUTE_BY_AUTHOR] === "true";
}

const ROUTABLE: readonly ReviewerProvider[] = ["openai", "anthropic"];

const MODEL_ENV: Record<"openai" | "anthropic", string> = {
  openai: REVIEWER_CALLTIME_ENV_VAR_NAMES.MODEL_OPENAI,
  anthropic: REVIEWER_CALLTIME_ENV_VAR_NAMES.MODEL_ANTHROPIC,
};

const API_KEY_ENV: Record<"openai" | "anthropic", string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
};

/**
 * The config for running a review on `provider`, or null when that provider cannot run
 * with what is configured: it needs subscription auth or an API key.
 */
function configForProvider(
  base: ReviewerConfig,
  provider: ReviewerProvider,
  env: Env
): ReviewerConfig | null {
  if (provider === base.provider) return base;
  if (provider !== "openai" && provider !== "anthropic") return null;

  const auth = provider === "openai" ? base.openaiAuth : base.anthropicAuth;
  const apiKey = env[API_KEY_ENV[provider]] ?? "";
  if (auth !== "subscription" && apiKey === "") return null;

  const model = (env[MODEL_ENV[provider]] ?? "").trim() || DEFAULT_PROVIDER_MODELS[provider];
  return {
    ...base,
    provider,
    providerModel: model,
    providerApiKey: auth === "subscription" ? "" : apiKey,
  };
}

/**
 * The providers to try for a pull request, in order. The first is the provider from the
 * other family when the implementer's family is known, else the default provider. The
 * rest are tried only after a usage limit.
 */
export function planRoute(
  base: ReviewerConfig,
  family: ImplementerFamily,
  env: Env = process.env
): ReviewerConfig[] {
  const preferred: ReviewerProvider =
    family === "anthropic" ? "openai" : family === "openai" ? "anthropic" : base.provider;
  const order = [preferred, base.provider, ...ROUTABLE].filter(
    (provider, index, all) => all.indexOf(provider) === index
  );

  const route: ReviewerConfig[] = [];
  for (const provider of order) {
    const config = configForProvider(base, provider, env);
    if (config === null) continue;
    const role = route.length === 0 ? "primary" : "fallback";
    const sameFamily = family !== "unknown" && provider === family;
    route.push({
      ...config,
      route: {
        family,
        role,
        isDefaultProvider: provider === base.provider,
        ...(sameFamily && role === "primary"
          ? {
              note: `Same model family as the author (${family}); no reviewer from another family is configured.`,
            }
          : {}),
      },
    });
  }
  return route;
}

function findUsageLimit(err: unknown): SubscriptionUsageLimitError | null {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current instanceof SubscriptionUsageLimitError) return current;
    current = current.cause;
  }
  return null;
}

/**
 * Run `attempt` on each config in turn, moving on only when the attempt failed because
 * the provider's plan has no usage left. Any other error is rethrown at once. When every
 * provider is out of usage, a single usage-limit error naming all of them is thrown.
 */
export async function runWithFallback<T>(
  route: readonly ReviewerConfig[],
  attempt: (config: ReviewerConfig) => Promise<T>,
  onFallback: (info: { from: ReviewerConfig; to: ReviewerConfig | null; error: Error }) => void
): Promise<T> {
  const exhausted: string[] = [];
  for (const [index, candidate] of route.entries()) {
    const previous = exhausted.at(-1);
    const config: ReviewerConfig =
      previous === undefined || candidate.route === undefined
        ? candidate
        : { ...candidate, route: { ...candidate.route, note: fallbackNote(previous, candidate) } };
    try {
      return await attempt(config);
    } catch (err: unknown) {
      const limit = findUsageLimit(err);
      if (limit === null) throw err;
      exhausted.push(candidate.provider);
      onFallback({ from: candidate, to: route[index + 1] ?? null, error: limit });
    }
  }
  throw new SubscriptionUsageLimitError(
    exhausted.join(", "),
    "all_reviewers_out_of_usage",
    "no configured reviewer has plan usage left; the review will be retried by the sweeper"
  );
}

function fallbackNote(exhaustedProvider: string, candidate: ReviewerConfig): string {
  const sameFamily =
    candidate.route !== undefined &&
    candidate.route.family !== "unknown" &&
    candidate.route.family === candidate.provider;
  return `Fallback reviewer: the ${exhaustedProvider} plan had no usage left.${
    sameFamily ? ` Same model family as the author (${candidate.provider}).` : ""
  }`;
}

export interface AuthorSignals {
  prBody: string;
  commitMessages: string[];
}

/** Fetch the text routing reads: the pull request body and its commit messages. */
export async function fetchAuthorSignals(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number,
  timeoutMs: number
): Promise<AuthorSignals> {
  const [pr, commits] = await Promise.all([
    withTimeout("github.pulls.get", timeoutMs, (signal) =>
      octokit.rest.pulls.get({ owner, repo, pull_number: prNumber, request: { signal } })
    ),
    fetchCommitMessagesSince(octokit, owner, repo, prNumber, undefined, timeoutMs),
  ]);
  return {
    prBody: pr.data.body ?? "",
    commitMessages: commits.map((commit) => commit.message),
  };
}
