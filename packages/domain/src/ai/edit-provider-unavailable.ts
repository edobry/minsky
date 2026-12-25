/**
 * The error of an AI-applied edit whose provider cannot be used (mt#6316).
 *
 * `applyEditPattern` serves both the file-edit tool and the task-spec patch tool.
 * What still works without the provider differs between them, so the caller says
 * which surface it is.
 */
import { AIProviderError } from "./types";
import { getAIErrorLogContext } from "./completion-transforms";
import { getCredentialProvider } from "../credentials/providers";

export type EditSurface = "file-edit" | "spec-patch";

// The file-edit message must stay short: the CLI cuts an error at 300 characters.
const WITHOUT_PROVIDER: Record<EditSurface, string> = {
  "file-edit": "nothing was edited. Use session_search_replace or session_write_file.",
  "spec-patch":
    "nothing was saved. Without the provider, tasks_spec_patch still works for an append (one " +
    "leading '// ... existing code ...' marker, then the new text), a prepend (the new text, then " +
    "one trailing marker) and an anchored addition (between two markers, keeping every existing " +
    "line, with first and last lines that each appear once in the spec); to change existing " +
    "lines, use tasks_spec_search_replace.",
};

/**
 * The same failure in words a caller can act on, or `undefined` when the failure
 * is not about the provider's key: that one is passed on as it is.
 */
export function toEditProviderUnavailableError(
  error: unknown,
  provider: string,
  surface: EditSurface
): Error | undefined {
  const { statusCode } = getAIErrorLogContext(error, provider);
  let what: string;
  if (statusCode === 401 || statusCode === 403) {
    what = `The ${provider} provider refused Minsky's API key (HTTP ${statusCode})`;
  } else if (error instanceof AIProviderError && error.code === "PROVIDER_NOT_CONFIGURED") {
    what = `Minsky has no API key for the ${provider} provider`;
  } else {
    return undefined;
  }

  return new Error(`${what}; ${WITHOUT_PROVIDER[surface]} ${howToSetKey(provider)}`, {
    cause: error,
  });
}

/**
 * The masked ways to enter a key, never a command that takes it as an argument.
 * Both take only registered credential providers, and the fallback edit provider
 * can be one that is not.
 */
function howToSetKey(provider: string): string {
  if (!getCredentialProvider(provider)) return "No masked way to enter its key exists yet.";
  return (
    "The principal can enter a key, hidden: cockpit credentials form, or " +
    `\`minsky config credentials add ${provider}\` in a terminal; then reconnect Minsky.`
  );
}
