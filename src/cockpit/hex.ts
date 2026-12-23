/**
 * Hex-encode bytes without `Buffer#toString(encoding)`.
 *
 * Same workaround ./auth.ts documents: this project's root `@types/node` and
 * bun-types' bundled copy disagree about Buffer's `toString` overload set, so
 * the encoding argument fails to typecheck.
 */
export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
