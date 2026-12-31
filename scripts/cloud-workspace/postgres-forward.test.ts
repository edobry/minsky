import {
  BasicConstraintsExtension,
  PemConverter,
  SubjectAlternativeNameExtension,
  X509CertificateGenerator,
} from "@peculiar/x509";
import { beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { connect as netConnect, createServer as netCreateServer } from "node:net";
import { Duplex, Readable, Writable } from "node:stream";
import {
  checkServerIdentity,
  connect as tlsConnect,
  createServer as tlsCreateServer,
  type PeerCertificate,
} from "node:tls";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import {
  applyLocalCliSelection,
  applyLocalCliSelectionForHook,
  LOCAL_CLI_SELECTION_RELATIVE_PATH,
  LocalCliMaintenanceHoldError,
  LocalCliSelectionError,
  resolveLocalMigrationLogin,
  selectedCliUrl,
  type LocalCliSelectionDeps,
} from "../../packages/domain/src/configuration/local-cli-selection";
import { loadEnvironmentConfiguration } from "../../packages/domain/src/configuration/sources/environment";
import {
  resetSelectedPasswordsForTests,
  resolvePostgresTlsConnection,
} from "../../packages/domain/src/persistence/postgres-tls";
import { buildPostgresClient } from "../../packages/domain/src/persistence/providers/postgres-provider";
import { DrizzleSessionRepository } from "../../packages/domain/src/session/drizzle-session-repository";
import {
  postgresSessions,
  toPostgresInsert,
  type PostgresSessionRecord,
} from "../../packages/domain/src/storage/schemas/session-schema";
import {
  bridgeConnection,
  listenOnLoopback,
  LOOPBACK_HOST,
  openForwardTransport,
  parseForwarderArguments,
  parsePort,
  parseTailnetHost,
  startPostgresForwarder,
  workerTransportCommand,
} from "./postgres-forward";
import type {
  ForwarderEvent,
  ForwardListenerOptions,
  ForwardTransport,
  TransportExit,
} from "./postgres-forward";

const TARGET_HOST = "db-host.example-tailnet.ts.net";
const ASSIGNED_TARGET_PORT = 15432;
const LOCAL_PORT = 15432;
const ALT_LOCAL_PORT = 51282;
const RESERVED_POOLER_PORT = 6543;
const TARGET = {
  host: TARGET_HOST,
  port: ASSIGNED_TARGET_PORT,
  transport: "tailscale" as const,
};
const SMALL_BUFFER = 4;
const CHUNKS = ["aaaa", "bbbb", "cccc", "dddd", "eeee", "ffff", "gggg", "hhhh"];
const RESPONSE = "response";
const CLEAN_EXIT: TransportExit = { kind: "exited", code: 0 };
const EVENT_CONNECTION_ENDED = "connection-ended" as const;
const OUTCOME_TRANSPORT_FAILED = "transport-failed" as const;
const OUTCOME_CLOSED = "closed" as const;
const WORKER_HOME = "/worker-home";
const FORWARDER_SCRIPT = "scripts/cloud-workspace/postgres-forward.ts";
const FLAG_TAILSCALE_CLIENT = "--tailscale-client";
const FLAG_TAILSCALE_SOCKET = "--tailscale-socket";
const EC_ALGO = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;
const CERT_VALIDITY = {
  notBefore: new Date("2026-01-01T00:00:00Z"),
  notAfter: new Date("2028-01-01T00:00:00Z"),
};

interface SyntheticTlsPki {
  caCert: string;
  otherCaCert: string;
  cliCert: string;
  cliKey: string;
  serverCert: string;
  serverKey: string;
  wrongHostServerCert: string;
  wrongHostServerKey: string;
  untrustedServerCert: string;
  untrustedServerKey: string;
}

async function generateSyntheticCa(cn: string) {
  const keys = await crypto.subtle.generateKey(EC_ALGO, true, ["sign", "verify"]);
  const name = `CN=${cn}`;
  const cert = await X509CertificateGenerator.createSelfSigned({
    keys,
    name,
    ...CERT_VALIDITY,
    signingAlgorithm: EC_ALGO,
    extensions: [new BasicConstraintsExtension(true, undefined, true)],
  });
  return {
    name,
    signingKey: keys.privateKey,
    certPem: `${cert.toString("pem")}\n`,
  };
}

async function generateSyntheticLeaf(
  ca: Awaited<ReturnType<typeof generateSyntheticCa>>,
  cn: string,
  dnsNames?: string[]
) {
  const keys = await crypto.subtle.generateKey(EC_ALGO, true, ["sign", "verify"]);
  const extensions =
    dnsNames && dnsNames.length > 0
      ? [
          new BasicConstraintsExtension(false, undefined, true),
          new SubjectAlternativeNameExtension(
            dnsNames.map((value) => ({ type: "dns" as const, value }))
          ),
        ]
      : [new BasicConstraintsExtension(false, undefined, true)];
  const cert = await X509CertificateGenerator.create({
    publicKey: keys.publicKey,
    signingKey: ca.signingKey,
    subject: `CN=${cn}`,
    issuer: ca.name,
    ...CERT_VALIDITY,
    signingAlgorithm: EC_ALGO,
    extensions,
  });
  const keyPem = PemConverter.encode(
    await crypto.subtle.exportKey("pkcs8", keys.privateKey),
    "PRIVATE KEY"
  );
  return { certPem: `${cert.toString("pem")}\n`, keyPem: `${keyPem}\n` };
}

/** Collects writes. While held, the write in progress does not complete. */
class Sink {
  readonly chunks: string[] = [];
  private held = false;
  private pending: (() => void) | undefined;

  hold(): void {
    this.held = true;
  }

  release(): void {
    this.held = false;
    const pending = this.pending;
    this.pending = undefined;
    pending?.();
  }

  accept(chunk: Buffer, done: () => void): void {
    this.chunks.push(chunk.toString());
    if (this.held) this.pending = done;
    else done();
  }

  get text(): string {
    return this.chunks.join("");
  }
}

class FakeClient extends Duplex {
  readonly sink = new Sink();

  constructor() {
    super({ allowHalfOpen: true, highWaterMark: SMALL_BUFFER });
  }

  override _read(): void {}

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    this.sink.accept(chunk, done);
  }
}

class FakeTransport implements ForwardTransport {
  readonly sink = new Sink();
  readonly stdin: Writable;
  readonly stdout = new Readable({ highWaterMark: SMALL_BUFFER, read() {} });
  readonly exited: Promise<TransportExit>;
  killCount = 0;
  private resolveExit: (exit: TransportExit) => void = () => {};

  constructor() {
    this.stdin = new Writable({
      highWaterMark: SMALL_BUFFER,
      write: (chunk: Buffer, _encoding, done) => this.sink.accept(chunk, done),
    });
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  exit(exit: TransportExit): void {
    this.resolveExit(exit);
  }

  finish(exit: TransportExit = CLEAN_EXIT): void {
    this.stdout.push(null);
    this.exit(exit);
  }

  kill(): void {
    this.killCount += 1;
    this.finish({ kind: "exited", code: null });
  }
}

/** Lets queued stream callbacks run; no wall-clock wait is involved. */
async function drainCallbacks(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function startBridge() {
  const client = new FakeClient();
  const transport = new FakeTransport();
  const controller = new AbortController();
  const outcome = bridgeConnection(client, transport, controller.signal);
  return { client, transport, controller, outcome };
}

/** Wraps a real loopback TCP socket to an offline test server as a ForwardTransport. */
function loopbackTcpTransport(port: number): ForwardTransport {
  const socket = netConnect({ host: LOOPBACK_HOST, port });
  let failed = false;
  const exited = new Promise<TransportExit>((resolve) => {
    socket.on("error", () => {
      failed = true;
    });
    socket.once("close", (hadError) => {
      resolve({ kind: "exited", code: failed || hadError ? 1 : 0 });
    });
  });
  return {
    stdin: socket,
    stdout: socket,
    exited,
    kill: () => {
      socket.destroy();
    },
  };
}

/** Allocates a free ephemeral IPv4 loopback port and releases it immediately. */
async function reserveEphemeralLoopbackPort(): Promise<number> {
  const probe = netCreateServer();
  probe.listen({ host: LOOPBACK_HOST, port: 0 });
  await once(probe, "listening");
  const address = probe.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  if (port < 1) throw new Error("failed to allocate loopback port");
  return port;
}

/** Reads all text from a loopback TCP connection until EOF. */
function readTcpResponse(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: LOOPBACK_HOST, port });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    socket.once("error", reject);
    socket.once("end", () => {
      socket.end();
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

/** Expects a TCP connection to the closed loopback port to fail with an error. */
function expectTcpRefused(port: number): Promise<NodeJS.ErrnoException> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: LOOPBACK_HOST, port });
    socket.once("connect", () => {
      socket.destroy();
      reject(new Error(`Expected port ${port} to refuse connections`));
    });
    socket.once("error", (err) => {
      socket.destroy();
      resolve(err as NodeJS.ErrnoException);
    });
  });
}

describe("target validation", () => {
  test("accepts a full tailnet name and lowercases it", () => {
    expect(parseTailnetHost(TARGET_HOST)).toBe(TARGET_HOST);
    expect(parseTailnetHost("DB-Host.Example-Tailnet.TS.net")).toBe(TARGET_HOST);
  });

  test.each([
    "",
    "localhost",
    "db-host",
    "100.64.0.1",
    "db.example.com",
    "example-tailnet.ts.net",
    "a.b.example-tailnet.ts.net",
    "db-host.example-tailnet.ts.net.",
    "db-host.example-tailnet.ts.net.example.com",
    "--socket.example-tailnet.ts.net",
    "db-.example-tailnet.ts.net",
    "db host.example-tailnet.ts.net",
    "db;id.example-tailnet.ts.net",
    "db-host.example-tailnet.ts.net\n",
    `${"a".repeat(64)}.example-tailnet.ts.net`,
  ])("rejects %j as a host", (value) => {
    expect(() => parseTailnetHost(value)).toThrow("Tailscale DNS name");
  });

  test("accepts the ends of the TCP port range", () => {
    expect(parsePort("1", "target port")).toBe(1);
    expect(parsePort("65535", "target port")).toBe(65535);
  });

  test.each(["", "0", "65536", "-1", "+5432", "05432", "5432.0", "5e3", " 5432", "5432\n"])(
    "rejects %j as a port",
    (value) => {
      expect(() => parsePort(value, "target port")).toThrow("target port");
    }
  );

  test("does not repeat a rejected value, which may be a pasted connection string", () => {
    const pasted = "postgres://user:synthetic-password@db.example.com/app";
    const attempts = [
      () => parseTailnetHost(pasted),
      () => parsePort(pasted, "target port"),
      () => parseForwarderArguments([pasted]),
      () => parseForwarderArguments([`--${pasted}`]),
    ];

    for (const attempt of attempts) {
      let message = "";
      try {
        attempt();
      } catch (error) {
        message = String(error);
      }
      expect(message).not.toBe("");
      expect(message).not.toContain("synthetic-password");
    }
  });

  test("reads the assigned target port and local port from the arguments", () => {
    expect(
      parseForwarderArguments([
        "--transport",
        "tailscale",
        "--target-host",
        TARGET_HOST,
        "--target-port",
        String(ASSIGNED_TARGET_PORT),
        "--local-port",
        String(LOCAL_PORT),
      ])
    ).toEqual({ target: TARGET, localPort: LOCAL_PORT });

    expect(
      parseForwarderArguments([
        "--transport",
        "codex-proxy",
        "--target-host",
        TARGET_HOST,
        "--target-port",
        String(ASSIGNED_TARGET_PORT),
        "--local-port",
        String(ALT_LOCAL_PORT),
      ])
    ).toEqual({
      target: { transport: "codex-proxy", host: TARGET_HOST, port: ASSIGNED_TARGET_PORT },
      localPort: ALT_LOCAL_PORT,
    });
  });

  test("requires every argument", () => {
    expect(() => parseForwarderArguments(["--target-host", TARGET_HOST])).toThrow("Usage");
  });

  test("rejects duplicate target-host, target-port and local-port flags", () => {
    const valid = [
      "--transport",
      "tailscale",
      "--target-host",
      TARGET_HOST,
      "--target-port",
      String(ASSIGNED_TARGET_PORT),
      "--local-port",
      String(LOCAL_PORT),
    ];
    expect(() =>
      parseForwarderArguments([...valid, "--target-host", "other.example-tailnet.ts.net"])
    ).toThrow("Usage");
    expect(() => parseForwarderArguments([...valid, "--target-port", "5432"])).toThrow("Usage");
    expect(() =>
      parseForwarderArguments([...valid, "--local-port", String(ALT_LOCAL_PORT)])
    ).toThrow("Usage");
  });

  test("rejects reserved transaction pooler port 6543 as local port", () => {
    expect(() =>
      parseForwarderArguments([
        "--transport",
        "tailscale",
        "--target-host",
        TARGET_HOST,
        "--target-port",
        String(ASSIGNED_TARGET_PORT),
        "--local-port",
        String(RESERVED_POOLER_PORT),
      ])
    ).toThrow("6543");
  });
});

describe("worker database transport", () => {
  const destination = [
    "--target-host",
    TARGET_HOST,
    "--target-port",
    String(ASSIGNED_TARGET_PORT),
    "--local-port",
    String(LOCAL_PORT),
  ];

  // Updating workerTransportCommand assertions from node:child_process { shell: false, stdio }
  // to Bun.spawn { stdin: "pipe", stdout: "pipe", stderr: "ignore" } (Bun.spawn takes an argv
  // array directly and never invokes a shell; satisfies no-restricted-imports / bun_over_node).
  test("a Claude worker uses its installed executable and its own daemon socket", () => {
    const home = "/home/workspace owner/.cache/minsky-cloud-tailnet";
    const client = `${home}/bin/tailscale`;
    const socket = `${home}/tailscaled.sock`;
    const { target } = parseForwarderArguments([
      "--transport",
      "tailscale",
      ...destination,
      FLAG_TAILSCALE_CLIENT,
      client,
      FLAG_TAILSCALE_SOCKET,
      socket,
    ]);
    const { command, args, options } = workerTransportCommand(target, {
      HOME: "/home/workspace owner",
    });
    expect(command).toBe(client);
    expect(args).toEqual([`--socket=${socket}`, "nc", TARGET_HOST, String(ASSIGNED_TARGET_PORT)]);
    expect(options).toEqual({
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: { HOME: "/home/workspace owner" },
    });
  });

  test.each([FLAG_TAILSCALE_CLIENT, FLAG_TAILSCALE_SOCKET])(
    "rejects ambiguous, unnormalized or inappropriate %s",
    (flag) => {
      const base = ["--transport", "tailscale", ...destination, flag];
      expect(() => parseForwarderArguments([...base, "relative"])).toThrow("Usage");
      expect(() => parseForwarderArguments([...base, "/opt/../client"])).toThrow("Usage");
      expect(() => parseForwarderArguments([...base, "/opt/client\n"])).toThrow("Usage");
      expect(() =>
        parseForwarderArguments([...base, "/opt/client", flag, "/other/client"])
      ).toThrow("Usage");
      expect(() =>
        parseForwarderArguments(["--transport", "codex-proxy", ...destination, flag, "/opt/client"])
      ).toThrow("Usage");
    }
  );

  test("a Codex worker passes the private name to the provider proxy for resolution", () => {
    const { target } = parseForwarderArguments(["--transport", "codex-proxy", ...destination]);
    expect(target).toEqual({ ...TARGET, transport: "codex-proxy" });
    const { command, args, options } = workerTransportCommand(target, {
      PATH: "/usr/bin",
      PGPASSWORD: "synthetic",
    });
    expect(command).toBe("nc.openbsd");
    expect(args).toEqual([
      "-N",
      "-X",
      "connect",
      "-x",
      "proxy:8088",
      TARGET_HOST,
      String(ASSIGNED_TARGET_PORT),
    ]);
    expect(options).toEqual({
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: { PATH: "/usr/bin" },
    });
  });

  test("the CLI never guesses a transport or silently replaces it", () => {
    expect(() => parseForwarderArguments(destination)).toThrow("Usage");
    expect(() => parseForwarderArguments(["--transport", "other", ...destination])).toThrow(
      "Usage"
    );
    expect(() =>
      parseForwarderArguments([
        "--transport",
        "tailscale",
        "--transport",
        "codex-proxy",
        ...destination,
      ])
    ).toThrow("Usage");
  });

  test("uses an argument array for Bun.spawn and discards child stderr", () => {
    const { command, args, options } = workerTransportCommand(TARGET, {});

    expect(command).toBe("tailscale");
    expect(args).toEqual(["nc", TARGET_HOST, String(ASSIGNED_TARGET_PORT)]);
    expect(options).toEqual({
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: {},
    });
  });

  test("passes only the path and home directory to the process", () => {
    const { options } = workerTransportCommand(TARGET, {
      PATH: "/usr/bin",
      HOME: "/home/worker",
      PGPASSWORD: "synthetic",
      DATABASE_URL: "synthetic",
    });

    expect(options.env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/worker",
    });
  });
});

describe("bridgeConnection", () => {
  test("carries bytes in both directions", async () => {
    const { client, transport, outcome } = startBridge();

    client.push("query");
    transport.stdout.push(RESPONSE);
    client.push(null);
    await once(transport.stdin, "finish");
    transport.finish();

    expect(await outcome).toBe(OUTCOME_CLOSED);
    expect(transport.sink.text).toBe("query");
    expect(client.sink.text).toBe(RESPONSE);
    expect(transport.killCount).toBe(0);
  });

  test("stops reading the client while the transport is not accepting bytes", async () => {
    const { client, transport, outcome } = startBridge();
    transport.sink.hold();

    for (const chunk of CHUNKS) client.push(chunk);
    client.push(null);
    await drainCallbacks();

    expect(transport.sink.chunks).toHaveLength(1);
    expect(transport.stdin.writableLength).toBeLessThan(CHUNKS.join("").length);
    expect(client.readableLength).toBeGreaterThan(0);

    const finished = once(transport.stdin, "finish");
    transport.sink.release();
    await finished;
    transport.finish();

    expect(await outcome).toBe(OUTCOME_CLOSED);
    expect(transport.sink.text).toBe(CHUNKS.join(""));
  });

  test("stops reading the transport while the client is not accepting bytes", async () => {
    const { client, transport, outcome } = startBridge();
    client.sink.hold();

    for (const chunk of CHUNKS) transport.stdout.push(chunk);
    transport.finish();
    await drainCallbacks();

    expect(client.sink.chunks).toHaveLength(1);
    expect(client.writableLength).toBeLessThan(CHUNKS.join("").length);
    expect(transport.stdout.readableLength).toBeGreaterThan(0);

    client.sink.release();

    expect(await outcome).toBe(OUTCOME_CLOSED);
    expect(client.sink.text).toBe(CHUNKS.join(""));
  });

  test("still delivers a response after the client ends its side", async () => {
    const { client, transport, outcome } = startBridge();

    client.push(null);
    await once(transport.stdin, "finish");
    transport.stdout.push(RESPONSE);
    transport.finish();

    expect(await outcome).toBe(OUTCOME_CLOSED);
    expect(client.sink.text).toBe(RESPONSE);
  });

  test("still accepts client bytes after the transport ends its side", async () => {
    const { client, transport, outcome } = startBridge();

    transport.stdout.push(null);
    await once(client, "finish");
    client.push("last");
    client.push(null);
    await once(transport.stdin, "finish");
    transport.exit(CLEAN_EXIT);

    expect(await outcome).toBe(OUTCOME_CLOSED);
    expect(transport.sink.text).toBe("last");
    expect(transport.killCount).toBe(0);
  });

  test("delivers pending output when the process fails, then closes the client", async () => {
    const { client, transport, outcome } = startBridge();

    transport.stdout.push(RESPONSE);
    transport.finish({ kind: "exited", code: 1 });

    expect(await outcome).toBe(OUTCOME_TRANSPORT_FAILED);
    expect(client.sink.text).toBe(RESPONSE);
    expect(client.destroyed).toBe(true);
  });

  test("a transport closing its output without EOF fails even on exit zero", async () => {
    const { client, transport, outcome } = startBridge();
    transport.stdout.push(RESPONSE);
    await drainCallbacks();
    transport.stdout.destroy();
    transport.exit(CLEAN_EXIT);

    expect(await outcome).toBe(OUTCOME_TRANSPORT_FAILED);
    expect(client.sink.text).toBe(RESPONSE);
    expect(client.destroyed).toBe(true);
  });

  test("closes the client when the process cannot start", async () => {
    const { client, transport, outcome } = startBridge();

    transport.exit({ kind: "start-failed" });

    expect(await outcome).toBe(OUTCOME_TRANSPORT_FAILED);
    expect(client.destroyed).toBe(true);
  });

  test("a broken input after exit zero cannot turn queued output into a clean close", async () => {
    const { client, transport, outcome } = startBridge();
    client.sink.hold();
    transport.sink.hold();
    client.push("query");
    transport.stdout.push(RESPONSE);
    await drainCallbacks();
    expect(transport.stdin.writableLength).toBeGreaterThan(0);

    transport.finish();
    await drainCallbacks();
    transport.stdin.destroy(new Error("synthetic broken pipe"));
    await drainCallbacks();
    client.sink.release();

    expect(await outcome).toBe(OUTCOME_TRANSPORT_FAILED);
    expect(client.sink.text).toBe(RESPONSE);
    expect(transport.killCount).toBe(0);
  });

  test("exit zero with an unfinished input write cannot report a clean close", async () => {
    const { client, transport, outcome } = startBridge();
    transport.sink.hold();
    client.push("query");
    await drainCallbacks();
    expect(transport.stdin.writableLength).toBeGreaterThan(0);

    transport.finish();

    expect(await outcome).toBe(OUTCOME_TRANSPORT_FAILED);
    expect(client.destroyed).toBe(true);
    expect(transport.killCount).toBe(0);
  });

  test("kills the process when its input breaks and keeps its pending output", async () => {
    const { client, transport, outcome } = startBridge();

    transport.stdout.push(RESPONSE);
    transport.stdin.destroy(new Error("synthetic broken pipe"));

    expect(await outcome).toBe(OUTCOME_TRANSPORT_FAILED);
    expect(transport.killCount).toBe(1);
    expect(client.sink.text).toBe(RESPONSE);
  });

  test.each([undefined, new Error("synthetic reset")])(
    "kills the process when the client disappears (%p)",
    async (error) => {
      const { client, transport, outcome } = startBridge();

      client.destroy(error);

      expect(await outcome).toBe("client-failed");
      expect(transport.killCount).toBe(1);
    }
  );

  test("kills the process and closes the client on cancellation", async () => {
    const { client, transport, controller, outcome } = startBridge();

    controller.abort();

    expect(await outcome).toBe("cancelled");
    expect(transport.killCount).toBe(1);
    expect(client.destroyed).toBe(true);
  });

  test("cancels a connection that is held up by backpressure", async () => {
    const { client, transport, controller, outcome } = startBridge();
    client.sink.hold();
    for (const chunk of CHUNKS) transport.stdout.push(chunk);
    await drainCallbacks();

    controller.abort();

    expect(await outcome).toBe("cancelled");
    expect(transport.killCount).toBe(1);
  });
});

async function startFakeForwarder(openTransport?: () => ForwardTransport) {
  const transports: FakeTransport[] = [];
  const events: ForwarderEvent[] = [];
  const listenCalls: ForwardListenerOptions[] = [];
  let openCount = 0;
  let closeCount = 0;

  const forwarder = await startPostgresForwarder(
    { target: TARGET, localPort: LOCAL_PORT },
    {
      listen: async (options) => {
        listenCalls.push(options);
        return {
          close: async () => {
            closeCount += 1;
          },
        };
      },
      openTransport: () => {
        openCount += 1;
        if (openTransport) return openTransport();
        const transport = new FakeTransport();
        transports.push(transport);
        return transport;
      },
      report: (event) => events.push(event),
    }
  );

  const connect = (): FakeClient => {
    const client = new FakeClient();
    listenCalls[0]?.onConnection(client);
    return client;
  };
  const transportAt = (index: number): FakeTransport => {
    const transport = transports[index];
    if (!transport) throw new Error(`No transport was opened at index ${index}`);
    return transport;
  };
  return {
    forwarder,
    connect,
    transportAt,
    events,
    listenCalls,
    openCount: () => openCount,
    closeCount: () => closeCount,
  };
}

describe("startPostgresForwarder", () => {
  test("listens on IPv4 loopback and opens nothing before a client connects", async () => {
    const harness = await startFakeForwarder();

    expect(LOOPBACK_HOST).toBe("127.0.0.1");
    expect(harness.listenCalls).toHaveLength(1);
    expect(harness.listenCalls[0]).toMatchObject({ host: "127.0.0.1", port: LOCAL_PORT });
    expect(harness.openCount()).toBe(0);
  });

  test("gives each connection its own process and keeps the others after a failure", async () => {
    const harness = await startFakeForwarder();
    const first = harness.connect();
    const second = harness.connect();
    expect(harness.openCount()).toBe(2);

    const firstClosed = once(first, "close");
    harness.transportAt(0).finish({ kind: "exited", code: 1 });
    await firstClosed;

    const secondInput = harness.transportAt(1);
    second.push("second");
    second.push(null);
    await once(secondInput.stdin, "finish");
    const secondClosed = once(second, "close");
    secondInput.finish();
    await secondClosed;
    await drainCallbacks();

    expect(harness.transportAt(0).sink.text).toBe("");
    expect(secondInput.sink.text).toBe("second");
    expect(harness.openCount()).toBe(2);
    expect(harness.events).toEqual([
      { kind: EVENT_CONNECTION_ENDED, connection: 1, outcome: OUTCOME_TRANSPORT_FAILED },
      { kind: EVENT_CONNECTION_ENDED, connection: 2, outcome: OUTCOME_CLOSED },
    ]);
  });

  test("closes the client without a retry when opening the transport throws", async () => {
    const harness = await startFakeForwarder(() => {
      throw new Error("synthetic secret detail");
    });

    const client = harness.connect();
    await drainCallbacks();

    expect(client.destroyed).toBe(true);
    expect(harness.openCount()).toBe(1);
    expect(harness.events).toEqual([
      { kind: EVENT_CONNECTION_ENDED, connection: 1, outcome: OUTCOME_TRANSPORT_FAILED },
    ]);
  });

  test("stop closes the listener and every connection, once", async () => {
    const harness = await startFakeForwarder();
    const clients = [harness.connect(), harness.connect()];

    await Promise.all([harness.forwarder.stop(), harness.forwarder.stop()]);

    expect(harness.closeCount()).toBe(1);
    expect(clients.map((client) => client.destroyed)).toEqual([true, true]);
    expect([harness.transportAt(0).killCount, harness.transportAt(1).killCount]).toEqual([1, 1]);
  });

  test("refuses a connection that arrives after stop", async () => {
    const harness = await startFakeForwarder();
    await harness.forwarder.stop();

    const client = harness.connect();

    expect(client.destroyed).toBe(true);
    expect(harness.openCount()).toBe(0);
  });

  test("reports a listener failure without its details", async () => {
    const harness = await startFakeForwarder();

    harness.listenCalls[0]?.onError();

    expect(harness.events).toEqual([{ kind: "listener-failed" }]);
  });
});

describe("real loopback forwarder and subprocess transport", () => {
  test("real listenOnLoopback and openForwardTransport forward explicit socket argv without shell expansion and shut down cleanly", async () => {
    const socket = "/home/workspace owner/.cache/minsky-cloud-tailnet/tailscaled.sock";
    const events: ForwarderEvent[] = [];
    let boundPort = 0;

    const forwarder = await startPostgresForwarder(
      {
        target: {
          transport: "tailscale",
          host: TARGET_HOST,
          port: ASSIGNED_TARGET_PORT,
          client: "/bin/echo",
          socket,
        },
        localPort: 0,
      },
      {
        listen: async (options) => {
          const listener = await listenOnLoopback(options);
          boundPort = listener.port ?? 0;
          return listener;
        },
        openTransport: openForwardTransport,
        report: (event) => events.push(event),
      }
    );

    try {
      expect(boundPort).toBeGreaterThan(0);
      const output = await readTcpResponse(boundPort);
      expect(output).toBe(`--socket=${socket} nc ${TARGET_HOST} ${ASSIGNED_TARGET_PORT}\n`);
    } finally {
      await forwarder.stop();
    }

    expect(events).toEqual([
      { kind: EVENT_CONNECTION_ENDED, connection: 1, outcome: OUTCOME_CLOSED },
    ]);
    const refused = await expectTcpRefused(boundPort);
    expect(refused.code).toBe("ECONNREFUSED");
  });

  test("openForwardTransport reports transport-failed without fallback when executable is missing", async () => {
    const events: ForwarderEvent[] = [];
    let boundPort = 0;

    const forwarder = await startPostgresForwarder(
      {
        target: {
          transport: "tailscale",
          host: TARGET_HOST,
          port: ASSIGNED_TARGET_PORT,
          client: "/nonexistent/minsky-missing-tailscale-client",
        },
        localPort: 0,
      },
      {
        listen: async (options) => {
          const listener = await listenOnLoopback(options);
          boundPort = listener.port ?? 0;
          return listener;
        },
        openTransport: openForwardTransport,
        report: (event) => events.push(event),
      }
    );

    try {
      const closed = new Promise<void>((resolve) => {
        const socket = netConnect({ host: LOOPBACK_HOST, port: boundPort });
        socket.on("error", () => {});
        socket.once("close", () => resolve());
      });
      await closed;
    } finally {
      await forwarder.stop();
    }

    expect(events).toEqual([
      { kind: EVENT_CONNECTION_ENDED, connection: 1, outcome: OUTCOME_TRANSPORT_FAILED },
    ]);
  });

  test("openForwardTransport reports transport-failed when the child exits non-zero", async () => {
    const events: ForwarderEvent[] = [];
    let boundPort = 0;

    const forwarder = await startPostgresForwarder(
      {
        target: {
          transport: "tailscale",
          host: TARGET_HOST,
          port: ASSIGNED_TARGET_PORT,
          client: "/bin/cat",
          socket: "/nonexistent/tailscaled.sock",
        },
        localPort: 0,
      },
      {
        listen: async (options) => {
          const listener = await listenOnLoopback(options);
          boundPort = listener.port ?? 0;
          return listener;
        },
        openTransport: openForwardTransport,
        report: (event) => events.push(event),
      }
    );

    try {
      const closed = new Promise<void>((resolve) => {
        const socket = netConnect({ host: LOOPBACK_HOST, port: boundPort });
        socket.on("error", () => {});
        socket.once("close", () => resolve());
      });
      await closed;
    } finally {
      await forwarder.stop();
    }

    expect(events).toEqual([
      { kind: EVENT_CONNECTION_ENDED, connection: 1, outcome: OUTCOME_TRANSPORT_FAILED },
    ]);
  });

  test("actual CLI rejects secrets without echoing them, rejects port 6543, and shuts down cleanly on SIGTERM", async () => {
    const minimalEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: WORKER_HOME };

    // Invalid input carrying a synthetic secret must fail closed without echoing the secret.
    const badProc = Bun.spawn(
      [
        process.execPath,
        FORWARDER_SCRIPT,
        "--transport",
        "tailscale",
        "--target-host",
        "postgres://user:synthetic-cli-secret@db.example.com/app",
        "--target-port",
        String(ASSIGNED_TARGET_PORT),
        "--local-port",
        String(LOCAL_PORT),
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: minimalEnv }
    );
    const [badCode, badStderr] = await Promise.all([
      badProc.exited,
      new Response(badProc.stderr).text(),
    ]);
    expect(badCode).toBe(1);
    expect(badStderr).toContain("Tailscale DNS name");
    expect(badStderr).not.toContain("synthetic-cli-secret");

    // Reserved pooler port 6543 must be rejected before listening.
    const poolerProc = Bun.spawn(
      [
        process.execPath,
        FORWARDER_SCRIPT,
        "--transport",
        "codex-proxy",
        "--target-host",
        TARGET_HOST,
        "--target-port",
        String(ASSIGNED_TARGET_PORT),
        "--local-port",
        String(RESERVED_POOLER_PORT),
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: minimalEnv }
    );
    const [poolerCode, poolerStderr] = await Promise.all([
      poolerProc.exited,
      new Response(poolerProc.stderr).text(),
    ]);
    expect(poolerCode).toBe(1);
    expect(poolerStderr).toContain("6543");

    // Real CLI run on an ephemeral loopback port, handling a connection then stopping on SIGTERM.
    const freePort = await reserveEphemeralLoopbackPort();
    const socket = `${WORKER_HOME}/.cache/minsky-cloud-tailnet/tailscaled.sock`;
    const cliProc = Bun.spawn(
      [
        process.execPath,
        FORWARDER_SCRIPT,
        "--transport",
        "tailscale",
        FLAG_TAILSCALE_CLIENT,
        "/bin/echo",
        FLAG_TAILSCALE_SOCKET,
        socket,
        "--target-host",
        TARGET_HOST,
        "--target-port",
        String(ASSIGNED_TARGET_PORT),
        "--local-port",
        String(freePort),
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: minimalEnv }
    );

    const stderrReader = cliProc.stderr.getReader();
    const decoder = new TextDecoder();
    let stderrText = "";
    const readyLine = `listening on ${LOOPBACK_HOST}:${freePort}`;
    try {
      while (!stderrText.includes(readyLine)) {
        const next = await stderrReader.read();
        if (next.done) break;
        stderrText += decoder.decode(next.value, { stream: true });
      }
      expect(stderrText).toContain(readyLine);

      const forwarded = await readTcpResponse(freePort);
      expect(forwarded).toBe(`--socket=${socket} nc ${TARGET_HOST} ${ASSIGNED_TARGET_PORT}\n`);

      cliProc.kill("SIGTERM");
      const exitCode = await cliProc.exited;
      expect(exitCode).toBe(0);
    } finally {
      stderrReader.releaseLock();
      cliProc.kill("SIGKILL");
      await cliProc.exited;
    }

    const refused = await expectTcpRefused(freePort);
    expect(refused.code).toBe("ECONNREFUSED");
  });
});

describe("worker database selection", () => {
  let pki: SyntheticTlsPki;

  beforeAll(async () => {
    const ca = await generateSyntheticCa("minsky-synthetic-forward-ca");
    const otherCa = await generateSyntheticCa("minsky-untrusted-forward-ca");
    const cli = await generateSyntheticLeaf(ca, "minsky_cli");
    const server = await generateSyntheticLeaf(ca, "localhost", [
      "localhost",
      "postgres.local-minsky.svc.cluster.local",
    ]);
    const wrongHostServer = await generateSyntheticLeaf(ca, "wrong-host.example.test", [
      "wrong-host.example.test",
    ]);
    const untrustedServer = await generateSyntheticLeaf(otherCa, "localhost", ["localhost"]);
    pki = {
      caCert: ca.certPem,
      otherCaCert: otherCa.certPem,
      cliCert: cli.certPem,
      cliKey: cli.keyPem,
      serverCert: server.certPem,
      serverKey: server.keyPem,
      wrongHostServerCert: wrongHostServer.certPem,
      wrongHostServerKey: wrongHostServer.keyPem,
      untrustedServerCert: untrustedServer.certPem,
      untrustedServerKey: untrustedServer.keyPem,
    };
  });

  function fixture(overrides?: {
    port?: number;
    selectionOverride?: Record<string, unknown>;
    env?: Record<string, string | undefined>;
    argv?: readonly string[];
  }) {
    const tlsDir = `${WORKER_HOME}/trust`;
    const passwordFile = `${WORKER_HOME}/client-password`;
    const selection = overrides?.selectionOverride ?? {
      version: 1,
      mode: "cli",
      database: "synthetic",
      port: overrides?.port ?? LOCAL_PORT,
      tlsDir,
      passwordFile,
    };
    const files = new Map([
      [`${WORKER_HOME}/${LOCAL_CLI_SELECTION_RELATIVE_PATH}`, JSON.stringify(selection)],
      [passwordFile, "invented-login"],
      [`${tlsDir}/ca.crt`, pki.caCert],
      [`${tlsDir}/tls.crt`, pki.cliCert],
      [`${tlsDir}/tls.key`, pki.cliKey],
    ]);
    const deps: LocalCliSelectionDeps = {
      env: { HOME: WORKER_HOME, ...overrides?.env },
      argv: overrides?.argv ?? ["session", "get"],
      uid: 1000,
      configurationInitialized: false,
      stat: (path) =>
        files.has(path) ||
        [
          "/",
          WORKER_HOME,
          `${WORKER_HOME}/.local`,
          `${WORKER_HOME}/.local/state`,
          `${WORKER_HOME}/.local/state/minsky`,
          tlsDir,
        ].includes(path)
          ? {
              uid: 1000,
              mode: files.has(path) ? 0o600 : 0o700,
              isFile: files.has(path),
              isDirectory: !files.has(path),
              isSymlink: false,
            }
          : null,
      readFile: (path) => {
        const entry = files.get(path);
        if (!entry) throw new Error("unavailable input");
        return entry;
      },
    };
    return { deps, files, selection, tlsDir };
  }

  test("the CLI and hooks select the same endpoint and reject a different server identity", () => {
    const { deps, selection, tlsDir } = fixture();
    try {
      expect(applyLocalCliSelection(deps).status).toBe("applied");
      const address = selectedCliUrl(deps.env);
      if (!address) throw new Error("selection missing");
      expect(new URL(address).password).toBe("");
      const connection = resolvePostgresTlsConnection(address, {
        env: deps.env,
        readFile: deps.readFile,
        isDirectory: (path) => path === tlsDir,
      });
      expect(connection?.host).toBe("127.0.0.1");
      expect(connection?.port).toBe(selection.port as number);
      expect(connection?.database).toBe(selection.database as string);
      expect(connection?.username).toBe("minsky_cli");
      expect(connection?.ssl.servername).toBe("localhost");
      expect(connection?.ssl.rejectUnauthorized).toBe(true);
      if (!connection) throw new Error("missing TLS configuration");
      const certificate = (name: string) => ({ subjectaltname: `DNS:${name}` }) as PeerCertificate;
      expect(
        checkServerIdentity(connection.ssl.servername, certificate("localhost"))
      ).toBeUndefined();
      expect(
        checkServerIdentity(connection.ssl.servername, certificate("different.test"))
      ).toBeInstanceOf(Error);
      const hook = fixture().deps;
      expect(applyLocalCliSelectionForHook(false, hook).status).toBe("applied");
      expect(selectedCliUrl(hook.env)).toBe(address);
      expect(hook.env.MINSKY_AUTO_MIGRATE).toBe("false");
    } finally {
      resetSelectedPasswordsForTests();
    }
  });

  test("ordinary environment config and buildPostgresClient wire the selected loopback endpoint and strict TLS", () => {
    const { deps, tlsDir } = fixture({
      env: { DATABASE_URL: "postgresql://controller:pw@127.0.0.1:5432/other" },
    });
    try {
      expect(applyLocalCliSelection(deps).status).toBe("applied");
      expect(deps.env.DATABASE_URL).toBeUndefined();
      const envConfig = loadEnvironmentConfiguration(deps.env);
      const pgConfig = envConfig.persistence?.postgres;
      expect(envConfig.persistence?.backend).toBe("postgres");
      const expectedUrl = `postgresql://minsky_cli@${LOOPBACK_HOST}:${LOCAL_PORT}/synthetic?sslmode=verify-full`;
      expect(pgConfig?.connectionString).toBe(expectedUrl);
      expect(pgConfig?.sessionConnectionString).toBe(expectedUrl);

      const factoryCalls: unknown[] = [];
      const fakeFactory = ((...callArgs: unknown[]) => {
        factoryCalls.push(callArgs);
        return {} as never;
      }) as unknown as Parameters<typeof buildPostgresClient>[1];

      buildPostgresClient({ connectionString: pgConfig?.connectionString ?? "" }, fakeFactory, {
        env: deps.env,
        readFile: deps.readFile,
        isDirectory: (path) => path === tlsDir,
      });

      expect(factoryCalls).toHaveLength(1);
      const [firstArg] = factoryCalls[0] as [Record<string, unknown>];
      expect(firstArg).toMatchObject({
        host: LOOPBACK_HOST,
        port: LOCAL_PORT,
        database: "synthetic",
        username: "minsky_cli",
        password: "invented-login",
        ssl: {
          ca: pki.caCert,
          cert: pki.cliCert,
          key: pki.cliKey,
          rejectUnauthorized: true,
          servername: "localhost",
        },
      });
    } finally {
      resetSelectedPasswordsForTests();
    }
  });

  test("real mTLS handshake through listenOnLoopback accepts localhost and rejects wrong identity or untrusted CA", async () => {
    async function runTlsThroughForwarder(serverCert: string, serverKey: string) {
      let seenClientCn = "";
      const tlsServer = tlsCreateServer(
        {
          ca: pki.caCert,
          cert: serverCert,
          key: serverKey,
          requestCert: true,
          rejectUnauthorized: true,
        },
        (socket) => {
          seenClientCn = socket.getPeerCertificate().subject?.CN ?? "";
          socket.once("data", (data) => {
            socket.end(`ack:${data.toString("utf8")}`);
          });
        }
      );
      tlsServer.listen({ host: LOOPBACK_HOST, port: 0 });
      await once(tlsServer, "listening");
      const tlsAddr = tlsServer.address();
      const tlsPort = typeof tlsAddr === "object" && tlsAddr !== null ? tlsAddr.port : 0;

      let forwardPort = 0;
      const forwarder = await startPostgresForwarder(
        { target: TARGET, localPort: 0 },
        {
          listen: async (options) => {
            const listener = await listenOnLoopback(options);
            forwardPort = listener.port ?? 0;
            return listener;
          },
          openTransport: () => loopbackTcpTransport(tlsPort),
          report: () => {},
        }
      );

      try {
        const { deps, tlsDir } = fixture({ port: forwardPort });
        applyLocalCliSelection(deps);
        const pgConfig = loadEnvironmentConfiguration(deps.env).persistence?.postgres;
        const connection = resolvePostgresTlsConnection(pgConfig?.connectionString ?? "", {
          env: deps.env,
          readFile: deps.readFile,
          isDirectory: (path) => path === tlsDir,
        });
        if (!connection) throw new Error("expected verified TLS connection");

        const reply = await new Promise<string>((resolve, reject) => {
          const client = tlsConnect({
            host: connection.host,
            port: connection.port,
            ca: connection.ssl.ca,
            cert: connection.ssl.cert,
            key: connection.ssl.key,
            rejectUnauthorized: connection.ssl.rejectUnauthorized,
            servername: connection.ssl.servername,
          });
          const chunks: Buffer[] = [];
          client.once("secureConnect", () => {
            client.write("ping");
          });
          client.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          client.once("error", (err) => {
            client.destroy();
            reject(err);
          });
          client.once("end", () => {
            client.end();
            resolve(Buffer.concat(chunks).toString("utf8"));
          });
        });
        return { reply, seenClientCn };
      } finally {
        resetSelectedPasswordsForTests();
        await forwarder.stop();
        await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
      }
    }

    const ok = await runTlsThroughForwarder(pki.serverCert, pki.serverKey);
    expect(ok).toEqual({ reply: "ack:ping", seenClientCn: "minsky_cli" });

    await expect(
      runTlsThroughForwarder(pki.wrongHostServerCert, pki.wrongHostServerKey)
    ).rejects.toThrow();

    await expect(
      runTlsThroughForwarder(pki.untrustedServerCert, pki.untrustedServerKey)
    ).rejects.toThrow();
  });

  test("reopening the CLI reads the same workspace through the selected database", async () => {
    const workspace = {
      sessionId: "11111111-aaaa-4bbb-8ccc-222222222222",
      projectId: "33333333-aaaa-4bbb-8ccc-444444444444",
      repoUrl: "https://example.test/remote.git",
      repoName: "remote",
      createdAt: "2026-12-26T12:00:00.000Z",
      taskId: "mt#113",
      shortId: "ws#11",
    };
    const row = toPostgresInsert(workspace) as PostgresSessionRecord;
    const columns = Object.keys(getTableColumns(postgresSessions));
    const reads: unknown[] = [];
    try {
      for (const { deps, selection, tlsDir } of [fixture(), fixture()]) {
        applyLocalCliSelection(deps);
        const address = selectedCliUrl(deps.env);
        if (!address) throw new Error("missing selection");
        const target = resolvePostgresTlsConnection(address, {
          env: deps.env,
          readFile: deps.readFile,
          isDirectory: (path) => path === tlsDir,
        });
        // This is the injected endpoint. No network or live records are needed here.
        const proxy = drizzle(async (_sql, params) => {
          if (
            target?.host !== LOOPBACK_HOST ||
            target.port !== LOCAL_PORT ||
            target.database !== selection.database
          )
            throw new Error("unexpected database");
          reads.push(params[0]);
          return {
            rows:
              params[0] === row.sessionId
                ? [columns.map((key) => row[key as keyof PostgresSessionRecord] ?? null)]
                : [],
          };
        });
        const repo = new DrizzleSessionRepository(proxy as never);
        expect(await repo.getSession(workspace.sessionId)).toMatchObject({
          sessionId: workspace.sessionId,
          taskId: workspace.taskId,
          projectId: workspace.projectId,
        });
      }
      expect(reads).toEqual([workspace.sessionId, workspace.sessionId]);
    } finally {
      resetSelectedPasswordsForTests();
    }
  });

  test.each(["/trust/ca.crt", "/trust/tls.crt", "/trust/tls.key", "/client-password"])(
    "missing %s stops selection before a database is chosen",
    (suffix) => {
      const { deps, files } = fixture();
      files.delete(`${WORKER_HOME}${suffix}`);
      const before = { ...deps.env };
      expect(() => applyLocalCliSelection(deps)).toThrow(LocalCliSelectionError);
      expect(selectedCliUrl(deps.env)).toBeUndefined();
      expect(deps.env).toEqual(before);
    }
  );

  test("refuses reserved port 6543, maintenance hold, omitted migration login and incomplete env without fallback", () => {
    try {
      const pooler = fixture({ port: RESERVED_POOLER_PORT });
      const beforePooler = { ...pooler.deps.env };
      expect(() => applyLocalCliSelection(pooler.deps)).toThrow(LocalCliSelectionError);
      expect(pooler.deps.env).toEqual(beforePooler);

      const hold = fixture({ selectionOverride: { version: 1, mode: "hold" } });
      const beforeHold = { ...hold.deps.env };
      expect(() => applyLocalCliSelection(hold.deps)).toThrow(LocalCliMaintenanceHoldError);
      expect(hold.deps.env).toEqual(beforeHold);

      const noMigrate = fixture();
      expect(() => resolveLocalMigrationLogin(undefined, noMigrate.deps)).toThrow(
        LocalCliSelectionError
      );

      const incomplete = fixture({
        env: { MINSKY_PERSISTENCE_POSTGRES_CONNECTION_STRING: "postgresql://incomplete-only" },
      });
      const beforeIncomplete = { ...incomplete.deps.env };
      expect(() => applyLocalCliSelection(incomplete.deps)).toThrow(LocalCliSelectionError);
      expect(incomplete.deps.env).toEqual(beforeIncomplete);

      // Explicit test database isolation is preserved rather than overwritten by local-cli.json.
      const isolatedTest = fixture({
        env: {
          MINSKY_PERSISTENCE_POSTGRES_CONNECTION_STRING:
            "postgresql://test_user:test_pw@127.0.0.1:54329/test_db",
        },
      });
      expect(applyLocalCliSelection(isolatedTest.deps)).toEqual({ status: "environment" });
      expect(selectedCliUrl(isolatedTest.deps.env)).toBeUndefined();

      // Native `mcp start` bypasses local CLI selection in current shipped main.
      // eslint-disable-next-line custom/require-isolated-service-start -- pure in-memory applyLocalCliSelection test; no process is spawned
      const mcpStart = fixture({ argv: ["mcp", "start"] });
      expect(applyLocalCliSelection(mcpStart.deps)).toEqual({ status: "bypassed" });
      expect(selectedCliUrl(mcpStart.deps.env)).toBeUndefined();
    } finally {
      resetSelectedPasswordsForTests();
    }
  });
});
