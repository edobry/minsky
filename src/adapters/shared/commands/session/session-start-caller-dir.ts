/**
 * The caller location `session.start` checks against "cannot start a session from
 * inside another session" (mt#5417).
 *
 * Only the CLI has one: the process IS the caller, so its shell `PWD` (which keeps
 * the symlinked spelling the user typed) or cwd is where the caller stands.
 *
 * Over MCP the process is a long-lived daemon. Its `PWD` is inherited from whoever
 * last restarted it, and its cwd is wherever it was launched — neither says where
 * the CALLER is. Reading them refused three `session_start` calls on 2026-12-18,
 * each naming a session directory the caller was not in. So the MCP path returns
 * `undefined` and the domain skips the check: a caller location the daemon cannot
 * observe is not one it may invent.
 */
export function sessionStartCallerDir(
  context: { interface?: string } | undefined,
  env: Record<string, string | undefined> = process.env,
  cwd: () => string = () => process.cwd()
): string | undefined {
  if (context?.interface !== "cli") return undefined;
  return env["PWD"] || cwd();
}
