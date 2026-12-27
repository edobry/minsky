/** Only the Mac packaging build defines this identifier. Never infer it from shell variables. */
declare const __MINSKY_MAC_REVISION__: string;

export function resolveMacServiceCommit(
  embedded: string | null,
  env: Record<string, string | undefined>
): string | null {
  if (embedded === null) return null;
  // cli-entry overwrites LOADED_COMMIT with dist/.build-stamp before importing the CLI.
  if (
    !/^[0-9a-f]{40}$/.test(embedded) ||
    env.MINSKY_RUN_MODE !== "bundle" ||
    env.MINSKY_LOADED_COMMIT !== embedded ||
    (env.MINSKY_BUILD_COMMIT !== undefined && env.MINSKY_BUILD_COMMIT !== embedded)
  ) {
    throw new Error("Mac build does not match the installed stamp or requested revision");
  }
  return embedded;
}

export const macServiceCommit = resolveMacServiceCommit(
  typeof __MINSKY_MAC_REVISION__ === "undefined" ? null : __MINSKY_MAC_REVISION__,
  process.env
);
