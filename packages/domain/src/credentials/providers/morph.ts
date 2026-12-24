/**
 * Morph key provider (mt#6379): the key of the fast-apply model behind
 * `session_edit_file` and `tasks_spec_patch`.
 *
 * The check is `GET /v1/models`, documented at
 * https://docs.morphllm.com/api-reference/endpoint/models (Bearer key, 401 for a
 * missing or invalid one).
 *
 * No result text carries anything from the request, the provider's reply or a
 * thrown error: any of them can quote the key back.
 */
import type { CredentialProvider, CredentialCheckResult } from "../types";

const MORPH_MODELS_URL = "https://api.morphllm.com/v1/models";
const CHECK_TIMEOUT_MS = 10_000;

/** Minimal shape of the fetch used here: injectable so tests need no network. */
export type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal }
) => Promise<{ status: number; ok: boolean; json(): Promise<unknown> }>;

export async function checkMorphKey(
  token: string,
  fetchImpl: FetchLike = (url, init) => fetch(url, init)
): Promise<CredentialCheckResult> {
  let response: Awaited<ReturnType<FetchLike>>;
  try {
    response = await fetchImpl(MORPH_MODELS_URL, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch (error) {
    const kind =
      error instanceof Error && error.name === "TimeoutError" ? "timed out" : "request failed";
    return { ok: false, detail: `network error: ${kind}` };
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
    // intentional-swallow: a parse error can quote the response body.
    return { ok: false, detail: "response was not valid JSON" };
  }
  const models = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(models)) {
    return { ok: false, detail: "unexpected response shape: expected a model list" };
  }
  const line = `${models.length} model${models.length === 1 ? "" : "s"} accessible`;
  return { ok: true, detail: line, status: line };
}

export const morphProvider: CredentialProvider = {
  id: "morph",
  displayName: "Morph",
  configPath: "ai.providers.morph.apiKey",
  acquireUrl: "https://morphllm.com/dashboard/api-keys",
  scopeGuidance:
    "Create an API key in the Morph dashboard. Minsky uses it for the fast-apply model behind " +
    "session_edit_file and tasks_spec_patch.",
  validate: (token) => checkMorphKey(token),
  test: (token) => checkMorphKey(token),
};
