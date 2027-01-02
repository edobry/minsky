/**
 * What the Reviewer's pod does before the Reviewer starts, as its init container:
 *
 *   bun run services/reviewer/src/pod-start.ts <folder for claude> <host>...
 *
 * 1. It waits until the services of a review answer. Right after a restart the cluster's
 *    network rules can refuse the first connections. Measured in a test cluster on 2026-12-22
 *    with Cilium 1.20.6: in three of six restarts, for 5 to 7 seconds. The Reviewer makes up
 *    for missed reviews in just these seconds, and one that fails then waits ten minutes.
 * 2. It puts the claude program on its volume (claude-program.ts).
 *
 * It always ends well. A service that is down must not keep the Reviewer from starting.
 */
import { sleep } from "@minsky/shared/sleep";
import { installClaude } from "./claude-program";
import { installAgy, installGrok } from "./cli-programs";
import { log } from "./logger";

const PATIENCE_MS = 30_000;
const PAUSE_MS = 500;
const ANSWER_MS = 3_000;

export interface WaitDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Resolves on any answer, throws when there is none. */
  ask: (host: string) => Promise<void>;
}

const realDeps: WaitDeps = {
  now: () => performance.now(),
  sleep,
  ask: async (host) => {
    // A redirect is an answer. Its target may be a host that the pod must not reach.
    const signal = AbortSignal.timeout(ANSWER_MS);
    await fetch(`https://${host}/`, { method: "HEAD", redirect: "manual", signal });
  },
};

/** The hosts that still did not answer when the patience ended. */
export async function waitForServices(
  hosts: readonly string[],
  deps: WaitDeps = realDeps
): Promise<string[]> {
  const end = deps.now() + PATIENCE_MS;
  let silent = [...hosts];
  for (;;) {
    const answers = await Promise.allSettled(silent.map((host) => deps.ask(host)));
    silent = silent.filter((_, at) => answers[at]?.status === "rejected");
    if (silent.length === 0 || deps.now() >= end) return silent;
    await deps.sleep(PAUSE_MS);
  }
}

/** First the network, then the program: its download would fail in the same first seconds. */
async function installPrograms(folder: string) {
  return {
    claude: await installClaude(folder),
    agy: await installAgy(folder),
    grok: await installGrok(folder),
  };
}

export async function prepare(
  folder: string,
  hosts: readonly string[],
  deps: WaitDeps & { install: typeof installPrograms } = { ...realDeps, install: installPrograms }
) {
  const started = deps.now();
  const silent = await waitForServices(hosts, deps);
  const waitedMs = Math.round(deps.now() - started);
  return { silent, waitedMs, programs: await deps.install(folder) };
}

if (import.meta.main) {
  const [folder = "", ...hosts] = process.argv.slice(2);
  const { silent, waitedMs, programs } = await prepare(folder, hosts);
  const event = silent.length ? "pod_start.services_silent" : "pod_start.services_answer";
  if (silent.length) log.warn(event, { event, silent, waitedMs });
  else log.info(event, { event, waitedMs });
  for (const program of Object.values(programs)) {
    if (program.event.endsWith(".failed")) log.warn(program.event, program);
    else log.info(program.event, program);
  }
  process.exit(0);
}
