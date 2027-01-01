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
 * `src/cli.ts` makes it at the start of the process, because loading the configuration can log.
 *
 * Not covered: a child process started with `stdout: "inherit"`, which writes to the file descriptor
 * itself (no tool of the server starts one), and code that kept a method of `console` from before.
 */

import { Writable } from "node:stream";

let protocolOutput: Writable | undefined;

/** Whether stdout belongs to the protocol in this process. */
export function isStdoutReserved(): boolean {
  return protocolOutput !== undefined;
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
  if (protocolOutput) return protocolOutput;
  const { stdout, stderr } = process;
  const write = stdout.write.bind(stdout);
  stdout.write = stderr.write.bind(stderr) as typeof stdout.write;
  Object.assign(console, consoleOnStderr());
  protocolOutput = new Writable({
    decodeStrings: false,
    write: (chunk: string | Uint8Array, encoding, done) => {
      write(chunk as string, encoding, (error) => done(error));
    },
  });
  return protocolOutput;
}
