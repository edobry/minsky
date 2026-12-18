/**
 * Extract a numeric HTTP status from an Octokit RequestError-shaped value.
 * Returns undefined when err is not a status-bearing object.
 */
export function getErrorStatus(err: unknown): number | undefined {
  if (err instanceof Error && "status" in err) {
    const status = (err as { status?: unknown }).status;
    return typeof status === "number" ? status : undefined;
  }
  return undefined;
}
