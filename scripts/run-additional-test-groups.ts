/**
 * Splits the additional files of the push gate (scripts/run-tests-gated.ts) over two `bun test`
 * processes when there are enough of them and the machine has room. The gate runs the groups,
 * judges each by its own report and keeps both inside its one deadline.
 */
import { availableParallelism, loadavg } from "node:os";
import ciWeights from "./ci/test-shard-weights.json";
import { binPackFiles } from "./run-tests-sharded-prototype";

const GROUPS = 2;

/**
 * The size of the smallest list whose additional step was measured: 226 files took 65.31 s in
 * one process on 2026-12-29. Below it, no measurement says that a second start is worth it.
 */
export const FEWEST_FILES_TO_SPLIT = 226;

export interface Host {
  cores: number;
  /** Processes that ran or waited to run, averaged over the last minute. */
  load: number;
}

const thisHost = (): Host => ({ cores: availableParallelism(), load: loadavg()[0] ?? Infinity });

/**
 * The groups to run at the same time: two, or one with the whole list. The same list on a
 * machine with room always gives the same groups, in the same order.
 */
export function splitAdditionalFiles(
  files: readonly string[],
  env: Record<string, string | undefined> = process.env,
  host: Host = thisHost(),
  weights: Record<string, number> = ciWeights
): string[][] {
  // Use the same numeric interpretation as resolveShardCount. An invalid override
  // cannot give us permission to start another process.
  const limit = env.TEST_SHARD_COUNT ? Number(env.TEST_SHARD_COUNT) : GROUPS;
  const serial =
    files.length < FEWEST_FILES_TO_SPLIT ||
    env.CI === "true" ||
    !Number.isInteger(limit) ||
    limit < GROUPS ||
    !Number.isInteger(host.cores) ||
    !Number.isFinite(host.load) ||
    host.load < 0 ||
    host.load + GROUPS > host.cores;
  if (serial) return [[...files]];
  return binPackFiles(
    files.map((path) => ({ path, durationMs: weights[path] ?? 0 })),
    GROUPS
  );
}

/** Says why `groups` do not hold each of `files` exactly once, or returns undefined. */
export function findSplitFault(
  files: readonly string[],
  groups: readonly (readonly string[])[]
): string | undefined {
  // Without a path, `bun test` would search the repository for tests itself.
  if (groups.length === 0 || groups.some((group) => group.length === 0)) return "a group is empty";
  const assigned = groups.flat();
  const given = new Set(files);
  const seen = new Set<string>();
  const wrong = assigned.filter((file) => {
    const bad = seen.has(file) || !given.has(file);
    seen.add(file);
    return bad;
  });
  wrong.push(...[...given].filter((file) => !seen.has(file)));
  if (wrong.length > 0) return `not assigned exactly once: ${wrong.slice(0, 5).join(", ")}`;
  return undefined;
}
