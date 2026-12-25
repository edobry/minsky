/**
 * The downside a permission question names, as stored on the ask (mt#6154).
 *
 * `asks.create` stores what the author wrote in `downsideIfWrong` under this
 * metadata key. Every surface that puts a question in front of the person who
 * decides reads it from here, so the wording of the line is the same in the
 * Cockpit, in the prompt of a client and in a page.
 *
 * Lives in `packages/shared` so the web client, the domain and the command
 * layer can all import it.
 */

/** Metadata key the downside is stored under on the ask row. */
export const ASK_DOWNSIDE_METADATA_KEY = "downsideIfWrong";

/** Label shown before the downside wherever a person reads the ask. */
export const ASK_DOWNSIDE_LABEL = "If yes turns out to be a mistake";

/** The stored downside, or `undefined` when the ask carries none. */
export function readAskDownside(metadata: unknown): string | undefined {
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const value = (metadata as Record<string, unknown>)[ASK_DOWNSIDE_METADATA_KEY];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** One line for a text message: the label and the downside. */
export function askDownsideLine(metadata: unknown): string | undefined {
  const downside = readAskDownside(metadata);
  return downside === undefined ? undefined : `${ASK_DOWNSIDE_LABEL}: ${downside}`;
}
