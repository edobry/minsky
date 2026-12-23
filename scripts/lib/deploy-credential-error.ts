/**
 * Whether a deployment-wait error means "Railway credentials are missing"
 * rather than "the deployment is wrong" (used by `scripts/verify-deploy.ts`).
 *
 * Only a Railway target can fail for want of Railway credentials. A local
 * target's errors carry commit SHAs, and a SHA can contain `401` — so without
 * the platform gate a stale local daemon could be reported as a credentials
 * problem, and under `--skip-if-unconfigured` exit 0 without being verified
 * (mt#5336).
 */
export function isRailwayCredentialError(platform: string, err: unknown): boolean {
  if (platform !== "railway") return false;
  const message = err instanceof Error ? err.message : String(err);
  return /not authoriz|unauthorized|no railway token|config\.json|not logged in|\b401\b/i.test(
    message
  );
}
