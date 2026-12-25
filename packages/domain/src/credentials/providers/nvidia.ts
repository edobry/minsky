/**
 * NVIDIA (build.nvidia.com) credential provider (mt#6433).
 *
 * The model list (`GET /v1/models`) is public: it answers 200 to any key, so it
 * proves nothing. The check is a one-token chat request instead, the smallest
 * authenticated use found. Probed on 2026-12-24 with an invalid key: the chat
 * address answered 403 (not 401), and it answered 404 or 410 for a model it no
 * longer serves, whatever the key. So 401 and 403 mean the key was refused, and
 * 404 and 410 say nothing about it.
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

const NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1";

/** Tried in order; the next one only when NVIDIA no longer serves the one before. */
export const NVIDIA_CHECK_MODELS = [
  "nvidia/nemotron-3.5-lightning-30b-a3b",
  "nvidia/nemotron-3-ultra-550b-a55b",
] as const;

export interface NvidiaProviderDeps {
  /** `ai.providers.nvidia.baseUrl` as configured. */
  readBaseURL?: () => string | undefined;
}

async function checkKey(token: string, baseURL: string): Promise<CredentialCheckResult> {
  let status = 404;
  for (const model of NVIDIA_CHECK_MODELS) {
    let response: Response;
    try {
      response = await fetch(`${baseURL}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
    } catch (error) {
      return unanswered(error);
    }

    status = response.status;
    if (status === 404 || status === 410) continue;
    if (status === 401 || status === 403) {
      return { ok: false, detail: `${status}: NVIDIA refused the key`, unauthorized: true };
    }
    if (!response.ok) {
      return httpFailure(status);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      // intentional-swallow: the parse error can quote the response, which this never repeats
      return unreadable(error);
    }
    if (!Array.isArray((body as { choices?: unknown } | null)?.choices)) {
      return { ok: false, detail: "unexpected response shape: expected a chat answer" };
    }
    return { ok: true, detail: "NVIDIA accepted the key", status: "key accepted" };
  }

  return {
    ok: false,
    detail: `HTTP ${status}: NVIDIA no longer serves the models used for the check, so the key was not checked`,
  };
}

export function createNvidiaProvider(deps: NvidiaProviderDeps = {}): CredentialProvider {
  const readBaseURL = deps.readBaseURL ?? (() => getConfiguration().ai?.providers?.nvidia?.baseUrl);

  async function check(token: string): Promise<CredentialCheckResult> {
    let configured: string | undefined;
    try {
      configured = readBaseURL();
    } catch {
      // intentional-swallow: without the configuration the address is unknown, and
      // sending the key to the default one could hand it to the wrong server
      return { ok: false, detail: "configuration not loaded; the key was not sent" };
    }
    return checkKey(token, (configured || NVIDIA_BASE_URL).replace(/\/+$/, ""));
  }

  return {
    id: "nvidia",
    displayName: "NVIDIA",
    configPath: "ai.providers.nvidia.apiKey",
    otherKeySettings: otherAiKeySettings("nvidia"),
    acquireUrl: "https://build.nvidia.com/settings/api-keys",
    scopeGuidance:
      "Create an API key on build.nvidia.com (it starts with nvapi- and expires). " +
      "The check sends a one-token chat request.",

    resolveStored(userConfig) {
      const ai = userConfig.ai as { providers?: { nvidia?: ProviderKeySettings } } | undefined;
      return resolveProviderKey(ai?.providers?.nvidia) ?? null;
    },

    validate: check,
    test: check,
  };
}

export const nvidiaProvider: CredentialProvider = createNvidiaProvider();
