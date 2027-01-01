#!/usr/bin/env bun
/**
 * Forwards a loopback TCP port in a cloud worker to Postgres on a tailnet host.
 * Each connection gets a dedicated process for the selected worker transport.
 *
 * This helper takes no credentials. It carries the bytes of a connection without
 * reading them, and its own output names only connection numbers and outcomes.
 *
 * Usage:
 *   bun scripts/cloud-workspace/postgres-forward.ts \
 *     --transport codex-proxy --target-host <machine>.<tailnet>.ts.net --target-port 15432 --local-port 15432
 */
import { createServer } from "node:net";
import { posix } from "node:path";
import { Duplex, Readable, Writable } from "node:stream";
import { parseArgs } from "node:util";

export const LOOPBACK_HOST = "127.0.0.1";

const CODEX_PROXY = "proxy:8088";
const RESERVED_LOCAL_PORT = 6543;
const MAX_PORT = 65535;
const PORT_PATTERN = /^[1-9][0-9]{0,4}$/;
const TAILNET_HOST_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2}ts\.net$/;
const OUTCOME_CLOSED = "closed" as const;
const OUTCOME_TRANSPORT_FAILED = "transport-failed" as const;
const OUTCOME_CLIENT_FAILED = "client-failed" as const;
const OUTCOME_CANCELLED = "cancelled" as const;
const USAGE =
  "Usage: postgres-forward.ts --transport <codex-proxy|tailscale> --target-host <machine>.<tailnet>.ts.net " +
  "--target-port <port> --local-port <port> [--tailscale-client <path>] [--tailscale-socket <path>]";

export type ForwardTarget = { host: string; port: number } & (
  | { transport: "codex-proxy" }
  | { transport: "tailscale"; client?: string; socket?: string }
);

export interface ForwarderSettings {
  target: ForwardTarget;
  localPort: number;
}

export type TransportExit = { kind: "exited"; code: number | null } | { kind: "start-failed" };

export interface ForwardTransport {
  stdin: Writable;
  stdout: Readable;
  /** Resolves once and never rejects. */
  exited: Promise<TransportExit>;
  /** Must make `exited` resolve. */
  kill(): void;
}

export type ConnectionOutcome =
  | typeof OUTCOME_CLOSED
  | typeof OUTCOME_TRANSPORT_FAILED
  | typeof OUTCOME_CLIENT_FAILED
  | typeof OUTCOME_CANCELLED;

export type ForwarderEvent =
  | { kind: "connection-ended"; connection: number; outcome: ConnectionOutcome }
  | { kind: "listener-failed" };

export interface ForwardListenerOptions {
  host: typeof LOOPBACK_HOST;
  port: number;
  onConnection(client: Duplex): void;
  /** Called for a failure after listening has started. */
  onError(): void;
}

export interface ForwardListener {
  /** Bound TCP port when resolved by a real loopback listener. */
  port?: number;
  close(): Promise<void>;
}

export interface ForwarderDependencies {
  listen(options: ForwardListenerOptions): Promise<ForwardListener>;
  openTransport(target: ForwardTarget): ForwardTransport;
  report(event: ForwarderEvent): void;
}

export interface PostgresForwarder {
  /** Closes the listener and all connections. Repeated calls share one result. */
  stop(): Promise<void>;
}

export interface WorkerTransportSpawnSpec {
  command: string;
  args: string[];
  options: { stdin: "pipe"; stdout: "pipe"; stderr: "ignore"; env: Record<string, string> };
}

/** Its message never contains the rejected value, which may be a pasted secret. */
export class ForwarderInputError extends Error {
  override name = "ForwarderInputError";
}

export function parseTailnetHost(value: string): string {
  const host = value.toLowerCase();
  if (!TAILNET_HOST_PATTERN.test(host)) {
    throw new ForwarderInputError(
      "The target host must be a full Tailscale DNS name: <machine>.<tailnet>.ts.net"
    );
  }
  return host;
}

export function parsePort(value: string, label: string): number {
  const port = PORT_PATTERN.test(value) ? Number(value) : 0;
  if (port < 1 || port > MAX_PORT) {
    throw new ForwarderInputError(`The ${label} must be a whole number from 1 to ${MAX_PORT}`);
  }
  return port;
}

function readOptions(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      options: {
        transport: { type: "string", multiple: true },
        "target-host": { type: "string", multiple: true },
        "tailscale-client": { type: "string", multiple: true },
        "tailscale-socket": { type: "string", multiple: true },
        "target-port": { type: "string", multiple: true },
        "local-port": { type: "string", multiple: true },
      },
    }).values;
  } catch {
    // intentional-swallow: the parser's message repeats the argument it rejected.
    throw new ForwarderInputError(USAGE);
  }
}

function singleOption(values: string[] | undefined): string {
  const value = values?.[0];
  if (values?.length !== 1 || value === undefined) throw new ForwarderInputError(USAGE);
  return value;
}

function clientPath(values: string[] | undefined): string | undefined {
  if (!values) return undefined;
  const path = values[0];
  if (
    values.length !== 1 ||
    !path ||
    !posix.isAbsolute(path) ||
    /[\0\r\n]/.test(path) ||
    path.split("/").includes("..") ||
    posix.normalize(path) !== path
  ) {
    throw new ForwarderInputError(USAGE);
  }
  return path;
}

export function parseForwarderArguments(argv: string[]): ForwarderSettings {
  const options = readOptions(argv);
  const transport = singleOption(options.transport);
  if (transport !== "codex-proxy" && transport !== "tailscale") {
    throw new ForwarderInputError(USAGE);
  }
  const host = singleOption(options["target-host"]);
  const targetPort = singleOption(options["target-port"]);
  const localPort = singleOption(options["local-port"]);
  const client = clientPath(options["tailscale-client"]);
  const socket = clientPath(options["tailscale-socket"]);
  const address = { host: parseTailnetHost(host), port: parsePort(targetPort, "target port") };
  const port = parsePort(localPort, "local port");
  if (port === RESERVED_LOCAL_PORT) {
    throw new ForwarderInputError(
      `The local port must not be ${RESERVED_LOCAL_PORT}, which is reserved for the transaction pooler`
    );
  }
  if (transport === "codex-proxy") {
    if (client || socket) throw new ForwarderInputError(USAGE);
    return { target: { transport, ...address }, localPort: port };
  }
  return {
    target: { transport, ...address, ...(client && { client }), ...(socket && { socket }) },
    localPort: port,
  };
}

export function workerTransportCommand(
  target: ForwardTarget,
  environment: Record<string, string | undefined>
): WorkerTransportSpawnSpec {
  // The worker's environment can hold database and provider credentials.
  const env: Record<string, string> = {};
  for (const name of ["PATH", "HOME"]) {
    const value = environment[name];
    if (value !== undefined) env[name] = value;
  }
  // Keep the destination name intact for DNS inside the provider VPN.
  const destination = [target.host, String(target.port)];
  const route =
    target.transport === "codex-proxy"
      ? { command: "nc.openbsd", args: ["-N", "-X", "connect", "-x", CODEX_PROXY, ...destination] }
      : {
          command: target.client ?? "tailscale",
          args: [...(target.socket ? [`--socket=${target.socket}`] : []), "nc", ...destination],
        };
  return { ...route, options: { stdin: "pipe", stdout: "pipe", stderr: "ignore", env } };
}

function wrapFileSink(sink: Bun.FileSink): Writable {
  const settle = (
    op: () => number | Promise<number>,
    label: string,
    cb: (err?: Error | null) => void
  ) => {
    try {
      const res = op();
      if (res instanceof Promise) {
        void res.then(
          () => cb(),
          (err) => cb(err instanceof Error ? err : new Error(label))
        );
      } else cb();
    } catch (err) {
      cb(err instanceof Error ? err : new Error(label));
    }
  };
  return new Writable({
    write(chunk, _encoding, cb) {
      settle(
        () => {
          sink.write(chunk);
          return sink.flush();
        },
        "stdin write failed",
        cb
      );
    },
    final(cb) {
      settle(() => sink.end(), "stdin end failed", cb);
    },
    destroy(err, cb) {
      try {
        void Promise.resolve(sink.end()).catch(() => {});
      } catch {
        // intentional-swallow: destroying stdin during shutdown may fail if pipe already closed.
      }
      cb(err);
    },
  });
}

function wrapReadableStream(stream: ReadableStream<Uint8Array>): Readable {
  const reader = stream.getReader();
  let reading = false;
  return new Readable({
    read() {
      if (reading) return;
      reading = true;
      void reader.read().then(
        ({ done, value }) => {
          reading = false;
          if (!this.destroyed) this.push(done ? null : Buffer.from(value));
        },
        (err) => {
          reading = false;
          if (!this.destroyed) {
            this.destroy(err instanceof Error ? err : new Error("stdout read failed"));
          }
        }
      );
    },
    destroy(err, cb) {
      void reader.cancel().catch(() => {});
      cb(err);
    },
  });
}

export function openForwardTransport(target: ForwardTarget): ForwardTransport {
  const { command, args, options } = workerTransportCommand(target, process.env);
  let child: Bun.Subprocess<"pipe", "pipe", "ignore">;
  try {
    child = Bun.spawn([command, ...args], options);
  } catch {
    // intentional-swallow: spawn errors can embed paths or OS diagnostics; classify cleanly.
    return {
      stdin: new Writable({ write: (_c, _e, cb) => cb(new Error("transport failed to start")) }),
      stdout: new Readable({
        read() {
          this.push(null);
        },
      }),
      exited: Promise.resolve({ kind: "start-failed" }),
      kill: () => {},
    };
  }
  const exited: Promise<TransportExit> = child.exited.then(
    (code) => ({ kind: "exited", code: child.signalCode ? null : code }),
    () => ({ kind: "start-failed" })
  );
  return {
    stdin: wrapFileSink(child.stdin),
    stdout: wrapReadableStream(child.stdout),
    exited,
    // SIGKILL cannot be ignored, and this process has no state to clean up.
    kill: () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // intentional-swallow: process may already have exited before cleanup kills it.
      }
    },
  };
}

export function listenOnLoopback(options: ForwardListenerOptions): Promise<ForwardListener> {
  return new Promise((resolve, reject) => {
    // Without allowHalfOpen, a client that ends its side would lose the pending response.
    const server = createServer({ allowHalfOpen: true }, options.onConnection);
    server.once("error", reject);
    server.listen({ host: options.host, port: options.port }, () => {
      server.off("error", reject);
      server.on("error", () => options.onError());
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : options.port;
      resolve({ port, close: () => new Promise<void>((closed) => server.close(() => closed())) });
    });
  });
}

/**
 * Connects one client to one transport and resolves after the process has exited.
 * An end on one side is passed on while the other direction stays open.
 */
export async function bridgeConnection(
  client: Duplex,
  transport: ForwardTransport,
  signal: AbortSignal
): Promise<ConnectionOutcome> {
  const { stdin, stdout } = transport;
  let exit: TransportExit | undefined;
  let inputFailed = false;
  let cancel: () => void = () => {};

  const outcome = await new Promise<ConnectionOutcome>((resolve) => {
    const finishAfterExit = (): void => {
      if (exit && client.writableFinished) {
        // A zero exit can race a failed or unfinished write. Once the child
        // has gone we cannot confirm delivery of any bytes still in flight.
        const inputComplete =
          !inputFailed &&
          !stdin.errored &&
          stdin.writableLength === 0 &&
          (!stdin.writableEnded || stdin.writableFinished);
        const cleanExit = exit.kind === "exited" && exit.code === 0;
        resolve(
          inputComplete && stdout.readableEnded && cleanExit
            ? OUTCOME_CLOSED
            : OUTCOME_TRANSPORT_FAILED
        );
      }
    };

    // The error listeners stay attached: destroying a stream can still emit an error.
    client.on("error", () => resolve(OUTCOME_CLIENT_FAILED));
    client.once("close", () => {
      if (!client.readableEnded || !client.writableFinished) resolve(OUTCOME_CLIENT_FAILED);
    });
    client.once("finish", finishAfterExit);

    stdout.on("error", () => resolve(OUTCOME_TRANSPORT_FAILED));
    stdout.once("close", () => {
      // A closed pipe without EOF can truncate a response even if the process exits zero.
      // Drain bytes already queued to the client and stop the broken transport.
      if (stdout.readableEnded) return;
      if (!exit) transport.kill();
      client.end();
    });
    // Output already produced is still delivered, so this does not end the connection here.
    stdin.on("error", () => {
      inputFailed = true;
      if (!exit) transport.kill();
    });

    void transport.exited.then((result) => {
      exit = result;
      if (result.kind === "start-failed") {
        resolve(OUTCOME_TRANSPORT_FAILED);
        return;
      }
      // Discard further client bytes; unread bytes would turn the close into a reset.
      client.unpipe(stdin);
      client.resume();
      finishAfterExit();
    });

    cancel = () => resolve(OUTCOME_CANCELLED);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();

    client.pipe(stdin);
    stdout.pipe(client);
  });

  // The signal outlives the connection and would keep its streams in memory.
  signal.removeEventListener("abort", cancel);
  client.unpipe(stdin);
  stdout.unpipe(client);
  client.destroy();
  stdin.destroy();
  stdout.destroy();
  if (!exit) transport.kill();
  await transport.exited;
  return outcome;
}

export async function startPostgresForwarder(
  settings: ForwarderSettings,
  dependencies: ForwarderDependencies
): Promise<PostgresForwarder> {
  const controller = new AbortController();
  const active = new Set<Promise<void>>();
  let connectionCount = 0;
  let stopping: Promise<void> | undefined;

  const serve = async (client: Duplex, connection: number): Promise<void> => {
    let outcome: ConnectionOutcome;
    try {
      const transport = dependencies.openTransport(settings.target);
      outcome = await bridgeConnection(client, transport, controller.signal);
    } catch {
      // intentional-swallow: the outcome is reported below; the error may hold raw detail.
      client.destroy();
      outcome = OUTCOME_TRANSPORT_FAILED;
    }
    dependencies.report({ kind: "connection-ended", connection, outcome });
  };

  const listener = await dependencies.listen({
    host: LOOPBACK_HOST,
    port: settings.localPort,
    onConnection: (client) => {
      if (controller.signal.aborted) {
        client.destroy();
        return;
      }
      connectionCount += 1;
      const connection = serve(client, connectionCount);
      active.add(connection);
      void connection.finally(() => active.delete(connection));
    },
    onError: () => dependencies.report({ kind: "listener-failed" }),
  });

  const stop = async (): Promise<void> => {
    controller.abort();
    await Promise.all([listener.close(), ...active]);
  };
  return {
    stop: () => {
      stopping ??= stop();
      return stopping;
    },
  };
}

function reportToStderr(event: ForwarderEvent): void {
  process.stderr.write(
    event.kind === "connection-ended"
      ? `connection ${event.connection}: ${event.outcome}\n`
      : "listener failed\n"
  );
}

async function main(): Promise<void> {
  try {
    const settings = parseForwarderArguments(process.argv.slice(2));
    const forwarder = await startPostgresForwarder(settings, {
      listen: listenOnLoopback,
      openTransport: openForwardTransport,
      report: reportToStderr,
    });
    const stop = (): void => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      void forwarder.stop().catch(() => {
        // intentional-swallow: shutdown error details are not printed; exit non-zero.
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    process.stderr.write(`listening on ${LOOPBACK_HOST}:${settings.localPort}\n`);
  } catch (error) {
    const message =
      error instanceof ForwarderInputError ? error.message : "Could not listen on the local port";
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
