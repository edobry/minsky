/**
 * A credential provider whose key check is a model listing (mt#6390): a read with
 * no side effects, sent as `GET .../models` with a Bearer key. OpenAI, Cohere and
 * Mistral each declare themselves with it.
 *
 * The key is resolved the way the AI calls resolve it, and goes to the configured
 * address when there is one: a key issued by a proxy is not sent to the vendor.
 *
 * No result quotes a request, a response body or an error message.
 */
import { resolveProviderKey } from "../../ai/provider-connection";
import type { ProviderKeySettings } from "../../ai/provider-connection";
import { getConfiguration } from "../../configuration";
import {
  CHECK_TIMEOUT_MS,
  httpFailure,
  otherAiKeySettings,
  unanswered,
  unreadable,
} from "../check-results";
import type { CredentialCheckResult, CredentialProvider } from "../types";
import type { FetchLike } from "./morph";

export interface ModelListProviderSpec {
  id: "openai" | "cohere" | "mistral";
  displayName: string;
  acquireUrl: string;
  scopeGuidance: string;
  /** The model-list address, from `ai.providers.<id>.baseUrl` when that is set. */
  modelsURL: (configured: string | undefined) => string;
  /** The models in a successful answer, or undefined when it is not a list. */
  models: (body: unknown) => unknown;
}

export const withoutTrailingSlash = (url: string): string => url.replace(/\/+$/, "");

export interface ModelListProviderDeps {
  fetchImpl?: FetchLike;
  /** `ai.providers.<id>.baseUrl` as the AI calls see it, environment included. */
  readBaseURL?: () => string | undefined;
}

async function checkKey(
  spec: ModelListProviderSpec,
  url: string,
  token: string,
  fetchImpl: FetchLike
): Promise<CredentialCheckResult> {
  let response: Awaited<ReturnType<FetchLike>>;
  try {
    response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch (error) {
    return unanswered(error);
  }

  if (response.status === 401) {
    return { ok: false, detail: `401: ${spec.displayName} refused the key`, unauthorized: true };
  }
  if (!response.ok) {
    return httpFailure(response.status);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    // intentional-swallow: the parse error can quote the response, which this never repeats
    return unreadable(error);
  }

  const models = spec.models(body);
  if (!Array.isArray(models)) {
    return { ok: false, detail: "unexpected response shape: expected a model list" };
  }

  const summary = `${models.length} model${models.length === 1 ? "" : "s"} accessible`;
  return { ok: true, detail: summary, status: summary };
}

export function createModelListProvider(
  spec: ModelListProviderSpec,
  deps: ModelListProviderDeps = {}
): CredentialProvider {
  const readBaseURL =
    deps.readBaseURL ?? (() => getConfiguration().ai?.providers?.[spec.id]?.baseUrl);

  async function check(token: string): Promise<CredentialCheckResult> {
    let configured: string | undefined;
    try {
      configured = readBaseURL();
    } catch {
      // intentional-swallow: without the configuration the address is unknown, and
      // sending the key to the default one could hand it to the wrong server
      return { ok: false, detail: "configuration not loaded; the key was not sent" };
    }
    return checkKey(spec, spec.modelsURL(configured), token, deps.fetchImpl ?? fetch);
  }

  return {
    id: spec.id,
    displayName: spec.displayName,
    configPath: `ai.providers.${spec.id}.apiKey`,
    otherKeySettings: otherAiKeySettings(spec.id),
    acquireUrl: spec.acquireUrl,
    scopeGuidance: spec.scopeGuidance,

    resolveStored(userConfig) {
      const ai = userConfig.ai as
        | { providers?: Partial<Record<string, ProviderKeySettings>> }
        | undefined;
      return resolveProviderKey(ai?.providers?.[spec.id]) ?? null;
    },

    validate: check,
    test: check,
  };
}
