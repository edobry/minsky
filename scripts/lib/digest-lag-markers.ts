// Pure digest-lag / GHCR helpers shared by scripts/post-deploy-health-monitor.ts
// and its smoke test (scripts/smoke-post-deploy-health-monitor.ts). Both scripts
// run main() at module load, so neither can import the other; this module is
// the single copy, so the smoke test exercises the code the monitor runs.

export const GHCR_REGISTRY_HOST = "ghcr.io";

export interface ParsedGhcrImageRef {
  repository: string;
  tag: string;
}

/**
 * Parse an image ref of the form "ghcr.io/<owner>/<name>:<tag>". Returns
 * null for anything not hosted on ghcr.io — this monitor only knows how to
 * look up GHCR digests; a future non-GHCR image-source config would need
 * its own lookup, not a silent mis-parse of this one.
 */
export function parseGhcrImageRef(image: string): ParsedGhcrImageRef | null {
  const prefix = `${GHCR_REGISTRY_HOST}/`;
  if (!image.startsWith(prefix)) return null;
  const rest = image.slice(prefix.length);
  const colonIndex = rest.lastIndexOf(":");
  if (colonIndex <= 0 || colonIndex === rest.length - 1) return null;
  const repository = rest.slice(0, colonIndex);
  const tag = rest.slice(colonIndex + 1);
  if (!repository || !tag) return null;
  return { repository, tag };
}

/**
 * mt#3284 — minimum wall-clock time that must elapse between the FIRST and
 * a LATER observation of the same (deployedDigest, registryDigest) pair
 * before the sustained-check escalates to a P0. Two runs close together in
 * time (e.g. two manual `workflow_dispatch` invocations ~20s apart) satisfy
 * the "same pair observed again" condition trivially without the lag
 * actually being SUSTAINED in wall-clock terms — this is exactly what
 * produced the false positive in issue #2363 during mt#3251's own live
 * verification.
 *
 * Set deliberately just UNDER the workflow's normal 10-minute cron cadence
 * (.github/workflows/post-deploy-health-monitor.yml's `*\/10 * * * *`
 * schedule) so a normal scheduled pair still satisfies this threshold on
 * the very next tick with no added delay — the threshold only rejects runs
 * that are ABNORMALLY close together (manual re-invocations), never the
 * routine 10-minute cadence.
 */
export const DIGEST_LAG_MIN_SUSTAINED_INTERVAL_MS = 8 * 60 * 1000; // 8 minutes

/** Machine-parseable marker line embedded in a pending tracker issue's body. */
export function formatPendingPairMarker(deployedDigest: string, registryDigest: string): string {
  return `PENDING_DIGEST_PAIR: ${deployedDigest}|${registryDigest}`;
}

const PENDING_PAIR_RE = /PENDING_DIGEST_PAIR:\s*(\S+)\|(\S+)/;

export function parsePendingPairMarker(
  body: string | null
): { deployed: string; registry: string } | null {
  if (!body) return null;
  const match = PENDING_PAIR_RE.exec(body);
  if (!match) return null;
  const [, deployed, registry] = match;
  if (!deployed || !registry) return null;
  return { deployed, registry };
}

/**
 * mt#3284 — machine-parseable marker for the FIRST-OBSERVATION timestamp,
 * persisted alongside the digest pair so a later run can read back WHEN the
 * lag was first seen and measure elapsed wall-clock time, not just count
 * runs.
 */
export function formatPendingFirstObservedMarker(firstObservedAtIso: string): string {
  return `PENDING_DIGEST_FIRST_OBSERVED_AT: ${firstObservedAtIso}`;
}

const PENDING_FIRST_OBSERVED_RE = /PENDING_DIGEST_FIRST_OBSERVED_AT:\s*(\S+)/;

/** Returns the ISO timestamp string, or null if absent/unparseable as a date. */
export function parsePendingFirstObservedMarker(body: string | null): string | null {
  if (!body) return null;
  const match = PENDING_FIRST_OBSERVED_RE.exec(body);
  if (!match) return null;
  const [, isoString] = match;
  if (!isoString || Number.isNaN(Date.parse(isoString))) return null;
  return isoString;
}

/**
 * mt#3284 — pure decision function: has enough wall-clock time elapsed
 * between `nowMs` and the pair's FIRST-OBSERVATION timestamp to treat the
 * lag as genuinely SUSTAINED (rather than two runs that merely happened to
 * land close together)? Extracted as a pure, I/O-free function specifically
 * so the smoke test (scripts/smoke-post-deploy-health-monitor.ts) can
 * exercise this exact decision logic without needing live GitHub state.
 */
export function isDigestLagSustainedByElapsedTime(
  nowMs: number,
  firstObservedAtIso: string
): boolean {
  const elapsedMs = nowMs - Date.parse(firstObservedAtIso);
  return elapsedMs >= DIGEST_LAG_MIN_SUSTAINED_INTERVAL_MS;
}
