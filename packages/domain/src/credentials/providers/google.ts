import { resolveProviderKey } from "../../ai/provider-connection";
import type { ProviderKeySettings } from "../../ai/provider-connection";
import { CHECK_TIMEOUT_MS, httpFailure, otherAiKeySettings, unanswered } from "../check-results";
import type { CredentialProvider, CredentialCheckResult } from "../types";

const GEMINI_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models";

async function callModels(token: string): Promise<CredentialCheckResult> {
  let response: Response;
  try {
    response = await fetch(GEMINI_MODELS_URL, {
      method: "GET",
      // The header Google documents for API keys: an address can end up in logs.
      headers: { "x-goog-api-key": token },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch (error) {
    return unanswered(error);
  }

  if (response.status === 400 || response.status === 403) {
    return {
      ok: false,
      detail: `${response.status} — API key invalid or lacks permissions`,
      unauthorized: true,
    };
  }
  if (!response.ok) {
    return httpFailure(response.status);
  }

  let body: { models?: unknown[] } | null;
  try {
    body = (await response.json()) as { models?: unknown[] } | null;
  } catch {
    // intentional-swallow: the parse error can quote the response, which is never repeated
    return { ok: false, detail: "response was not valid JSON" };
  }
  const count = Array.isArray(body?.models) ? body.models.length : 0;
  const line = `${count} model${count === 1 ? "" : "s"} accessible`;
  // Already state-shaped and short — `status` repeats it (mt#5031).
  return { ok: true, detail: line, status: line };
}

export const googleProvider: CredentialProvider = {
  id: "google",
  displayName: "Google AI",
  configPath: "ai.providers.google.apiKey",
  otherKeySettings: otherAiKeySettings("google"),
  acquireUrl: "https://aistudio.google.com/apikey",
  scopeGuidance:
    "Create an API key in Google AI Studio. Keys are prefixed with 'AIza'. No scope selection is required — the key provides access to all Gemini models including embeddings.",

  resolveStored(userConfig) {
    const ai = userConfig.ai as { providers?: { google?: ProviderKeySettings } } | undefined;
    return resolveProviderKey(ai?.providers?.google) ?? null;
  },

  validate: callModels,
  test: callModels,
};
