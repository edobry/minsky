/**
 * What the Reviewer's pod does before the Reviewer starts, as its init container:
 *
 *   bun run services/reviewer/src/pod-start.ts <folder for claude> <host>...
 *
 * 1. It puts the claude program on its volume (claude-program.ts).
 * 2. It waits until the services of a review answer. Right after a restart the cluster's
 *    network rules can refuse the first connections. Measured in a test cluster on 2026-12-22
 *    with Cilium 1.20.6: in three of six restarts, for 5 to 7 seconds. The Reviewer makes up
 *    for missed reviews in just these seconds, and one that fails then waits ten minutes.
 *
 * It always ends well. A service that is down must not keep the Reviewer from starting.
 */
import { sleep } from "@minsky/shared/sleep";
import { installClaude } from "./claude-program";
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
    await fetch(`https://${host}/`, { method: "HEAD", signal: AbortSignal.timeout(ANSWER_MS) });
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

if (import.meta.main) {
  const [folder, ...hosts] = process.argv.slice(2);
  if (folder) {
    const { event, message } = await installClaude(folder);
    if (event === "claude_program.failed") log.warn(event, { event, message });
    else log.info(event, { event, message });
  }
  const started = performance.now();
  const silent = await waitForServices(hosts);
  const waitedMs = Math.round(performance.now() - started);
  const event = silent.length ? "pod_start.services_silent" : "pod_start.services_answer";
  if (silent.length) log.warn(event, { event, silent, waitedMs });
  else log.info(event, { event, waitedMs });
  process.exit(0);
}
