/**
 * Test harness for the socket inactivity bound (mt#3603). Three loopback pieces,
 * all in memory:
 *
 *   client -> relay -> front -> backend
 *
 * - The RELAY passes bytes both ways and can be FROZEN: it then passes nothing
 *   and closes nothing, while the kernel keeps acknowledging what arrives. That
 *   is the half-open connection as the client sees it.
 * - The FRONT answers Postgres's SSLRequest and terminates TLS with a generated
 *   certificate, or passes a plaintext connection through unchanged.
 * - The BACKEND is a small stand-in that speaks enough of the protocol for
 *   postgres-js, or a real Postgres that the front connects to in plaintext.
 */
import {
  X509CertificateGenerator,
  BasicConstraintsExtension,
  SubjectAlternativeNameExtension,
  PemConverter,
} from "@peculiar/x509";
import net from "node:net";
import tls from "node:tls";
import type { Duplex } from "node:stream";
import { POSTGRES_TLS_DIR_ENV, type PostgresTlsDeps } from "./postgres-tls";

const SSL_REQUEST_CODE = 80877103;
const LOOPBACK = "127.0.0.1";

const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
const validity = {
  notBefore: new Date("2020-01-01T00:00:00Z"),
  notAfter: new Date("2120-01-01T00:00:00Z"),
};
const keys = () => crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);

export async function authority(cn: string) {
  const pair = await keys();
  const name = `CN=${cn}`;
  const cert = await X509CertificateGenerator.createSelfSigned({
    keys: pair,
    name,
    ...validity,
    signingAlgorithm: algorithm,
    extensions: [new BasicConstraintsExtension(true, undefined, true)],
  });
  return { name, signingKey: pair.privateKey, pem: cert.toString("pem") };
}
export type Authority = Awaited<ReturnType<typeof authority>>;

export async function identity(issuer: Authority, cn: string, server = false) {
  const pair = await keys();
  const cert = await X509CertificateGenerator.create({
    publicKey: pair.publicKey,
    signingKey: issuer.signingKey,
    subject: `CN=${cn}`,
    issuer: issuer.name,
    ...validity,
    signingAlgorithm: algorithm,
    extensions: server ? [new SubjectAlternativeNameExtension([{ type: "dns", value: cn }])] : [],
  });
  const key = PemConverter.encode(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
    "PRIVATE KEY"
  );
  return { key, cert: cert.toString("pem"), ca: issuer.pem };
}
export type Identity = Awaited<ReturnType<typeof identity>>;

/** The verified-TLS opt-in, fed from memory instead of a certificate directory. */
export function material(id: Identity): PostgresTlsDeps {
  const files = new Map([
    ["/fixture/ca.crt", id.ca],
    ["/fixture/tls.crt", id.cert],
    ["/fixture/tls.key", id.key],
  ]);
  return {
    env: { [POSTGRES_TLS_DIR_ENV]: "/fixture" },
    isDirectory: (path: string) => path === "/fixture",
    readFile: (path: string) => files.get(path) ?? "",
  };
}

function frame(type: string, payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([head, payload]);
}

const READY = frame("Z", Buffer.from("I"));
const COMPLETE = frame("C", Buffer.from("SELECT 0\0"));
const EXTENDED_REPLIES: Record<string, Buffer> = {
  P: frame("1", Buffer.alloc(0)), // ParseComplete
  D: Buffer.concat([frame("t", Buffer.alloc(2)), frame("n", Buffer.alloc(0))]), // no params, no rows
  B: frame("2", Buffer.alloc(0)), // BindComplete
  E: COMPLETE,
};

/** `select pg_sleep(1.5)` makes the stand-in stay silent that long, like the real server. */
function sleepMs(queryText: string): number {
  const match = queryText.match(/pg_sleep\(([\d.]+)\)/);
  return match ? Number(match[1]) * 1000 : 0;
}

/** Speak just enough Postgres for postgres-js: trust the startup, answer every query with no rows. */
function serveStandIn(stream: Duplex, first: Buffer | undefined, scheduled: () => void): void {
  let pending = first ?? Buffer.alloc(0);
  let started = false;
  let batch: Buffer[] = [];
  let batchDelayMs = 0;
  const reply = (data: Buffer, delayMs: number): void => {
    if (delayMs <= 0) stream.write(data);
    else {
      setTimeout(() => !stream.destroyed && stream.write(data), delayMs);
      scheduled();
    }
  };
  const drain = (): void => {
    if (!started) {
      if (pending.length < 4 || pending.length < pending.readInt32BE(0)) return;
      pending = pending.subarray(pending.readInt32BE(0));
      started = true;
      // AuthenticationOk, then ReadyForQuery(idle).
      stream.write(Buffer.concat([Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]), READY]));
    }
    while (pending.length >= 5) {
      const length = pending.readInt32BE(1);
      if (pending.length < length + 1) return;
      const type = String.fromCharCode(pending[0] ?? 0);
      const body = pending.subarray(5, length + 1).toString("utf8");
      pending = pending.subarray(length + 1);
      if (type === "Q") {
        reply(Buffer.concat([COMPLETE, READY]), sleepMs(body));
      } else if (type === "S") {
        reply(Buffer.concat([...batch, READY]), batchDelayMs);
        batch = [];
        batchDelayMs = 0;
      } else {
        if (type === "P") batchDelayMs = sleepMs(body);
        const known = EXTENDED_REPLIES[type];
        if (known) batch.push(known);
      }
    }
  };
  stream.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    drain();
  });
  drain();
}

/** Pass the decrypted (or plaintext) stream on to a real Postgres. */
function serveRealPostgres(stream: Duplex, first: Buffer | undefined, port: number): void {
  const upstream = net.connect(port, LOOPBACK);
  upstream.on("error", () => stream.destroy());
  stream.on("error", () => upstream.destroy());
  upstream.on("close", () => stream.destroy());
  stream.on("close", () => upstream.destroy());
  if (first) upstream.write(first);
  stream.on("data", (chunk: Buffer) => upstream.write(chunk));
  upstream.on("data", (chunk: Buffer) => stream.write(chunk));
}

export type Backend = { kind: "stand-in" } | { kind: "postgres"; port: number };

export interface Front {
  port: number;
  /** Connections that completed a TLS handshake. */
  secured: number;
  /** A delayed response has been scheduled on the stand-in. */
  replyScheduled: boolean;
  /** The client sent a Postgres Terminate frame. */
  terminated: boolean;
  /** The server name each of them asked for (SNI), `false` when it sent none. */
  servernames: Array<string | false>;
  close: () => Promise<void>;
}

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, LOOPBACK, () => resolve((server.address() as net.AddressInfo).port));
  });
}

function closer(server: net.Server, sockets: Set<net.Socket>): () => Promise<void> {
  return () =>
    new Promise<void>((done) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => done());
    });
}

export async function startFront(server: Identity, backend: Backend): Promise<Front> {
  const sockets = new Set<net.Socket>();
  const state = { secured: 0, replyScheduled: false, terminated: false };
  const servernames: Array<string | false> = [];
  const serve = (stream: Duplex, first?: Buffer): void => {
    // After the idle test's SELECT the only remaining client message is Terminate.
    // Watch the plaintext tail on either backend, including across split writes.
    const terminate = frame("X", Buffer.alloc(0));
    let tail = Buffer.alloc(0);
    stream.on("data", (chunk: Buffer) => {
      tail = Buffer.concat([tail, chunk]).subarray(-terminate.length);
      if (tail.equals(terminate)) state.terminated = true;
    });
    if (backend.kind === "postgres") serveRealPostgres(stream, first, backend.port);
    else
      serveStandIn(stream, first, () => {
        state.replyScheduled = true;
      });
  };

  const listener = net.createServer((raw) => {
    sockets.add(raw);
    raw.on("close", () => sockets.delete(raw));
    raw.on("error", () => {});
    raw.once("data", (first) => {
      if (first.length !== 8 || first.readInt32BE(4) !== SSL_REQUEST_CODE) {
        serve(raw, first);
        return;
      }
      raw.write("S");
      const secure = new tls.TLSSocket(raw, { isServer: true, key: server.key, cert: server.cert });
      secure.on("error", () => {});
      secure.once("secure", () => {
        state.secured += 1;
        // Set by the runtime once the handshake is done; not in the type definitions.
        const asked: unknown = Reflect.get(secure, "servername");
        servernames.push(typeof asked === "string" ? asked : false);
      });
      serve(secure);
    });
  });
  const port = await listen(listener);
  return {
    port,
    get secured() {
      return state.secured;
    },
    get replyScheduled() {
      return state.replyScheduled;
    },
    get terminated() {
      return state.terminated;
    },
    servernames,
    close: closer(listener, sockets),
  };
}

export interface RelayLink {
  frozen: boolean;
  /** The frozen relay has discarded bytes from the client. */
  dropped: boolean;
  /** True once the client's side of this connection is gone. */
  clientClosed: boolean;
}

export interface Relay {
  port: number;
  /** One entry per accepted connection, in the order they arrived. */
  links: RelayLink[];
  /** Stop passing bytes on one connection (or on all), without closing anything. */
  freeze: (index?: number) => void;
  close: () => Promise<void>;
}

export async function startRelay(targetPort: number): Promise<Relay> {
  const sockets = new Set<net.Socket>();
  const links: RelayLink[] = [];
  const listener = net.createServer((client) => {
    const upstream = net.connect(targetPort, LOOPBACK);
    const link: RelayLink = { frozen: false, dropped: false, clientClosed: false };
    links.push(link);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
    }
    client.on("data", (chunk) => {
      if (link.frozen) link.dropped = true;
      else upstream.write(chunk);
    });
    upstream.on("data", (chunk) => {
      if (!link.frozen) client.write(chunk);
    });
    client.on("close", () => {
      link.clientClosed = true;
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.on("close", () => {
      sockets.delete(upstream);
      // A frozen relay closes nothing towards the client, whatever happens behind it.
      if (!link.frozen) client.destroy();
    });
  });
  const port = await listen(listener);
  return {
    port,
    links,
    freeze: (index) => {
      for (const [i, link] of links.entries()) {
        if (index === undefined || index === i) link.frozen = true;
      }
    },
    close: closer(listener, sockets),
  };
}

export interface Outcome {
  state: "resolved" | "rejected" | "pending";
  ms: number;
  error?: unknown;
}

/** How a promise settled, and after how long; "pending" if it had not settled by `capMs`. */
export async function outcome(promise: PromiseLike<unknown>, capMs: number): Promise<Outcome> {
  const startedAt = performance.now();
  const elapsed = (): number => Math.round(performance.now() - startedAt);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<Outcome>((resolve) => {
    timer = setTimeout(() => resolve({ state: "pending", ms: elapsed() }), capMs);
  });
  const settled = Promise.resolve(promise).then(
    (): Outcome => ({ state: "resolved", ms: elapsed() }),
    (error: unknown): Outcome => ({ state: "rejected", ms: elapsed(), error })
  );
  try {
    return await Promise.race([settled, cap]);
  } finally {
    clearTimeout(timer);
  }
}
