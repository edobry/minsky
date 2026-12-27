/**
 * OpenAI credential provider (mt#6390).
 *
 * The check is documented at
 * developers.openai.com/api/reference/resources/models/methods/list.
 */
import { createModelListProvider, withoutTrailingSlash } from "./model-list-provider";
import type { ModelListProviderSpec } from "./model-list-provider";

export const openaiSpec: ModelListProviderSpec = {
  id: "openai",
  displayName: "OpenAI",
  acquireUrl: "https://platform.openai.com/api-keys",
  scopeGuidance:
    "Create an API key in the OpenAI platform. It needs permission to list models, " +
    "and to create embeddings if Minsky's search uses OpenAI.",
  modelsURL: (configured) =>
    `${withoutTrailingSlash(configured || "https://api.openai.com/v1")}/models`,
  models: (body) => (body as { data?: unknown } | null)?.data,
};

export const openaiProvider = createModelListProvider(openaiSpec);
