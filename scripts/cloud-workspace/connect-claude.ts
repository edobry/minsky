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
 * already trusts. A new session takes its repository and branch from there.
 * Exit codes: 0 = done or dry run, 1 = failed.
 */

import "reflect-metadata";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createTokenProvider } from "@minsky/domain/auth";
import {
  CustomConfigFactory,
  getConfiguration,
  initializeConfiguration,
} from "@minsky/domain/configuration";
import {
  deleteBranch,
  listBranches,
  readBranchMessage,
} from "@minsky/domain/repository/github-branch-message";
import type { GitHubContext } from "@minsky/domain/repository/github-pr-operations";
import {
  createWorkerKey,
  deleteWorkerKey,
  storedClientSecret,
  WORKER_KEY_SECONDS,
  WorkerKeyError,
} from "@minsky/domain/tailscale/worker-keys";
import { parseGitHubOwnerRepo } from "@minsky/domain/uri-utils";
import {
  type ClaudeCommand,
  type ClaudeProcess,
  runClaudeCloudRequest,
} from "../../src/adapters/shared/commands/session/claude-cloud";
import {
  connectClaudeWorkspace,
  type ConnectDeps,
  WAITING_BRIEF,
} from "../../src/adapters/shared/commands/session/claude-tailnet-connect";

const CLAUDE_LIMIT_MS = 120_000;
const GIT_LIMIT_MS = 10_000;
const USAGE = `Usage: connect-claude.ts start --tag tag:<name> --environment env_<id> [--directory <path>] [--execute]
       connect-claude.ts resume --tag tag:<name> --session session_<id> [--directory <path>] [--execute]
       connect-claude.ts key-check --tag tag:<name> [--execute]`;

export interface ConnectClaudeDeps {
  /** Reads the stored credential, so it is called with `--execute` only. */
  keys(): Promise<ConnectDeps["keys"]>;
  connection(directory: string, keys: ConnectDeps["keys"]): Promise<ConnectDeps>;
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
      ? `Start a Claude cloud session in ${command.environmentId} from ${command.directory}`
      : `Use the session ${command.sessionId}, with claude run in ${command.directory}`;
  return [
    first,
    "Stop here if the machine is already connected",
    "Ask the machine for a public key, through a throwaway branch on GitHub",
    `Create ${key}`,
    "Send the key encrypted to that machine, and wait until the device answers a ping",
    "Delete the throwaway branches of this session, and the key if it was not used",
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
      brief: WAITING_BRIEF,
    },
    connection.claude,
    { onSession: ({ sessionId: id }) => deps.print(`Session: ${id}`) }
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
  const connection = await deps.connection(directory, await deps.keys());
  const sessionId =
    command.name === "start" ? await startSession(command, connection, deps) : command.sessionId;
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

function spawnInTerminal(command: ClaudeCommand): ClaudeProcess {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  // A separate constant because the installed bun-types do not declare `terminal` yet.
  const options = {
    cwd: command.directory,
    timeout: CLAUDE_LIMIT_MS,
    terminal: {
      // Wide enough that the program does not wrap the session's link.
      cols: 250,
      rows: 50,
      data: (_terminal: unknown, chunk: Uint8Array) => void writer.write(new Uint8Array(chunk)),
      exit: () => void writer.close(),
    },
  };
  const child = Bun.spawn([command.program, ...command.args], options);
  return { output: readable, exited: child.exited.then(() => child.exitCode) };
}

function spawnWithPipes(command: ClaudeCommand): ClaudeProcess {
  const child = Bun.spawn([command.program, ...command.args], {
    cwd: command.directory,
    timeout: CLAUDE_LIMIT_MS,
    stdin: new Blob([command.stdin ?? ""]),
    stdout: "pipe",
    stderr: "ignore",
  });
  return { output: child.stdout, exited: child.exited.then(() => child.exitCode) };
}

/** Never throws: a program that is not there is a failed result, as in a shell. */
async function runProgram(
  command: string[],
  timeoutMs: number,
  cwd?: string
): Promise<{ exitCode: number; stdout: string }> {
  try {
    const child = Bun.spawn(command, { cwd, timeout: timeoutMs, stdout: "pipe", stderr: "ignore" });
    const stdout = await new Response(child.stdout).text();
    return { exitCode: await child.exited, stdout };
  } catch {
    // intentional-swallow: see above.
    return { exitCode: 127, stdout: "" };
  }
}

async function gitHubOf(directory: string): Promise<GitHubContext> {
  const remote = await runProgram(["git", "remote", "get-url", "origin"], GIT_LIMIT_MS, directory);
  const repository = parseGitHubOwnerRepo(remote.stdout.trim());
  if (repository === null) {
    throw new CommandFailure("The directory is no checkout with a GitHub remote named origin.");
  }
  const { owner, repo } = repository;
  const { github } = getConfiguration();
  const userToken = github?.token ?? "";
  const tokens = createTokenProvider(github ?? {}, userToken);
  return {
    owner,
    repo,
    getToken: (role) => tokens.getToken(role, `${owner}/${repo}`),
    getUserToken: userToken ? () => tokens.getUserToken() : undefined,
  };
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
    connection: async (directory, keys) => {
      const gitHub = await gitHubOf(directory);
      return {
        keys,
        claude: {
          now: Date.now,
          spawn: (command) =>
            command.terminal ? spawnInTerminal(command) : spawnWithPipes(command),
        },
        branches: {
          read: (branch) => readBranchMessage(gitHub, branch),
          list: (prefix) => listBranches(gitHub, prefix),
          remove: (branch) => deleteBranch(gitHub, branch),
        },
        tailscale: (args, timeoutMs) => runProgram(["tailscale", ...args], timeoutMs),
        now: Date.now,
        sleep: (ms) => Bun.sleep(ms),
        onProgress: print,
      };
    },
    now: Date.now,
    print,
    printError: (line) => console.error(line),
  };
}

if (import.meta.main) {
  // Ends the process: the terminal of a start can keep it alive.
  process.exit(await runConnectClaude(process.argv.slice(2), realDeps()));
}
