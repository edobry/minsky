/**
 * The commit that a container image was built from. The Dockerfiles set `MINSKY_BUILD_COMMIT`
 * from a build argument, because an image has no checkout to ask. Null outside an image, and
 * for anything that is not a full commit id.
 */
export function readBuildCommit(
  env: Record<string, string | undefined> = process.env
): string | null {
  const commit = env.MINSKY_BUILD_COMMIT ?? "";
  return /^[0-9a-f]{40}$/.test(commit) ? commit : null;
}
