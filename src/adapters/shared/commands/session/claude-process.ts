/** Runs the installed `claude` program for `runClaudeCloudRequest`. */

import type { ClaudeCommand, ClaudeProcess } from "./claude-cloud";

function spawnInTerminal(command: ClaudeCommand, limitMs: number, program: string): ClaudeProcess {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  // A separate constant because the installed bun-types do not declare `terminal` yet.
  const options = {
    cwd: command.directory,
    timeout: limitMs,
    terminal: {
      // Wide enough that the program does not wrap the session's link.
      cols: 250,
      rows: 50,
      data: (_terminal: unknown, chunk: Uint8Array) => void writer.write(new Uint8Array(chunk)),
      exit: () => void writer.close(),
    },
  };
  const child = Bun.spawn([program, ...command.args], options);
  return { output: readable, exited: child.exited.then(() => child.exitCode) };
}

function spawnWithPipes(command: ClaudeCommand, limitMs: number, program: string): ClaudeProcess {
  const child = Bun.spawn([program, ...command.args], {
    cwd: command.directory,
    timeout: limitMs,
    stdin: new Blob([command.stdin ?? ""]),
    stdout: "pipe",
    stderr: "ignore",
  });
  return { output: child.stdout, exited: child.exited.then(() => child.exitCode) };
}

/** `program` is where `claude` is, for a process whose PATH does not have it. */
export function spawnClaude(
  command: ClaudeCommand,
  limitMs: number,
  program: string = command.program
): ClaudeProcess {
  return command.terminal
    ? spawnInTerminal(command, limitMs, program)
    : spawnWithPipes(command, limitMs, program);
}
