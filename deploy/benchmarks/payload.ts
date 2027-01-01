/** Reads the delimited block a wrapper prints at the end of its log. */
import { createHash } from "node:crypto";

export const BEGIN_PAYLOAD = "-----BEGIN TRIAL PAYLOAD-----";
export const END_PAYLOAD = "-----END TRIAL PAYLOAD-----";

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * The last complete block, or undefined when there is none or it does not decode. The last one,
 * because a task's own output is printed earlier and could contain the marker lines.
 */
export function readPayload(log: string): Uint8Array | undefined {
  const end = log.lastIndexOf(`\n${END_PAYLOAD}`);
  const begin = log.lastIndexOf(`${BEGIN_PAYLOAD}\n`, end);
  if (begin < 0 || end < 0) return undefined;
  const encoded = log.slice(begin + BEGIN_PAYLOAD.length, end).replace(/\s+/g, "");
  try {
    return Bun.gunzipSync(Uint8Array.fromBase64(encoded));
  } catch {
    // intentional-swallow: a cut or damaged block is the same answer as no block
    return undefined;
  }
}
