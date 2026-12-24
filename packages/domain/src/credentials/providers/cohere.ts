/**
 * Cohere credential provider (mt#6390).
 *
 * The check is documented at docs.cohere.com/reference/list-models.
 */
import { createModelListProvider, withoutTrailingSlash } from "./model-list-provider";
import type { ModelListProviderSpec } from "./model-list-provider";

export const cohereSpec: ModelListProviderSpec = {
  id: "cohere",
  displayName: "Cohere",
  acquireUrl: "https://dashboard.cohere.com/api-keys",
  scopeGuidance: "Create an API key in the Cohere dashboard.",
  // Chat calls use Cohere's /v2; the model list is documented under /v1.
  modelsURL: (configured) => {
    const base = withoutTrailingSlash(configured || "https://api.cohere.com/v1");
    return `${base.replace(/\/v2$/, "/v1")}/models`;
  },
  models: (body) => (body as { models?: unknown } | null)?.models,
};

export const cohereProvider = createModelListProvider(cohereSpec);
