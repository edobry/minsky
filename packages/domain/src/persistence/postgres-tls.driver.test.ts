// Exercise the real driver against a loopback server. Generate the test CA,
// clients and server identities entirely in memory for each run.
import "reflect-metadata";
import {
  X509CertificateGenerator,
  BasicConstraintsExtension,
  SubjectAlternativeNameExtension,
  PemConverter,
} from "@peculiar/x509";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import net from "node:net";
import tls from "node:tls";
import postgres from "postgres";
import { buildListenPostgresClient, buildPostgresClient } from "./providers/postgres-provider";
import { POSTGRES_TLS_DIR_ENV, createPostgresClientWithOptionalTls } from "./postgres-tls";

const SSL_REQUEST_CODE = 80877103;
const SERVER_HOST = "localhost";

const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
const validity = {
  notBefore: new Date("2020-01-01T00:00:00Z"),
  notAfter: new Date("2120-01-01T00:00:00Z"),
};
const keys = () => crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
async function authority(cn: string) {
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
type Authority = Awaited<ReturnType<typeof authority>>;
async function identity(authority: Authority, cn: string, server = false) {
  const pair = await keys();
  const cert = await X509CertificateGenerator.create({
    publicKey: pair.publicKey,
    signingKey: authority.signingKey,
    subject: `CN=${cn}`,
    issuer: authority.name,
    ...validity,
    signingAlgorithm: algorithm,
    extensions: server ? [new SubjectAlternativeNameExtension([{ type: "dns", value: cn }])] : [],
  });
  const key = PemConverter.encode(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
    "PRIVATE KEY"
  );
  return { key, cert: cert.toString("pem"), ca: authority.pem };
}
type Identity = Awaited<ReturnType<typeof identity>>;
function material(id: Identity) {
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

const REPLIES: Record<string, () => Buffer> = {
  P: () => frame("1", Buffer.alloc(0)), // ParseComplete
  D: () => Buffer.concat([frame("t", Buffer.alloc(2)), frame("n", Buffer.alloc(0))]), // no params, no rows
  B: () => frame("2", Buffer.alloc(0)), // BindComplete
  E: () => frame("C", Buffer.from("SELECT 0\0")), // CommandComplete
  S: () => frame("Z", Buffer.from("I")), // ReadyForQuery
};

interface Observed {
  servername: string | false;
  clientCn: string | undefined;
  clientAuthorized: boolean;
  user: string | undefined;
}

interface FakeServer {
  port: number;
  observed: Observed[];
  handshakeErrors: number;
  close: () => Promise<void>;
}

function startServer({ key, cert, ca }: Identity): Promise<FakeServer> {
  const observed: Observed[] = [];
  const state = { handshakeErrors: 0 };
  const sockets = new Set<net.Socket>();

  const server = net.createServer((raw) => {
    sockets.add(raw);
    raw.on("close", () => sockets.delete(raw));
    raw.on("error", () => {});
    raw.once("data", (first) => {
      if (first.length !== 8 || first.readInt32BE(4) !== SSL_REQUEST_CODE) {
        raw.destroy();
        return;
      }
      raw.write("S");
      const secure = new tls.TLSSocket(raw, {
        isServer: true,
        key,
        cert,
        ca,
        requestCert: true,
        rejectUnauthorized: true,
      });
      secure.on("error", () => {
        state.handshakeErrors += 1;
      });
      secure.once("data", (startup) => {
        const peer = secure.getPeerCertificate();
        const fields = startup.subarray(8).toString("utf8").split("\0");
        const userAt = fields.indexOf("user");
        observed.push({
          servername: (secure as unknown as { servername: string | false }).servername,
          clientCn: peer && "subject" in peer ? (peer.subject as { CN?: string })?.CN : undefined,
          clientAuthorized: secure.authorized,
          user: userAt >= 0 ? fields[userAt + 1] : undefined,
        });
        // AuthenticationOk, then ReadyForQuery(idle).
        const authOk = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);
        secure.write(Buffer.concat([authOk, frame("Z", Buffer.from("I"))]));

        // postgres-js runs one array-type lookup before it reports the connection
        // open. Answer every extended-protocol step with an empty result.
        let pending = Buffer.alloc(0);
        secure.on("data", (chunk) => {
          pending = Buffer.concat([pending, chunk]);
          while (pending.length >= 5) {
            const length = pending.readInt32BE(1);
            if (pending.length < length + 1) return;
            const type = String.fromCharCode(pending[0] ?? 0);
            pending = pending.subarray(length + 1);
            const reply = REPLIES[type];
            if (reply) secure.write(reply());
          }
        });
      });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      resolve({
        port,
        observed,
        get handshakeErrors() {
          return state.handshakeErrors;
        },
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      } as FakeServer);
    });
  });
}

const dsn = (user: string, port: number, host = SERVER_HOST) =>
  `postgresql://${user}:${user}-pw@${host}:${port}/minsky?sslmode=verify-full`;
const noWarn = { warn: () => {} };

async function connectOnce(client: ReturnType<typeof postgres>): Promise<void> {
  const reserved = await client.reserve();
  reserved.release();
}

let goodCa: Authority;
let serverGood: FakeServer;
let firstClient: Identity;
beforeAll(async () => {
  goodCa = await authority("synthetic-good-ca");
  serverGood = await startServer(await identity(goodCa, SERVER_HOST, true));
  firstClient = await identity(goodCa, "client-a");
});
afterAll(async () => {
  await serverGood?.close();
});

describe("real postgres-js driver with the verified-TLS opt-in", () => {
  test("presents the server name and the client certificate, and the connection opens", async () => {
    const before = serverGood.observed.length;
    const client = buildPostgresClient(
      { connectionString: dsn("pool_role", serverGood.port), maxConnections: 2, connectTimeout: 5 },
      postgres,
      noWarn,
      material(firstClient)
    );
    try {
      await connectOnce(client);
    } finally {
      await client.end({ timeout: 2 });
    }
    const seen = serverGood.observed.slice(before);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      servername: "localhost",
      clientCn: "client-a",
      clientAuthorized: true,
      user: "pool_role",
    });
  });

  test("an IPv4 loopback DSN is verified against the localhost name", async () => {
    const before = serverGood.observed.length;
    const client = buildPostgresClient(
      { connectionString: dsn("pool_role", serverGood.port, "127.0.0.1"), connectTimeout: 5 },
      postgres,
      noWarn,
      material(firstClient)
    );
    try {
      await connectOnce(client);
    } finally {
      await client.end({ timeout: 2 });
    }
    expect(serverGood.observed.slice(before)[0]).toMatchObject({
      servername: "localhost",
      clientAuthorized: true,
    });
  });

  test("pooled and LISTEN roles connect simultaneously over separate verified connections", async () => {
    const before = serverGood.observed.length;
    const config = {
      connectionString: dsn("pool_role", serverGood.port),
      sessionConnectionString: dsn("listen_role", serverGood.port),
      maxConnections: 3,
      connectTimeout: 5,
    };
    const deps = material(firstClient);
    const pool = buildPostgresClient(config, postgres, noWarn, deps);
    const listen = buildListenPostgresClient(config, postgres, deps);
    try {
      const held = await Promise.all([
        pool.reserve(),
        pool.reserve(),
        pool.reserve(),
        listen.reserve(),
      ]);
      for (const connection of held) connection.release();
    } finally {
      await Promise.all([pool.end({ timeout: 2 }), listen.end({ timeout: 2 })]);
    }
    const seen = serverGood.observed.slice(before);
    expect(seen).toHaveLength(4);
    expect(seen.filter((s) => s.user === "pool_role")).toHaveLength(3);
    expect(seen.filter((s) => s.user === "listen_role")).toHaveLength(1);
    expect(seen.every((s) => s.clientAuthorized && s.servername === "localhost")).toBe(true);
  });

  test("a client built after rotation presents the new certificate; the old client keeps the old one", async () => {
    const rotatedDir = await identity(goodCa, "client-b");
    const connect = async (dir: Identity) => {
      const before = serverGood.observed.length;
      const client = createPostgresClientWithOptionalTls(
        postgres,
        dsn("pool_role", serverGood.port),
        { max: 1, connect_timeout: 5, prepare: false },
        material(dir)
      );
      try {
        await connectOnce(client);
      } finally {
        await client.end({ timeout: 2 });
      }
      return serverGood.observed[before]?.clientCn;
    };
    expect(await connect(firstClient)).toBe("client-a");
    expect(await connect(rotatedDir)).toBe("client-b");
  });
});

describe("negative controls against the real driver", () => {
  async function expectRefused(port: number, dir: Identity, host = SERVER_HOST): Promise<void> {
    const client = buildPostgresClient(
      { connectionString: dsn("pool_role", port, host), maxConnections: 1, connectTimeout: 3 },
      postgres,
      noWarn,
      material(dir)
    );
    let refused = false;
    try {
      await connectOnce(client);
    } catch {
      refused = true;
    } finally {
      await client.end({ timeout: 1 }).catch(() => {});
    }
    expect(refused).toBe(true);
  }

  test("a server certificate from an untrusted CA is refused", async () => {
    const rogueCa = await authority("rogue");
    const rogue = await startServer({
      ...(await identity(rogueCa, SERVER_HOST, true)),
      ca: goodCa.pem,
    });
    try {
      await expectRefused(rogue.port, firstClient);
      expect(rogue.observed).toHaveLength(0);
    } finally {
      await rogue.close();
    }
  });

  test("a trusted certificate for the wrong host name is refused", async () => {
    const wrong = await startServer(await identity(goodCa, "other.example", true));
    try {
      await expectRefused(wrong.port, firstClient);
      expect(wrong.observed).toHaveLength(0);
    } finally {
      await wrong.close();
    }
  });

  test("a client without a certificate is refused by a server that requires one", async () => {
    const client = postgres({
      host: SERVER_HOST,
      port: serverGood.port,
      database: "minsky",
      username: "legacy",
      ssl: {
        ca: goodCa.pem,
        rejectUnauthorized: true,
        servername: SERVER_HOST,
      },
      max: 1,
      connect_timeout: 3,
      prepare: false,
    });
    const before = serverGood.observed.length;
    // The server rejects after the client's TLS 1.3 handshake has already
    // completed, so postgres-js sees a closed connection and keeps retrying
    // rather than rejecting. The refusal is therefore observed on the server
    // side, and the wait is bounded here instead of relying on the driver.
    const outcome = await Promise.race([
      connectOnce(client).then(
        () => "opened",
        () => "rejected"
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve("still-retrying"), 2500)),
    ]);
    await client.end({ timeout: 1 }).catch(() => {});
    expect(outcome).not.toBe("opened");
    expect(serverGood.observed.length).toBe(before);
  }, 15000);

  test("a certificate from a different CA is refused by the server", async () => {
    const stranger = { ...(await identity(await authority("other"), "stranger")), ca: goodCa.pem };
    const before = serverGood.observed.length;
    await (async () => {
      const client = buildPostgresClient(
        {
          connectionString: dsn("pool_role", serverGood.port),
          maxConnections: 1,
          connectTimeout: 3,
        },
        postgres,
        noWarn,
        material(stranger)
      );
      try {
        await connectOnce(client);
        throw new Error("connection unexpectedly opened");
      } catch (error) {
        expect((error as Error).message).not.toContain("unexpectedly opened");
      } finally {
        await client.end({ timeout: 1 }).catch(() => {});
      }
    })();
    expect(serverGood.observed.length).toBe(before);
  });

  test("nothing is dialled when the opt-in is invalid: the server sees no connection", () => {
    const before = serverGood.observed.length;
    expect(() =>
      buildPostgresClient(
        { connectionString: `postgresql://u:p@${SERVER_HOST}:${serverGood.port}/minsky` },
        postgres,
        noWarn,
        material(firstClient)
      )
    ).toThrow();
    expect(serverGood.observed.length).toBe(before);
  });
});
