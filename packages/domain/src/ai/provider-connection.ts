/**
 * Where an AI provider's key comes from and which address it is sent to.
 *
 * One place for both, so the call that uses a key, the listing that reports it
 * and the check that validates it cannot disagree.
 */
import { readFileSync } from "fs";
import { expandTilde } from "@minsky/shared/paths";

export const MORPH_DEFAULT_BASE_URL = "https://api.morphllm.com/v1";

/** Settings that hold the key itself, in the order they are tried. */
const INLINE_KEY_SETTINGS = ["apiKey", "api_key"] as const;
/** Settings that name a file holding the key, tried after the inline ones. */
const KEY_FILE_SETTINGS = ["apiKeyFile", "api_key_file"] as const;

/** Every `ai.providers.<id>` setting `resolveProviderKey` takes a key from. */
export const PROVIDER_KEY_SETTING_NAMES = [...INLINE_KEY_SETTINGS, ...KEY_FILE_SETTINGS] as const;

/** The `ai.providers.<id>` settings that decide a provider's key. */
export type ProviderKeySettings = Partial<
  Record<(typeof PROVIDER_KEY_SETTING_NAMES)[number], unknown>
>;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/**
 * `apiKey` when set, otherwise the trimmed content of `apiKeyFile`. A missing,
 * unreadable or empty file is no key.
 */
export function resolveProviderKey(
  settings: ProviderKeySettings | null | undefined
): string | undefined {
  const firstOf = (names: readonly (keyof ProviderKeySettings)[]): string | undefined =>
    names.map((name) => text(settings?.[name])).find((value) => value !== undefined);

  const inline = firstOf(INLINE_KEY_SETTINGS);
  if (inline) return inline;

  const file = firstOf(KEY_FILE_SETTINGS);
  if (!file) return undefined;
  try {
    return text(String(readFileSync(expandTilde(file), "utf8")).trim());
  } catch {
    // intentional-swallow: a key file that cannot be read is the same as no key
    return undefined;
  }
}

/**
 * Whether any setting that supplies a key is written. Reads no file, and works on
 * a configuration whose values are masked, so it is for display only.
 */
export function namesProviderKey(settings: ProviderKeySettings | null | undefined): boolean {
  return PROVIDER_KEY_SETTING_NAMES.some((name) => text(settings?.[name]) !== undefined);
}

/** The address Morph requests go to: the configured one, else Morph's own. */
export function resolveMorphBaseURL(configured: string | undefined): string {
  return (configured || MORPH_DEFAULT_BASE_URL).replace(/\/+$/, "");
}
