#!/usr/bin/env bun
/**
 * Start or resume a Claude cloud session and connect its machine to live Minsky
 * over the private Tailnet. Nobody types a key.
 *
 *   bun scripts/cloud-workspace/connect-claude.ts start --tag tag:<name> \
 *     --environment env_<id> [--directory <path>] [--execute]
 *   bun scripts/cloud-workspace/connect-claude.ts resume --tag tag:<name> \
 *     --session session_<id> [--directory <path>] [--execute]
 *   bun scripts/cloud-workspace/connect-claude.ts key-check --tag tag:<name> [--execute]
 *
 * Without `--execute` it only prints what it would do: it reads no credential and
 * calls nobody. `key-check` creates one key, checks it, deletes it unused and
 * prints everything about it but the key.
 *
 * The directory (default: the current one) must be a checkout that Claude Code
 * already trusts. A new session takes its repository and branch from there. A
 * resumed session keeps its own checkout, on whatever branch, and its environment.
 * Exit codes: 0 = done or dry run, 1 = failed.
 */

import "reflect-metadata";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  CustomConfigFactory,
  getConfiguration,
  initializeConfiguration,
} from "@minsky/domain/configuration";
import { claudeSessionUrl } from "@minsky/domain/session/cloud/claude-session";
import { writeStartMessage } from "@minsky/domain/session/cloud/join-message";
import {
  createWorkerKey,
  deleteWorkerKey,
  storedClientSecret,
  WORKER_KEY_SECONDS,
  WorkerKeyError,
} from "@minsky/domain/tailscale/worker-keys";
import { regionRelayHosts } from "@minsky/domain/tailscale/relays";
import { runClaudeCloudRequest } from "../../src/adapters/shared/commands/session/claude-cloud";
import {
  connectClaudeWorkspace,
  type ConnectDeps,
} from "../../src/adapters/shared/commands/session/claude-tailnet-connect";
import { spawnClaude } from "./claude-process";

const CLAUDE_LIMIT_MS = 120_000;
const SESSION_NAME = "Minsky cloud workspace";
const USAGE = `Usage: connect-claude.ts start --tag tag:<name> --environment env_<id> [--directory <path>] [--execute]
       connect-claude.ts resume --tag tag:<name> --session session_<id> [--directory <path>] [--execute]
       connect-claude.ts key-check --tag tag:<name> [--execute]`;

export interface ConnectClaudeDeps {
  /** Reads the stored credential, so it is called with `--execute` only. */
  keys(): Promise<ConnectDeps["keys"]>;
  connection(keys: ConnectDeps["keys"]): ConnectDeps;
  now(): number;
  print(line: string): void;
  printError(line: string): void;
}

/** A failure whose text is fixed here and safe to show. */
class CommandFailure extends Error {}

type Command = { workerTag: string; execute: boolean } & (
  | { name: "start"; environmentId: string; directory: string }
  | { name: "resume"; sessionId: string; directory: string }
  | { name: "key-check" }
);

/** Arguments that are not understood are not repeated: one could be a key, pasted by mistake. */
function parseCommand(args: readonly string[]): Command {
  const text = { type: "string" } as const;
  const options = {
    tag: text,
    environment: text,
    session: text,
    directory: text,
    execute: { type: "boolean" },
  } as const;
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], options, allowPositionals: true });
  } catch {
    // intentional-swallow: the error quotes the argument.
    throw new CommandFailure(USAGE);
  }
  const { tag, environment, session, execute = false } = parsed.values;
  const [name, ...rest] = parsed.positionals;
  if (rest.length > 0 || !tag || !/^tag:[A-Za-z][A-Za-z0-9-]*$/.test(tag)) {
    throw new CommandFailure(USAGE);
  }
  const directory = resolve(parsed.values.directory ?? ".");
  const common = { workerTag: tag, execute };
  if (name === "start" && !session && /^env_[A-Za-z0-9]+$/.test(environment ?? "")) {
    return { name, environmentId: environment ?? "", directory, ...common };
  }
  if (name === "resume" && !environment && /^session_[A-Za-z0-9]+$/.test(session ?? "")) {
    return { name, sessionId: session ?? "", directory, ...common };
  }
  if (name === "key-check" && !session && !environment) return { name, ...common };
  throw new CommandFailure(USAGE);
}

function planOf(command: Command): string[] {
  const key = `one Tailnet key: single use, ephemeral, pre-approved, ${command.workerTag}, ${WORKER_KEY_SECONDS} seconds`;
  if (command.name === "key-check") return [`Create ${key}`, "Check it, then delete it unused"];
  const first =
    command.name === "start"
      ? `Start a Claude cloud session "${SESSION_NAME}" in ${command.environmentId} from ${command.directory}`
      : `Use the session ${command.sessionId}, with claude run in ${command.directory}`;
  return [
    first,
    "Stop here if the machine is already connected",
    `Create ${key}`,
    "Send the key to the session in one message, which a hook on the machine takes before the model sees it",
    "If the device is not online 2 minutes later, send one more message without the key, so " +
      "that the session can propose hosts that its environment lacks, on a card",
    "Wait until the device answers a ping, and delete the key if it was not used",
  ];
}

async function checkKey(workerTag: string, deps: ConnectClaudeDeps): Promise<void> {
  const keys = await deps.keys();
  const startedAt = deps.now();
  // `create` has compared expiry, flags and tag with Tailscale's reply, or it throws.
  const { id, expiresAt } = await keys.create(workerTag);
  const lifetimeSeconds = Math.round((Date.parse(expiresAt) - startedAt) / 1000);
  deps.print(`Key ${id} was created and is as ordered.`);
  deps.print(`Lifetime by this Mac's clock: ${lifetimeSeconds} seconds, until ${expiresAt}`);
  deps.print("Flags: single use, ephemeral, pre-approved");
  deps.print(`Tag: ${workerTag}`);
  await keys.remove({ id, expiresAt });
  deps.print("It was deleted unused.");
}

async function startSession(
  { directory, environmentId }: { directory: string; environmentId: string },
  connection: ConnectDeps,
  deps: ConnectClaudeDeps
): Promise<string> {
  const { outcome, issues, sessionId } = await runClaudeCloudRequest(
    {
      kind: "start",
      launchId: crypto.randomUUID(),
      directory,
      environmentId,
      name: SESSION_NAME,
      brief: writeStartMessage(),
    },
    connection.claude,
    {
      onSession: ({ sessionId: id }) => {
        deps.print(`Session: ${id}`);
        deps.print(`Link: ${claudeSessionUrl(id)}`);
      },
    }
  );
  if (outcome === "created" && sessionId !== undefined) return sessionId;
  const advice = sessionId
    ? `Look at the session ${sessionId}, then use \`resume\` for it`
    : "Look for a new session on claude.ai before you start another one";
  throw new CommandFailure(
    `The start is not confirmed (${[outcome, ...issues].join(", ")}). ${advice}. No key was created.`
  );
}

async function connect(
  command: Extract<Command, { directory: string }>,
  deps: ConnectClaudeDeps
): Promise<void> {
  const { directory, workerTag } = command;
  // Before the start, so that a missing credential does not leave a session behind.
  const connection = deps.connection(await deps.keys());
  const sessionId =
    command.name === "start" ? await startSession(command, connection, deps) : command.sessionId;
  // A start has printed it already; a card can wait there.
  if (command.name === "resume") deps.print(`Link: ${claudeSessionUrl(sessionId)}`);
  const result = await connectClaudeWorkspace({ sessionId, directory, workerTag }, connection);
  for (const note of result.notes) deps.print(note);
  if (result.status === "failed") {
    throw new CommandFailure(`Failed at the step "${result.failedStep}": ${result.message}`);
  }
  const already = result.alreadyConnected ? "was already" : "is";
  deps.print(`${result.deviceName} ${already} connected (${result.address}).`);
}

/** Returns the exit code. */
export async function runConnectClaude(
  args: readonly string[],
  deps: ConnectClaudeDeps
): Promise<number> {
  try {
    const command = parseCommand(args);
    if (!command.execute) {
      deps.print("Dry run; nothing was called. With --execute:");
      planOf(command).forEach((step, index) => deps.print(`${index + 1}. ${step}`));
    } else if (command.name === "key-check") {
      await checkKey(command.workerTag, deps);
    } else {
      await connect(command, deps);
    }
    return 0;
  } catch (error) {
    // Any other error may quote what it worked on, which can be a credential.
    const known = error instanceof CommandFailure || error instanceof WorkerKeyError;
    deps.printError(known ? error.message : "The command broke off with an unexpected error.");
    return 1;
  }
}

/** Never throws: a program that is not there is a failed result, as in a shell. */
async function runProgram(
  command: string[],
  timeoutMs: number
): Promise<{ exitCode: number; stdout: string }> {
  try {
    const child = Bun.spawn(command, { timeout: timeoutMs, stdout: "pipe", stderr: "ignore" });
    const stdout = await new Response(child.stdout).text();
    return { exitCode: await child.exited, stdout };
  } catch {
    // intentional-swallow: see above.
    return { exitCode: 127, stdout: "" };
  }
}

function realDeps(): ConnectClaudeDeps {
  const print = (line: string) => console.log(line);
  return {
    keys: async () => {
      await initializeConfiguration(new CustomConfigFactory(), { workingDirectory: process.cwd() });
      const clientSecret = storedClientSecret(getConfiguration());
      return {
        create: (tag) => createWorkerKey({ clientSecret, tag }, fetch),
        remove: (key) => deleteWorkerKey({ clientSecret, key }, fetch),
      };
    },
    connection: (keys) => ({
      keys,
      claude: {
        now: Date.now,
        spawn: (command) => spawnClaude(command, CLAUDE_LIMIT_MS),
      },
      tailscale: (args, timeoutMs) => runProgram(["tailscale", ...args], timeoutMs),
      now: Date.now,
      sleep: (ms) => Bun.sleep(ms),
      relayHosts: () => regionRelayHosts(),
      // The configuration is there: `keys` has read it before a connection is made.
      cockpitUrl: getConfiguration().mcp?.entityLinks?.cockpitUrl,
      onProgress: print,
    }),
    now: Date.now,
    print,
    printError: (line) => console.error(line),
  };
}

if (import.meta.main) {
  // Ends the process: the terminal of a start can keep it alive.
  process.exit(await runConnectClaude(process.argv.slice(2), realDeps()));
}
