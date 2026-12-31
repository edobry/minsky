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
 * Not covered: a child process started with `stdout: "inherit"`. It writes to the file descriptor
 * itself. No tool of the server starts one.
 */

import { Writable } from "node:stream";

/** Bun's `console` writes to the file descriptor itself, so it needs a switch of its own. */
function sendConsoleToStderr(): void {
  const { stderr } = process;
  const onStderr = new console.Console({ stdout: stderr, stderr });
  const replacements: Record<string, unknown> = {
    // Bun only, and not on a console made by `new Console`.
    write: (...data: (string | Uint8Array)[]) => {
      for (const part of data) stderr.write(part);
      return data.reduce((sum, part) => sum + Buffer.byteLength(part), 0);
    },
  };
  for (const [name, method] of Object.entries(onStderr)) {
    if (typeof method === "function" && name in console) replacements[name] = method.bind(onStderr);
  }
  Object.assign(console, replacements);
}

/**
 * From here on, everything the process prints to stdout goes to stderr. The returned stream is the
 * only way to the real stdout: it belongs to the transport.
 */
export function reserveStdoutForProtocol(): Writable {
  const { stdout, stderr } = process;
  const write = stdout.write.bind(stdout);
  stdout.write = stderr.write.bind(stderr) as typeof stdout.write;
  sendConsoleToStderr();
  return new Writable({
    decodeStrings: false,
    write: (chunk: string | Uint8Array, encoding, done) => {
      write(chunk as string, encoding, (error) => done(error));
    },
  });
}
