/**
 * Keeps stdout for the protocol when the server talks over stdio.
 *
 * There, stdout is the wire: "The server MUST NOT write anything to its stdout that is not a valid
 * MCP message", and stderr is for logging
 * (https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#stdio). Some clients
 * skip a line that is no message, others drop the server. Text gets there from anywhere in the
 * process: a greeting, a command's own output, a library. So the switch is made once, for the whole
 * process, and not at each message.
 *
 * Which transport a server uses is known once its options are parsed, and text can come before that.
 * So `src/cli.ts` reserves stdout as soon as it sees `mcp start`, and the command gives it back when
 * it does not serve stdio.
 *
 * Not covered: a child process started with `stdout: "inherit"`, which writes to the file descriptor
 * itself (no tool of the server starts one), and code that kept a method of `console` from before.
 */

import { Writable } from "node:stream";

interface Reservation {
  output: Writable;
  release: () => void;
}

let reservation: Reservation | undefined;

/** Whether the command line starts a tool server, whatever its transport. */
export function startsToolServer(argv: readonly string[]): boolean {
  const args = argv.slice(2);
  const [first, second] = args.filter((arg) => !arg.startsWith("-"));
  return first === "mcp" && second === "start" && !args.includes("--help") && !args.includes("-h");
}

/** Bun's `console` writes to the file descriptor itself, so it needs a switch of its own. */
function consoleOnStderr(): Record<string, unknown> {
  const { stderr } = process;
  const onStderr = new console.Console({ stdout: stderr, stderr });
  const methods: Record<string, unknown> = {
    // Bun only, and not on a console made by `new Console`.
    write: (...data: (string | Uint8Array)[]) => {
      for (const part of data) stderr.write(part);
      return data.reduce((sum, part) => sum + Buffer.byteLength(part), 0);
    },
  };
  for (const [name, method] of Object.entries(onStderr)) {
    if (typeof method === "function" && name in console) methods[name] = method.bind(onStderr);
  }
  return methods;
}

/**
 * From here on, everything the process prints to stdout goes to stderr. The returned stream is the
 * only way to the real stdout: it belongs to the transport. A second call returns the same stream.
 */
export function reserveStdoutForProtocol(): Writable {
  if (reservation) return reservation.output;
  const { stdout, stderr } = process;
  const original = stdout.write;
  const write = original.bind(stdout);
  const methods = consoleOnStderr();
  const before = Object.fromEntries(
    Object.entries(console).filter(([name]) => Object.hasOwn(methods, name))
  );
  stdout.write = stderr.write.bind(stderr) as typeof stdout.write;
  Object.assign(console, methods);
  reservation = {
    output: new Writable({
      decodeStrings: false,
      write: (chunk: string | Uint8Array, encoding, done) => {
        write(chunk as string, encoding, (error) => done(error));
      },
    }),
    release: () => {
      stdout.write = original;
      Object.assign(console, before);
    },
  };
  return reservation.output;
}

/** Prints to stdout again, for a server that does not use it as its wire. */
export function releaseStdout(): void {
  reservation?.release();
  reservation = undefined;
}
