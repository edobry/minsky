/**
 * Guards for test-only seams.
 *
 * `bun test` sets NODE_ENV to "test" (via `tests/setup.ts`), so any other
 * environment reaching a test-only seam or reset API is production misuse:
 * throw instead of silently mutating live state.
 *
 * Two error-message forms exist; each is kept byte-identical to the per-module
 * copies it replaced, because callers and tests match on the text.
 */

/** Throw when a test-only seam is called outside NODE_ENV=test. */
export function assertTestEnv(seam: string): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error(`${seam} is test-only (NODE_ENV=${process.env.NODE_ENV ?? "unset"})`);
  }
}

/** Same guard as {@link assertTestEnv}, with the message naming the required value. */
export function assertTestEnvironment(api: string): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error(
      `${api} is test-only (NODE_ENV must be "test"; got ${JSON.stringify(process.env.NODE_ENV)})`
    );
  }
}
