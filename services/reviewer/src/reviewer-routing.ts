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

import {
  DEFAULT_PROVIDER_MODELS,
  REVIEWER_CALLTIME_ENV_VAR_NAMES,
  type ImplementerFamily,
  type ReviewerConfig,
  type ReviewerProvider,
} from "./config";
import { SubscriptionUsageLimitError } from "./subscription-limit-error";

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

/** An opening or closing code-fence line, by CommonMark's rules: at most 3 spaces of indent. */
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * An attribution line: optionally a list bullet, optionally one emoji, then
 * `Generated with <tool>`. Anything else before the words (a quote mark, an HTML comment
 * opener, a backtick, prose) means the line is not attribution.
 */
const ATTRIBUTION_LINE =
  /^(?:[-*+] )?(?:\p{Extended_Pictographic}\uFE0F? ?)?generated with \[?([^\](]+)/iu;

/**
 * The families named by a pull request body's attribution line: a line of its own that
 * starts `Generated with …`. A marker that is quoted, in a code block, or mentioned
 * mid-sentence is documentation, not attribution.
 *
 * Code blocks follow CommonMark. A fence opens on a line indented at most 3 spaces with
 * 3 or more backticks or tildes (a backtick fence's info string holds no backtick). It
 * closes only on a line indented at most 3 spaces, of the same character, at least as
 * long, with nothing after it; an unclosed fence runs to the end. Outside a fence, a
 * line indented 4 or more spaces, or by a tab, is treated as code.
 */
function bodyFamilies(prBody: string): ImplementerFamily[] {
  const families: ImplementerFamily[] = [];
  let fence: { char: string; length: number } | null = null;
  for (const raw of prBody.replace(/\r\n/g, "\n").split("\n")) {
    const marker: RegExpExecArray | null = FENCE_LINE.exec(raw);
    const run: string = marker?.[1] ?? "";
    const rest: string = marker?.[2] ?? "";
    if (fence !== null) {
      const closes: boolean =
        run.charAt(0) === fence.char && run.length >= fence.length && rest.trim() === "";
      if (closes) fence = null;
      continue;
    }
    if (run !== "" && !(run.startsWith("`") && rest.includes("`"))) {
      fence = { char: run.charAt(0), length: run.length };
      continue;
    }
    if (/^( {4}|\t| {0,3}>)/.test(raw)) continue;
    const attribution = ATTRIBUTION_LINE.exec(raw.trim())?.[1];
    if (attribution === undefined) continue;
    if (/^claude code\b/i.test(attribution)) families.push("anthropic");
    else if (/^(openai )?(codex|chatgpt)\b/i.test(attribution)) families.push("openai");
  }
  return families;
}

/**
 * Read the implementer's model family from the pull request's attribution: commit
 * trailers and the body's `Generated with …` line. Attribution naming both families is
 * `unknown`: neither reviewer is cross-family for all of it.
 */
export function detectImplementerFamily(signals: {
  prBody: string;
  commitMessages: readonly string[];
}): ImplementerFamily {
  const families = new Set<ImplementerFamily>([
    ...signals.commitMessages.flatMap(commitFamilies),
    ...bodyFamilies(signals.prBody),
  ]);
  families.delete("unknown");
  if (families.size !== 1) return "unknown";
  return families.has("anthropic") ? "anthropic" : "openai";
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
    "no configured reviewer has plan usage left; with SWEEPER_ENABLED=true the review is retried on a later sweep, otherwise it needs a manual retrigger"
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
