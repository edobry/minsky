#!/usr/bin/env bun
/**
 * The Mac job that leads webhooks from the Reviewer's port into the cluster. macOS starts it
 * every few seconds. It ends at once unless `local-service-ownership.json` gives the Reviewer
 * to the cluster, and it gives the port back within seconds once the record says otherwise.
 * It needs neither Cockpit nor the tray nor the Minsky server.
 */
import { homedir } from "node:os";
import { dirname } from "node:path";
import { runForwardCommand } from "../../scripts/reviewer-forward";
import { reviewerOwner, type Owner } from "../../packages/shared/src/local-service-ownership";

/** The port the public address already leads to, for the Reviewer on the Mac and for this job. */
export const REVIEWER_PORT = 3000;
export const NAMESPACE = "local-minsky";
/** macOS starts a job at most every 10 seconds, so a crash costs at most that. */
const START_SECONDS = 10;
const OWNER_CHECK_MS = 2000;

export interface Cluster {
  /** The cluster's private folder, which holds its kubeconfig. */
  home: string;
  profile: string;
}
export interface Place {
  port?: number;
  /** The folder with the ownership record. The tray must read the same one. */
  state?: string;
}

export const bridgeJob = (
  { home, profile }: Cluster,
  { port = REVIEWER_PORT, state = `${homedir()}/.local/state/minsky` }: Place = {}
) => {
  const kubectl = Bun.which("kubectl");
  if (!kubectl) throw Error("kubectl is not installed.");
  return {
    label: "dev.minsky.bridge",
    program: [process.execPath, import.meta.path, profile, NAMESPACE, String(port)],
    everySeconds: START_SECONDS,
    environment: {
      KUBECONFIG: `${home}/kubeconfig`,
      MINSKY_STATE_DIR: state,
      PATH: `${dirname(kubectl)}:/usr/bin:/bin`,
    },
  };
};

export interface BridgeWorld {
  owner(): Promise<Owner | "invalid">;
  /** Runs until `stop`, or until it fails. Returns the exit code. */
  bridge(stop: AbortSignal): Promise<number>;
  sleep(ms: number): Promise<void>;
  say(line: string): void;
}

/** Bridges only while the cluster owns the Reviewer. Returns the exit code. */
export async function bridgeWhileOwned(world: BridgeWorld): Promise<number> {
  const first = await world.owner();
  if (first === "invalid") world.say("off: local-service-ownership.json cannot be read");
  if (first !== "external") return 0;
  const stop = new AbortController();
  const ended = world.bridge(stop.signal).finally(() => stop.abort());
  while (!stop.signal.aborted) {
    await Promise.race([world.sleep(OWNER_CHECK_MS), ended]);
    if (stop.signal.aborted) break;
    const owner = await world.owner();
    if (owner === "external") continue;
    world.say(`stopping: the Reviewer's owner is now ${owner}`);
    stop.abort();
  }
  return ended;
}

if (import.meta.main)
  process.exit(
    await bridgeWhileOwned({
      owner: () => reviewerOwner(process.env),
      bridge: (stop) => runForwardCommand(Bun.argv.slice(2), process.env, stop),
      sleep: (ms) => Bun.sleep(ms),
      say: (line) => process.stderr.write(`[bridge] ${line}\n`),
    })
  );
