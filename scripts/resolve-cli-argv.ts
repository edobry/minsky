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
 * uses, replaces every action a command HAS with one that only records which
 * command was reached, and has Commander parse each argv list. A command with
 * no action gets none, so args that reach one are reported as reaching
 * nothing, as they would do nothing in the real CLI. So an unknown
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
  // ask whether one is set. resolveArgvLists refuses to run if no command in
  // the tree shows one, which is what a moved field would look like.
  return Boolean(Reflect.get(command, "_actionHandler"));
}

/** What a shared-registry command contributes to naming the command reached. */
export interface RegisteredCommandSummary {
  id: string;
  name: string;
  description: string;
}

/**
 * Parse each argv list with `program` and report what Commander reached.
 *
 * MUTATES `program`: every existing action is replaced by a recorder, and
 * every command is made to throw rather than exit or print. Give it a tree
 * built for this purpose, never one that will be used to run commands.
 */
export async function resolveArgvLists(
  program: Command,
  registered: readonly RegisteredCommandSummary[],
  inputs: readonly string[][]
): Promise<ResolvedCliArgv[]> {
  const all: Command[] = [];
  walk(program, (command) => all.push(command));
  if (!all.some(hasActionHandler)) {
    // A real CLI tree has hundreds of actions. If none shows, the private
    // field moved and nothing below could tell a runnable command from one
    // that is not: refuse rather than report every argv list as unrunnable
    // (or, worse, run a real action that was not replaced).
    throw new Error("no command in the tree shows an action; Commander internals changed?");
  }

  let reached: Command | undefined;
  for (const command of all) {
    command.exitOverride();
    command.configureOutput({ writeOut: () => {}, writeErr: () => {} });
    // Only where the CLI has an action. A command without one stays without
    // one, so args that end there reach nothing here, as in the real CLI.
    if (hasActionHandler(command)) {
      command.action(() => {
        reached = command;
      });
    }
  }

  const results: ResolvedCliArgv[] = [];
  for (const args of inputs) {
    reached = undefined;
    try {
      await program.parseAsync([...args], { from: "user" });
      const command = reached as Command | undefined;
      if (!command) {
        results.push({
          args: [...args],
          ok: false,
          code: "no-command-reached",
          message: "Commander accepted the args but they reached no command with an action",
        });
        continue;
      }
      results.push({
        args: [...args],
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
        args: [...args],
        ok: false,
        code: typeof failure.code === "string" ? failure.code : "error",
        message: String(failure.message ?? error).split("\n")[0],
      });
    }
  }
  return results;
}

async function main(): Promise<void> {
  // The input is the one command-line argument, or stdin. Read it before argv
  // is replaced below.
  const inputs: unknown = JSON.parse(process.argv[2] ?? (await readStdin()));
  if (
    !Array.isArray(inputs) ||
    !inputs.every((entry) => Array.isArray(entry) && entry.every((arg) => typeof arg === "string"))
  ) {
    throw new Error("the input must be a JSON array of string arrays");
  }

  // Both of these are process-wide, so they are set here, when this file runs
  // as a script, and never on import: a test that imports the names above
  // must not have its own argv or environment changed.
  //
  // `createCli` registers the lazily loaded command groups only for a help or
  // a bare invocation (it reads process.argv[2]). Ask for all of them: an argv
  // list may name any command.
  process.argv = [...process.argv.slice(0, 2), "--help"];
  // Importing src/cli.ts must not run the CLI.
  process.env.MINSKY_SKIP_CLI_AUTORUN = "1";

  const { createCli } = await import("../src/cli");
  const { createCliContainer } = await import("../src/composition/cli");
  const { sharedCommandRegistry } = await import("../src/adapters/shared/command-registry");

  const container = await createCliContainer();
  // The CLI initialises the container (a database connection) in a preAction
  // hook, before any action. No command runs here, so nothing needs it.
  container.initialize = async () => {};
  const program = await createCli(container);

  const results = await resolveArgvLists(
    program,
    sharedCommandRegistry.getAllCommands(),
    inputs as string[][]
  );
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
