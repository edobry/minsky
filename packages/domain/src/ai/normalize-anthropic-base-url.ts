/**
 * Anthropic base URL normalization (mt#5448).
 *
 * Anthropic's own SDK and the Claude harness treat `ANTHROPIC_BASE_URL` as a
 * version-less origin (`https://api.anthropic.com`). The AI SDK's
 * `@ai-sdk/anthropic` and our model fetchers instead build `${baseURL}/messages`
 * and expect the `/v1` prefix to already be part of the base URL. Passing the
 * first convention into the second produces `https://api.anthropic.com/messages`,
 * which 404s.
 *
 * Rule: a URL whose path is empty or `/` gets `/v1` appended. A URL that already
 * carries a path is returned unchanged (trailing slash trimmed). `undefined`
 * stays `undefined`; an unparseable string is returned unchanged.
 *
 * Named residual: a path-bearing gateway URL written in Anthropic's convention
 * (`https://gateway.example/anthropic`) passes through unchanged — the same
 * string is valid in the AI SDK's convention, so the two cannot be told apart.
 */
export function normalizeAnthropicBaseURL(baseURL: string | undefined): string | undefined {
  if (baseURL === undefined) return undefined;

  let parsed: URL;
  try {
    parsed = new URL(baseURL);
  } catch {
    // intentional-swallow: an unparseable value is returned unchanged so the
    // SDK surfaces its own error rather than this helper masking it.
    return baseURL;
  }

  const path = parsed.pathname.replace(/\/+$/, "");
  if (path === "") {
    return `${parsed.origin}/v1${parsed.search}${parsed.hash}`;
  }
  return baseURL.replace(/\/+$/, "") === baseURL ? baseURL : trimTrailingSlash(parsed);
}

function trimTrailingSlash(parsed: URL): string {
  const path = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${path}${parsed.search}${parsed.hash}`;
}
