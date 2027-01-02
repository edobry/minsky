/**
 * The Claude side of `CloudWorkspaceProvider`, and the one place that builds its
 * real parts: the `claude` program, this Mac's Tailscale client and the keys.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { CustomConfigFactory } from "@minsky/domain/configuration";
import { log } from "@minsky/shared/logger";
import type { ClaudeWorkspaceProvider } from "@minsky/domain/session/cloud/workspace-provider";
import { regionRelayHosts, TAILSCALE_PROGRAMS } from "@minsky/domain/tailscale/relays";
import {
  createWorkerKey,
  deleteWorkerKey,
  storedClientSecret,
  type FetchLike,
} from "@minsky/domain/tailscale/worker-keys";
import { runClaudeCloudRequest } from "./claude-cloud";
import { spawnClaude } from "./claude-process";
import {
  connectClaudeWorkspace,
  onlineAddresses,
  type ConnectDeps,
} from "./claude-tailnet-connect";

const CLAUDE_LIMIT_MS = 120_000;
const STATUS_LIMIT_MS = 10_000;
/** Three pings of at most five seconds each, matching `claude-tailnet-connect.ts`. */
const PING_LIMIT_MS = 20_000;
const NO_TAG = "No worker tag is set (claudeCloud.workerTag). Nothing was sent";

export interface ClaudeProviderDeps {
  connection: ConnectDeps;
  /** `claudeCloud.workerTag`. */
  workerTag?: string;
  /** The display name of a session that `start` makes. */
  sessionName?: string;
}

export function createClaudeCloudProvider(deps: ClaudeProviderDeps): ClaudeWorkspaceProvider {
  const { connection, workerTag, sessionName } = deps;
  return {
    provider: "claude-cloud",
    start: ({ launchId, directory, environmentId, brief }, onSession) =>
      runClaudeCloudRequest(
        {
          kind: "start",
          launchId,
          directory,
          environmentId: environmentId ?? undefined,
          name: sessionName,
          brief,
        },
        connection.claude,
        {
          onSession: ({ sessionId }) => onSession({ launchId, conversationId: sessionId }),
        }
      ),
    send: ({ launchId, conversationId, directory, brief }) =>
      runClaudeCloudRequest(
        { kind: "follow-up", launchId, directory, sessionId: conversationId, brief },
        connection.claude
      ),
    connect: async ({ conversationId, directory }) => {
      if (!workerTag) {
        return { status: "failed", failedStep: "network", message: NO_TAG, notes: [] };
      }
      const request = { sessionId: conversationId, directory, workerTag };
      return connectClaudeWorkspace(request, connection);
    },
  };
}

/** Keys whose credential is read only when one is about to be made or deleted. */
export function workerKeys(
  clientSecret: () => Promise<string>,
  fetchLike: FetchLike = (url, init) => fetch(url, init)
): ConnectDeps["keys"] {
  return {
    create: async (tag) => createWorkerKey({ clientSecret: await clientSecret(), tag }, fetchLike),
    remove: async (key) => deleteWorkerKey({ clientSecret: await clientSecret(), key }, fetchLike),
  };
}

/** The configuration as its files say now, so that a new setting needs no restart. */
export async function loadCloudConfig(directory: string) {
  const provider = await new CustomConfigFactory().createProvider({ workingDirectory: directory });
  return provider.getConfig();
}

type Which = (program: string) => string | null;

/** The server on the Mac has a shorter PATH than a terminal, without `~/.local/bin`. */
export function findClaude(which: Which = Bun.which, home: string = homedir()): string | undefined {
  return which("claude") ?? which(join(home, ".local/bin/claude")) ?? undefined;
}

const findTailscale = () =>
  TAILSCALE_PROGRAMS.map((program) => Bun.which(program)).find((path) => path !== null) ??
  TAILSCALE_PROGRAMS[0];

/** Never throws: a program that is not there is a failed result, as in a shell. */
export async function runOwnTailscale(
  args: string[],
  timeoutMs: number
): Promise<{ exitCode: number; stdout: string }> {
  try {
    const child = Bun.spawn([findTailscale(), ...args], {
      timeout: timeoutMs,
      stdout: "pipe",
      stderr: "ignore",
    });
    const stdout = await new Response(child.stdout).text();
    return { exitCode: await child.exited, stdout };
  } catch {
    // intentional-swallow: see above.
    return { exitCode: 127, stdout: "" };
  }
}

export function realConnectDeps(
  options: Pick<ConnectDeps, "keys" | "cockpitUrl" | "onProgress">
): ConnectDeps {
  return {
    ...options,
    claude: {
      now: Date.now,
      spawn: (command) => spawnClaude(command, CLAUDE_LIMIT_MS, findClaude() ?? command.program),
    },
    tailscale: runOwnTailscale,
    now: Date.now,
    sleep: (ms) => Bun.sleep(ms),
    relayHosts: () => regionRelayHosts(),
  };
}

export interface CloudSettings {
  workerTag?: string;
  hasCredential: boolean;
  cockpitUrl?: string;
}

export async function loadCloudSettings(directory: string): Promise<CloudSettings> {
  const config = await loadCloudConfig(directory);
  let hasCredential = true;
  try {
    storedClientSecret(config);
  } catch {
    // intentional-swallow: the refusal of the call says it.
    hasCredential = false;
  }
  return {
    workerTag: config.claudeCloud?.workerTag,
    cockpitUrl: config.mcp?.entityLinks?.cockpitUrl,
    hasCredential,
  };
}

export function realClaudeCloudProvider({
  workerTag,
  cockpitUrl,
  directory,
  name,
}: CloudSettings & { directory: string; name: string }): ClaudeWorkspaceProvider {
  return createClaudeCloudProvider({
    workerTag,
    sessionName: name,
    connection: realConnectDeps({
      keys: workerKeys(async () => storedClientSecret(await loadCloudConfig(directory))),
      cockpitUrl,
      onProgress: (text) => log.info(`[claude-cloud] ${text}`),
    }),
  });
}

/**
 * Whether any online device of this name and tag answers a ping; null when this Mac's
 * Tailscale client gives no status. Same ping command and limit as `claude-tailnet-connect.ts`.
 */
export async function isMachineOnline(
  machine: string,
  workerTag: string,
  tailscale: ConnectDeps["tailscale"] = runOwnTailscale
): Promise<boolean | null> {
  const { stdout } = await tailscale(["status", "--json"], STATUS_LIMIT_MS);
  const addresses = onlineAddresses(stdout, machine, workerTag);
  if (addresses === null) return null;
  for (const address of addresses) {
    const reply = await tailscale(
      ["ping", "--until-direct=false", "--c", "3", address],
      PING_LIMIT_MS
    );
    if (/^pong from /m.test(reply.stdout)) return true;
  }
  return false;
}
