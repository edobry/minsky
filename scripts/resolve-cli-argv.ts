#!/usr/bin/env bun
/**
 * Ask the CLI's real command tree what it would do with an argv list, without
 * running any command.
 *
 * Why this exists: hooks and scripts spawn `minsky <args>`, and nothing checks
 * those args against the CLI. A caller that names a command path the CLI does
 * not have still spawns, gets "unknown command" and (for a SessionEnd hook,
 * which always exits 0) fails where nobody looks. The guard-events SessionEnd
 * hook did that on every run from the day it shipped.
 *
 * What it does: builds the command tree with the same `createCli` the binary
 * uses, replaces every command's action with one that only records which
 * command was reached, and has Commander parse each argv list. So an unknown
 * command, an unknown flag, a flag missing its value, a value given to a
 * boolean flag and an extra positional argument are each rejected by Commander
 * itself, exactly as the real CLI would reject them. Nothing is read from the
 * generated completion manifest, which can be stale.
 *
 * What it does not check: parameter validation that happens inside a command's
 * own action (the Zod schemas), because no action runs.
 *
 * Input: a JSON array of argv lists, each what follows the binary, e.g.
 *   [["observability", "guard-events", "ingest"]]. Given as the one command-line
 *   argument, or on stdin when there is no argument.
 * Output (stdout): one line, `RESOLVED_CLI_ARGV ` followed by a JSON array with
 *   one result per input, in order. Everything else on stdout is the CLI's own
 *   start-up logging and is to be ignored.
 * Exit code: 0 when every input was examined (whether or not it resolved);
 *   1 when the tree could not be built or the input could not be read.
 */
import "reflect-metadata";
import type { Command } from "commander";

export const RESULT_MARKER = "RESOLVED_CLI_ARGV ";

export interface ResolvedCliArgv {
  /** The argv list that was examined. */
  args: string[];
  /** True when Commander accepted the whole list and reached one command. */
  ok: boolean;
  /** The command names from the program down to the command reached. */
  path?: string[];
  /**
   * Ids of the shared-registry commands whose name and description are those
   * of the command reached. One id in the ordinary case; empty for a command
   * that is not in the shared registry.
   */
  commandIds?: string[];
  /** Commander's error code when it rejected the list, e.g. `commander.unknownCommand`. */
  code?: string;
  /** Commander's message when it rejected the list. */
  message?: string;
}

/** The input, when it was given as the command-line argument. Read before argv is replaced below. */
const inputArgument = process.argv[2];

// `createCli` registers the lazily loaded command groups only for a help or a
// bare invocation (it reads process.argv[2]). Ask for all of them: an argv
// list may name any command.
process.argv = [...process.argv.slice(0, 2), "--help"];
// Importing src/cli.ts must not run the CLI.
process.env.MINSKY_SKIP_CLI_AUTORUN = "1";

async function readStdin(): Promise<string> {
  return await new Response(Bun.stdin.stream()).text();
}

function walk(command: Command, visit: (command: Command) => void): void {
  visit(command);
  for (const sub of command.commands) walk(sub, visit);
}

function pathOf(command: Command): string[] {
  const names: string[] = [];
  for (let current: Command | null = command; current?.parent; current = current.parent) {
    names.unshift(current.name());
  }
  return names;
}

function hasActionHandler(command: Command): boolean {
  // Commander keeps the handler in a private field and has no public way to
  // ask whether one is set. See the check in main() that this still holds.
  return Boolean(Reflect.get(command, "_actionHandler"));
}

async function main(): Promise<void> {
  const inputs: unknown = JSON.parse(inputArgument ?? (await readStdin()));
  if (
    !Array.isArray(inputs) ||
    !inputs.every((entry) => Array.isArray(entry) && entry.every((arg) => typeof arg === "string"))
  ) {
    throw new Error("the input must be a JSON array of string arrays");
  }

  const { createCli } = await import("../src/cli");
  const { createCliContainer } = await import("../src/composition/cli");
  const { sharedCommandRegistry } = await import("../src/adapters/shared/command-registry");

  const container = await createCliContainer();
  // The CLI initialises the container (a database connection) in a preAction
  // hook, before any action. No command runs here, so nothing needs it.
  container.initialize = async () => {};
  const program = await createCli(container);

  const leaves: Command[] = [];
  walk(program, (command) => {
    if (command.commands.length === 0) leaves.push(command);
  });
  if (!leaves.some(hasActionHandler)) {
    // Every generated leaf command has an action. If none shows one, the
    // private field moved and the replacement below would miss command groups
    // that have a real action: refuse to parse anything.
    throw new Error("cannot tell which commands have an action; Commander internals changed");
  }

  let reached: Command | undefined;
  walk(program, (command) => {
    command.exitOverride();
    command.configureOutput({ writeOut: () => {}, writeErr: () => {} });
    if (command.commands.length === 0 || hasActionHandler(command)) {
      command.action(() => {
        reached = command;
      });
    }
  });

  const registered = sharedCommandRegistry.getAllCommands();
  const results: ResolvedCliArgv[] = [];
  for (const args of inputs as string[][]) {
    reached = undefined;
    try {
      await program.parseAsync(args, { from: "user" });
      const command = reached as Command | undefined;
      if (!command) {
        results.push({ args, ok: false, code: "no-command-reached", message: "no action ran" });
        continue;
      }
      results.push({
        args,
        ok: true,
        path: pathOf(command),
        commandIds: registered
          .filter((def) => def.name === command.name() && def.description === command.description())
          .map((def) => def.id)
          .sort(),
      });
    } catch (error) {
      const failure = error as { code?: unknown; message?: unknown };
      results.push({
        args,
        ok: false,
        code: typeof failure.code === "string" ? failure.code : "error",
        message: String(failure.message ?? error).split("\n")[0],
      });
    }
  }

  process.stdout.write(`\n${RESULT_MARKER}${JSON.stringify(results)}\n`);
}

if (import.meta.main) {
  try {
    await main();
    process.exit(0);
  } catch (error) {
    process.stderr.write(
      `resolve-cli-argv: ${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exit(1);
  }
}
