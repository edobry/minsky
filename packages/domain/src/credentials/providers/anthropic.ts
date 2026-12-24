/**
 * Anthropic API key provider (mt#1426).
 *
 * Anthropic keys are coarse-grained (no per-scope structure); a key either
 * works for the Messages API or it doesn't. Both stages hit
 * `GET /v1/models`, which is the cheapest authenticated read.
 */
import { resolveProviderKey } from "../../ai/provider-connection";
import type { ProviderKeySettings } from "../../ai/provider-connection";
import { CHECK_TIMEOUT_MS, httpFailure, otherAiKeySettings, unanswered } from "../check-results";
import type { CredentialProvider, CredentialCheckResult } from "../types";

const ANTHROPIC_MODELS_URL = "https://api.anthropic.com/v1/models";
const ANTHROPIC_API_VERSION = "2023-06-01";

interface AnthropicModelsResponse {
  data?: unknown;
}

async function callModels(token: string): Promise<CredentialCheckResult> {
  let response: Response;
  try {
    response = await fetch(ANTHROPIC_MODELS_URL, {
      method: "GET",
      headers: {
        "x-api-key": token,
        "anthropic-version": ANTHROPIC_API_VERSION,
      },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch (error) {
    return unanswered(error);
  }

  if (response.status === 401) {
    return {
      ok: false,
      detail: "401 Unauthorized — API key invalid or revoked",
      unauthorized: true,
    };
  }
  if (response.status === 403) {
    return { ok: false, detail: "403 Forbidden — API key lacks required permissions" };
  }
  if (!response.ok) {
    return httpFailure(response.status);
  }

  let body: AnthropicModelsResponse | null;
  try {
    body = (await response.json()) as AnthropicModelsResponse | null;
  } catch {
    // intentional-swallow: the parse error can quote the response, which is never repeated
    return { ok: false, detail: "response was not valid JSON" };
  }
  const count = Array.isArray(body?.data) ? body.data.length : 0;
  const line = `${count} model${count === 1 ? "" : "s"} accessible`;
  // Already a state rather than an event, and well inside the column budget, so
  // `status` repeats it rather than saying something vaguer (mt#5031).
  return { ok: true, detail: line, status: line };
}

export const anthropicProvider: CredentialProvider = {
  id: "anthropic",
  displayName: "Anthropic",
  configPath: "ai.providers.anthropic.apiKey",
  otherKeySettings: otherAiKeySettings("anthropic"),
  acquireUrl: "https://console.anthropic.com/settings/keys",
  scopeGuidance:
    "Create a new API key in the Anthropic Console. Keys are prefixed `sk-ant-`. Anthropic keys are coarse-grained — no scope selection is required.",

  resolveStored(userConfig) {
    const ai = userConfig.ai as { providers?: { anthropic?: ProviderKeySettings } } | undefined;
    return resolveProviderKey(ai?.providers?.anthropic) ?? null;
  },

  validate: callModels,
  test: callModels,
};
