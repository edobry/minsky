import type { SpawnSyncReturns } from "child_process";

/** Exclude command arguments, error messages and subprocess output from this install detail. */
export function installResult(
  { status, signal, error }: Pick<SpawnSyncReturns<string>, "status" | "signal" | "error">,
  timeoutMs: number
): { ok: boolean; detail: string } {
  if (error && "code" in error && error.code === "ETIMEDOUT") {
    const reason = signal ? ` (${signal})` : "";
    return { ok: false, detail: `timed out after ${timeoutMs} ms${reason}` };
  }
  if (signal) return { ok: false, detail: `terminated by ${signal}` };
  if (error) return { ok: false, detail: "subprocess error" };
  if (status === null) return { ok: false, detail: "no exit status" };
  if (status !== 0) return { ok: false, detail: `exited with status ${status}` };
  return { ok: true, detail: "installed" };
}

/**
 * Which of `requiredPaths` a tarball lacks.
 *
 * `tarListing` is the output of `tar -tzf`; npm and Bun both put every member
 * under `package/`. Compared by whole member name.
 */
export function missingPackMembers(tarListing: string, requiredPaths: readonly string[]): string[] {
  const members = new Set(tarListing.split("\n").map((line) => line.trim()));
  return requiredPaths.filter((path) => !members.has(`package/${path}`));
}
