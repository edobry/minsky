/**
 * Morph credential provider (mt#6379).
 *
 * Morph serves the fast-apply model behind `session_edit_file` and
 * `tasks_spec_patch`. The key is checked by listing models: a read with no side
 * effects, documented at docs.morphllm.com as `GET /v1/models` with a Bearer
 * key and a 401 for a missing or invalid one.
 *
 * The key, its file setting and the address are resolved the way the edit tools
 * resolve them (`ai/provider-connection`).
 *
 * No result quotes a request, a response body or an error message: each of the
 * three can carry the key or the address.
 */
import { resolveMorphBaseURL, resolveProviderKey } from "../../ai/provider-connection";
import type { ProviderKeySettings } from "../../ai/provider-connection";
import { getConfiguration } from "../../configuration";
import type { CredentialCheckResult, CredentialProvider } from "../types";

const MORPH_KEYS_PAGE = "https://morphllm.com/dashboard/api-keys";

/** The part of `fetch` the check uses, so a test can stand one in. */
export type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal }
) => Promise<{ status: number; ok: boolean; json: () => Promise<unknown> }>;

export async function checkMorphKey(
  token: string,
  fetchImpl: FetchLike = fetch,
  baseURL: string = resolveMorphBaseURL(undefined)
): Promise<CredentialCheckResult> {
  let response: Awaited<ReturnType<FetchLike>>;
  try {
    response = await fetchImpl(`${baseURL}/models`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return { ok: false, detail: `network error: ${timedOut ? "timed out" : "request failed"}` };
  }

  if (response.status === 401) {
    return { ok: false, detail: "401: Morph refused the key", unauthorized: true };
  }
  if (!response.ok) {
    return { ok: false, detail: `HTTP ${response.status}` };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    // intentional-swallow: the parse error can quote the response, which this never repeats
    return { ok: false, detail: "response was not valid JSON" };
  }

  const models = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(models)) {
    return { ok: false, detail: "unexpected response shape: expected a model list" };
  }

  const summary = `${models.length} model${models.length === 1 ? "" : "s"} accessible`;
  return { ok: true, detail: summary, status: summary };
}

export interface MorphProviderDeps {
  fetchImpl?: FetchLike;
  /** `ai.providers.morph.baseUrl` as the edit tools see it, environment included. */
  readBaseURL?: () => string | undefined;
}

export function createMorphProvider(deps: MorphProviderDeps = {}): CredentialProvider {
  const readBaseURL = deps.readBaseURL ?? (() => getConfiguration().ai?.providers?.morph?.baseUrl);

  async function check(token: string): Promise<CredentialCheckResult> {
    let configured: string | undefined;
    try {
      configured = readBaseURL();
    } catch {
      // intentional-swallow: without the configuration the address is unknown, and
      // sending the key to the default one could hand it to the wrong server
      return { ok: false, detail: "configuration not loaded; the key was not sent" };
    }
    return checkMorphKey(token, deps.fetchImpl, resolveMorphBaseURL(configured));
  }

  return {
    id: "morph",
    displayName: "Morph",
    configPath: "ai.providers.morph.apiKey",
    acquireUrl: MORPH_KEYS_PAGE,
    scopeGuidance:
      "Create an API key in the Morph dashboard. Minsky uses it for the fast-apply model " +
      "behind session_edit_file and tasks_spec_patch.",

    resolveStored(userConfig) {
      const ai = userConfig.ai as { providers?: { morph?: ProviderKeySettings } } | undefined;
      return resolveProviderKey(ai?.providers?.morph) ?? null;
    },

    validate: check,
    test: check,
  };
}

export const morphProvider: CredentialProvider = createMorphProvider();
