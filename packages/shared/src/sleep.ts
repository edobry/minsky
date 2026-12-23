/**
 * Resolve after `ms` milliseconds, using a real timer.
 *
 * Plain delay only: it takes no AbortSignal and does not unref the timer, so a
 * pending sleep keeps the event loop alive. Callers needing cancellation or an
 * unref'd timer should keep their own variant.
 *
 * Consolidates the behavior-identical file-local copies (mt#5236).
 * Dependency-free so scripts and separately-deployed services can import it via
 * the `@minsky/shared/sleep` subpath.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
