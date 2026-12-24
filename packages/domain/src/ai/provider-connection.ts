/**
 * Where an AI provider's key comes from and which address it is sent to.
 *
 * One place for both, so the call that uses a key, the listing that reports it
 * and the check that validates it cannot disagree.
 */
import { readFileSync } from "fs";
import { expandTilde } from "@minsky/shared/paths";

export const MORPH_DEFAULT_BASE_URL = "https://api.morphllm.com/v1";

/** The `ai.providers.<id>` settings that decide a provider's key. */
export interface ProviderKeySettings {
  apiKey?: unknown;
  api_key?: unknown;
  apiKeyFile?: unknown;
  api_key_file?: unknown;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/**
 * `apiKey` when set, otherwise the trimmed content of `apiKeyFile`. A missing,
 * unreadable or empty file is no key.
 */
export function resolveProviderKey(
  settings: ProviderKeySettings | null | undefined
): string | undefined {
  const inline = text(settings?.apiKey) ?? text(settings?.api_key);
  if (inline) return inline;

  const file = text(settings?.apiKeyFile) ?? text(settings?.api_key_file);
  if (!file) return undefined;
  try {
    return text(String(readFileSync(expandTilde(file), "utf8")).trim());
  } catch {
    // intentional-swallow: a key file that cannot be read is the same as no key
    return undefined;
  }
}

/** The address Morph requests go to: the configured one, else Morph's own. */
export function resolveMorphBaseURL(configured: string | undefined): string {
  return (configured || MORPH_DEFAULT_BASE_URL).replace(/\/+$/, "");
}
