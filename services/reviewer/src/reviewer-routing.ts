/**
 * Per-PR reviewer routing.
 *
 * A review is more independent when the reviewer's model family differs from the family
 * that wrote the change. With routing on, a pull request written with Claude is reviewed
 * by the OpenAI provider and one written with an OpenAI model is reviewed by the Anthropic
 * provider. When the chosen provider's subscription plan has no usage left, or its sign-in
 * is not accepted, the review runs on the other provider and says so in its header.
 *
 * Routing is off unless the `ROUTE_BY_AUTHOR` variable in `config.ts` is `true`. Off, every review uses
 * `REVIEWER_PROVIDER` as before.
 */

import {
  DEFAULT_CLI_PROVIDER_MODELS,
  DEFAULT_PROVIDER_MODELS,
  REVIEWER_CALLTIME_ENV_VAR_NAMES,
  type ImplementerFamily,
  type ReviewerConfig,
  type ReviewerProvider,
} from "./config";
import { claudeSignIn, type FindProgram } from "./claude-sign-in";
import {
  SubscriptionSignInError,
  SubscriptionUsageLimitError,
  findUnavailable,
} from "./subscription-limit-error";

type Env = Record<string, string | undefined>;

/** Which family a `Co-Authored-By` trailer's value names, if either. */
function trailerFamily(value: string): ImplementerFamily {
  if (/^claude\b/i.test(value) || /<[^<>\s]+@anthropic\.com>/i.test(value)) return "anthropic";
  // No Codex-authored commit exists in this repository to derive a signal from, so these
  // are the explicit markers only. A pull request written with an OpenAI model that
  // carries none of them is `unknown` and gets the default reviewer.
  if (/^(codex|chatgpt|openai|gpt[- ]?\d)/i.test(value) || /<[^<>\s]+@openai\.com>/i.test(value)) {
    return "openai";
  }
  return "unknown";
}

const TRAILER_LINE = /^[A-Za-z0-9][A-Za-z0-9-]*:\s+\S/;

/**
 * The families named by a commit message's trailers.
 *
 * Follows git's own rule for what a trailer is: the message's last paragraph, and only
 * when every line of it is a `Token: value` line or an indented continuation. A
 * `Co-Authored-By:` line quoted earlier in the message, or in a last paragraph that also
 * holds prose ("Example trailer:"), is not a trailer.
 */
function commitFamilies(message: string): ImplementerFamily[] {
  const paragraphs = message
    .replace(/\r\n/g, "\n")
    .trimEnd()
    .split(/\n\s*\n/);
  if (paragraphs.length < 2) return [];
  const lines = (paragraphs.at(-1) ?? "").split("\n");
  const first = lines[0] ?? "";
  const isTrailerBlock =
    TRAILER_LINE.test(first) &&
    lines.every((line) => TRAILER_LINE.test(line) || /^\s+\S/.test(line));
  if (!isTrailerBlock) return [];
  return (
    lines
      // Untrimmed on purpose: an indented line continues the trailer above it and is not
      // a trailer of its own.
      .map((line) => /^co-authored-by:\s*(.+)$/i.exec(line)?.[1]?.trim())
      .filter((value): value is string => value !== undefined)
      .map(trailerFamily)
  );
}

/**
 * Read the implementer's model family from the `Co-Authored-By` trailers of the pull
 * request's commits. Trailers naming both families, or none, are `unknown`: neither
 * reviewer is cross-family for all of the change.
 *
 * The pull request body is deliberately not read. Telling an attribution line from a
 * quoted, fenced or nested example of one needs a Markdown parser, and a wrong read
 * silently picks the wrong reviewer. A trailer block has one unambiguous definition.
 */
export function detectImplementerFamily(commitMessages: readonly string[]): ImplementerFamily {
  const families = new Set<ImplementerFamily>(commitMessages.flatMap(commitFamilies));
  families.delete("unknown");
  if (families.size !== 1) return "unknown";
  return families.has("anthropic") ? "anthropic" : "openai";
}

export function isRoutingEnabled(env: Env = process.env): boolean {
  return env[REVIEWER_CALLTIME_ENV_VAR_NAMES.ROUTE_BY_AUTHOR] === "true";
}

const ROUTABLE: readonly ReviewerProvider[] = ["openai", "anthropic", "google", "grok"];

const MODEL_ENV: Record<ReviewerProvider, string> = {
  openai: REVIEWER_CALLTIME_ENV_VAR_NAMES.MODEL_OPENAI,
  anthropic: REVIEWER_CALLTIME_ENV_VAR_NAMES.MODEL_ANTHROPIC,
  google: REVIEWER_CALLTIME_ENV_VAR_NAMES.MODEL_GOOGLE,
  grok: REVIEWER_CALLTIME_ENV_VAR_NAMES.MODEL_GROK,
};

const API_KEY_ENV: Record<"openai" | "anthropic", string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
};

const CLI_PROGRAM: Record<"google" | "grok", string> = {
  google: "agy",
  grok: "grok",
};

function findProgram(which: FindProgram | undefined, program: string): string | null {
  return (which ?? Bun.which)(program);
}

/**
 * The config for running a review on `provider`, or null when that provider cannot run
 * with what is configured: it needs subscription auth or an API key.
 */
function configForProvider(
  base: ReviewerConfig,
  provider: ReviewerProvider,
  env: Env,
  which?: FindProgram
): ReviewerConfig | null {
  if (provider === base.provider) return base;

  if (provider === "google" || provider === "grok") {
    const authEnv =
      provider === "google"
        ? REVIEWER_CALLTIME_ENV_VAR_NAMES.GOOGLE_AUTH
        : REVIEWER_CALLTIME_ENV_VAR_NAMES.GROK_AUTH;
    if (env[authEnv] !== "subscription") return null;
    if (!findProgram(which, CLI_PROGRAM[provider])) return null;
    const model = (env[MODEL_ENV[provider]] ?? "").trim() || DEFAULT_CLI_PROVIDER_MODELS[provider];
    return {
      ...base,
      provider,
      providerModel: model,
      providerApiKey: "",
      ...(provider === "google"
        ? { googleAuth: "subscription" as const }
        : { grokAuth: "subscription" as const }),
    };
  }

  if (provider !== "openai" && provider !== "anthropic") return null;

  const auth = provider === "openai" ? base.openaiAuth : base.anthropicAuth;
  const apiKey = env[API_KEY_ENV[provider]] ?? "";
  if (auth !== "subscription" && apiKey === "") return null;
  if (provider === "anthropic" && claudeSignIn(env, which)?.usable === false) return null;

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
 * rest are tried only when a plan is used up or its sign-in is refused.
 */
export function planRoute(
  base: ReviewerConfig,
  family: ImplementerFamily,
  env: Env = process.env,
  which?: FindProgram
): ReviewerConfig[] {
  const preferred: ReviewerProvider =
    family === "anthropic" ? "openai" : family === "openai" ? "anthropic" : base.provider;
  const order = [preferred, base.provider, ...ROUTABLE].filter(
    (provider, index, all) => all.indexOf(provider) === index
  );

  const missing = claudeSignIn(env, which)?.missing;
  const whyNoOther =
    missing && family === "openai"
      ? `Claude cannot review, its ${missing} is missing.`
      : "no reviewer from another family is configured.";

  const route: ReviewerConfig[] = [];
  for (const provider of order) {
    const config = configForProvider(base, provider, env, which);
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
              note: `Same model family as the author (${family}); ${whyNoOther}`,
            }
          : {}),
      },
    });
  }
  return route;
}

/**
 * Run `attempt` on each config in turn, moving on only when the attempt failed because
 * the provider's plan has no usage left or its sign-in was not accepted. Any other error is
 * rethrown at once. When no provider is left, a single usage-limit error naming all of them
 * is thrown, or the refused sign-in when no plan was used up.
 */
export async function runWithFallback<T>(
  route: readonly ReviewerConfig[],
  attempt: (config: ReviewerConfig) => Promise<T>,
  onFallback: (info: { from: ReviewerConfig; to: ReviewerConfig | null; error: Error }) => void
): Promise<T> {
  const exhausted: string[] = [];
  const reasons: string[] = [];
  let previous: string | undefined;
  let last: Error | undefined;
  let someLimit = false;
  for (const [index, candidate] of route.entries()) {
    const config: ReviewerConfig =
      previous === undefined || candidate.route === undefined
        ? candidate
        : { ...candidate, route: { ...candidate.route, note: fallbackNote(previous, candidate) } };
    try {
      return await attempt(config);
    } catch (err: unknown) {
      const unavailable = findUnavailable(err);
      if (unavailable === null) throw err;
      previous = reasonOf(unavailable, candidate.provider);
      last = unavailable;
      someLimit ||= unavailable instanceof SubscriptionUsageLimitError;
      exhausted.push(candidate.provider);
      reasons.push(previous);
      onFallback({ from: candidate, to: route[index + 1] ?? null, error: unavailable });
    }
  }
  // Only a used-up plan comes back by itself, so only then is a later try worth announcing.
  if (last instanceof SubscriptionSignInError && !someLimit) throw last;
  throw new SubscriptionUsageLimitError(
    exhausted.join(", "),
    "all_reviewers_out_of_usage",
    `${reasons.join("; ")}; with SWEEPER_ENABLED=true the review is retried on a later sweep, otherwise it needs a manual retrigger`
  );
}

function reasonOf(
  error: SubscriptionUsageLimitError | SubscriptionSignInError,
  provider: ReviewerProvider
): string {
  if (error instanceof SubscriptionUsageLimitError) return `the ${provider} plan had no usage left`;
  if (error.refused === "access") return `${provider} refused access`;
  return `the ${provider} sign-in was not accepted`;
}

function fallbackNote(reason: string, candidate: ReviewerConfig): string {
  const sameFamily =
    candidate.route !== undefined &&
    candidate.route.family !== "unknown" &&
    candidate.route.family === candidate.provider;
  return `Fallback reviewer: ${reason}.${
    sameFamily ? ` Same model family as the author (${candidate.provider}).` : ""
  }`;
}
