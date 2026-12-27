/**
 * Mistral credential provider (mt#6390).
 *
 * The check is documented at docs.mistral.ai/api/endpoint/models. The documented
 * schema wraps the list in `data`; its example is a bare array.
 */
import { createModelListProvider, withoutTrailingSlash } from "./model-list-provider";
import type { ModelListProviderSpec } from "./model-list-provider";

export const mistralSpec: ModelListProviderSpec = {
  id: "mistral",
  displayName: "Mistral",
  acquireUrl: "https://console.mistral.ai/api-keys",
  scopeGuidance: "Create an API key in the Mistral console.",
  modelsURL: (configured) =>
    `${withoutTrailingSlash(configured || "https://api.mistral.ai/v1")}/models`,
  models: (body) => (Array.isArray(body) ? body : (body as { data?: unknown } | null)?.data),
};

export const mistralProvider = createModelListProvider(mistralSpec);
