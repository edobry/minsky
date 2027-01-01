/** Runs the installed `claude` program for `runClaudeCloudRequest`. */

import type { ClaudeCommand, ClaudeProcess } from "./claude-cloud";

const EXIT_DRAIN_MS = 100;

interface TerminalHandle {
  close?: () => void;
}

function spawnInTerminal(command: ClaudeCommand, limitMs: number, program: string): ClaudeProcess {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  let closed = false;
  let terminalRef: TerminalHandle | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;

  const finish = (terminal?: TerminalHandle): void => {
    if (closed) return;
    closed = true;
    if (drainTimer !== undefined) {
      clearTimeout(drainTimer);
      drainTimer = undefined;
    }
    try {
      (terminal ?? terminalRef)?.close?.();
    } catch {
      // intentional-swallow: the terminal may already be closed when the program ends.
    }
    void writer.close().catch(() => {
      // intentional-swallow: the reader may have stopped before the stream closed.
    });
  };

  // A separate constant because the installed bun-types do not declare `terminal` yet.
  const options = {
    cwd: command.directory,
    timeout: limitMs,
    terminal: {
      // Wide enough that the program does not wrap the session's link.
      cols: 250,
      rows: 50,
      data: (terminal: TerminalHandle, chunk: Uint8Array) => {
        terminalRef ??= terminal;
        if (closed) return;
        void writer.write(new Uint8Array(chunk)).catch(() => {
          // intentional-swallow: the stream may already be closed or cancelled.
        });
      },
      exit: (terminal: TerminalHandle) => finish(terminal),
    },
  };
  const child = Bun.spawn([program, ...command.args], options);
  terminalRef ??= (child as { terminal?: TerminalHandle }).terminal;
  const exited = child.exited.then(() => child.exitCode);
  void child.exited.then(
    () => {
      if (closed) return;
      // Close after a short drain if `terminal.exit` does not fire (e.g. after timeout kill).
      drainTimer = setTimeout(() => finish(), EXIT_DRAIN_MS);
    },
    () => finish()
  );
  return { output: readable, exited };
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
