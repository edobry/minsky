/**
 * mt#3603 — the socket inactivity bound under TLS, proved with the real driver.
 *
 * Every scenario runs twice: over verified TLS (the path all programs take
 * since 2026-12-22) and over plaintext (the path mt#3592 bounded). The
 * plaintext run is the yardstick: TLS must give a frozen connection up, and
 * must not cut anything the plaintext path leaves alone.
 *
 * The connection goes client -> relay -> TLS front -> backend (see the harness).
 * The backend is a protocol stand-in by default, so this runs everywhere. With
 *
 *   RUN_INTEGRATION_TESTS=1
 *   INTEGRATION_POSTGRES_URL=postgres://user@127.0.0.1:<port>/<db>   (a THROWAWAY server)
 *
 * the same scenarios run against that real Postgres behind the same TLS front.
 * Nothing here reads the configured database: every client gets an explicit
 * loopback target and explicit TLS inputs.
 */
import "reflect-metadata";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import net from "node:net";
import tls from "node:tls";
import postgres from "postgres";
import { clock, untilTrue } from "@minsky/shared/test-support/fake-clock";
import { buildPostgresClient } from "./providers/postgres-provider";
import {
  authority,
  identity,
  material,
  outcome,
  startFront,
  startRelay,
  type Authority,
  type Backend,
  type Front,
  type Identity,
  type Relay,
} from "./postgres-bounded-socket.harness";

const REAL_URL =
  process.env.RUN_INTEGRATION_TESTS === "1" ? process.env.INTEGRATION_POSTGRES_URL : undefined;
const real = REAL_URL ? new URL(REAL_URL) : undefined;
const BACKEND: Backend = real
  ? { kind: "postgres", port: Number(real.port) }
  : { kind: "stand-in" };
const USER = real?.username || "pool_role";
const DATABASE = real?.pathname.slice(1) || "minsky";

type Mode = "tls" | "plain";
/**
 * Under TLS only RECEIVED bytes are visible on the socket we hold (measured,
 * Bun 1.5.0), so the bound there is twice the plaintext one. Stated here on
 * its own, not imported, so the test does not follow the code it checks.
 */
const boundMs = (mode: Mode, idleTimeoutSeconds: number): number =>
  idleTimeoutSeconds * 1000 * (mode === "tls" ? 2 : 1);
/** Detection lands within the bound plus two sampling intervals (a quarter of the bound each). */
const givenUpBy = (bound: number): number => bound * 1.5 + 500;
/** Far beyond every bound used here: an unbounded connection is still waiting at this point. */
const CAP_MS = 8000;
const TEST_TIMEOUT_MS = 20_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Against the stand-in the test moves the clock: a query is answered while it stands still, and
 * only the silences the bound is about take time. So a slow machine cannot turn a healthy
 * connection into a silent one. A real Postgres runs on real time, and then the test does too.
 *
 * Keep the clock still during connects, handshakes and query delivery. For an intentional
 * silence, wait for the relay to drop the query or the stand-in to schedule its reply before
 * advancing. Stop when the client initiates closure, so delivering a local socket close to
 * the driver costs no fake time. A missing close still reaches the fake-time cap.
 */
const STEP_MS = 10;
const HEALTHY_ROUND_MS = 100;
async function step(ms: number): Promise<void> {
  // A few turns of the event loop, for what the sockets have to deliver.
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
  clock.advanceTimersByTime(ms);
}
async function elapse(ms: number): Promise<void> {
  if (real) await sleep(ms);
  else for (let left = ms; left > 0; left -= STEP_MS) await step(Math.min(STEP_MS, left));
}
/** Stop on the exact millisecond of local destruction, before delivering close to the driver. */
function advanceUntilClosed(client: net.Socket | undefined, budgetMs: number): number {
  if (!client) throw new Error("No client socket for frozen link");
  let elapsed = 0;
  while (!client.destroyed && elapsed < budgetMs) {
    clock.advanceTimersByTime(1);
    elapsed += 1;
  }
  return elapsed;
}

/** The driver connects from a timer of 0 ms. Drain those timers without advancing time. */
async function answer<T>(query: PromiseLike<T>): Promise<T> {
  let settled = false;
  const end = () => {
    settled = true;
  };
  const result = Promise.resolve(query);
  void result.then(end, end);
  while (!real && !settled) await step(0);
  return result;
}

/** The relay learns of a close a moment after the client does. */
const clientClosed = (relay: Relay, index: number): Promise<void> =>
  untilTrue(() => relay.links[index]?.clientClosed === true);
/** Settles when the driver itself has seen a connection close, which can be after the relay has. */
const driverClosed = (sql: ReturnType<typeof postgres>): Promise<void> =>
  new Promise((resolve) => {
    // The driver reads this option at every close.
    Object.assign(sql.options, { onclose: () => resolve() });
  });
/** Longer than the driver waits after a first close before it connects again (10 ms at most). */
const RECONNECT_PAUSE_MS = 100;

let ca: Authority;
let serverIdentity: Identity;
let clientIdentity: Identity;
beforeAll(async () => {
  ca = await authority("bounded-socket-test-ca");
  serverIdentity = await identity(ca, "localhost", true);
  clientIdentity = await identity(ca, "client-a");
});

interface Stack {
  front: Front;
  relay: Relay;
  clients: net.Socket[];
  sql: ReturnType<typeof postgres>;
}
const stacks: Stack[] = [];
afterEach(async () => {
  clock.useRealTimers();
  for (const { sql, relay, front } of stacks.splice(0)) {
    await sql.end({ timeout: 1 }).catch(() => {});
    await relay.close();
    await front.close();
  }
});

async function start(
  mode: Mode,
  options: {
    max: number;
    idleTimeout: number;
    server?: Identity;
    /** TLS from `sslmode=verify-full` in the URL alone, without the certificate directory. */
    sslmodeOnly?: boolean;
  }
): Promise<Stack> {
  const front = await startFront(options.server ?? serverIdentity, BACKEND);
  const relay = await startRelay(front.port);
  const target =
    mode === "tls"
      ? `postgresql://${USER}:any-pw@localhost:${relay.port}/${DATABASE}?sslmode=verify-full`
      : `postgresql://${USER}:any-pw@127.0.0.1:${relay.port}/${DATABASE}`;
  // Wrap the factory before handing it to the provider. The inner socket's destroyed
  // flag changes synchronously, independently of when the driver receives 'close'.
  const clients: net.Socket[] = [];
  const factory = new Proxy(postgres, {
    apply(target, receiver, args: unknown[]) {
      const options = args.at(-1) as { socket: (opts: unknown) => net.Socket };
      const socket = (opts: unknown) => {
        const client = options.socket(opts);
        clients.push(client);
        return client;
      };
      return Reflect.apply(target, receiver, [...args.slice(0, -1), { ...options, socket }]);
    },
  });
  const sql = buildPostgresClient(
    {
      connectionString: target,
      maxConnections: options.max,
      connectTimeout: 5,
      idleTimeout: options.idleTimeout,
    },
    factory,
    // An empty env otherwise, so an ambient TLS directory can never apply.
    mode === "tls" && !options.sslmodeOnly ? material(clientIdentity) : { env: {} }
  );
  const stack = { front, relay, sql, clients };
  stacks.push(stack);
  return stack;
}

describe.each(["tls", "plain"] as const)("socket inactivity bound over %s", (mode) => {
  beforeEach(() => {
    if (!real) clock.useFakeTimers();
  });

  test("the bound is installed and the connection is the kind it claims to be", async () => {
    const { sql, front } = await start(mode, { max: 1, idleTimeout: 1 });
    expect(typeof (sql.options as unknown as Record<string, unknown>).socket).toBe("function");
    const rows = await answer(sql.unsafe("select 1 as one"));
    // The stand-in answers with no rows; a real Postgres answers with the row.
    expect(rows.map((row) => row.one)).toEqual(real ? [1] : []);
    expect(front.secured).toBe(mode === "tls" ? 1 : 0);
  });

  test(
    "a frozen connection is given up and its query rejected within the bound",
    async () => {
      const { sql, relay, clients } = await start(mode, { max: 1, idleTimeout: 1 });
      const bound = boundMs(mode, 1);
      await answer(sql.unsafe("select 1"));

      relay.freeze();
      let settled = false;
      const pending = outcome(sql.unsafe("select 2"), CAP_MS).finally(() => {
        settled = true;
      });
      if (!real) {
        await untilTrue(() => relay.links[0]?.dropped === true);
        const closeMs = advanceUntilClosed(clients[0], CAP_MS);
        expect(closeMs).toBeGreaterThanOrEqual(bound - 100);
        expect(closeMs).toBeLessThan(givenUpBy(bound));
        await untilTrue(() => settled);
      }
      const frozen = await pending;

      expect(frozen.state).toBe("rejected");
      expect(frozen.ms).toBeGreaterThanOrEqual(bound - 100);
      expect(frozen.ms).toBeLessThan(givenUpBy(bound));
      await clientClosed(relay, 0);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "a frozen connection is given up while the other connections of the pool keep working",
    async () => {
      const { sql, relay, clients } = await start(mode, { max: 3, idleTimeout: 1 });
      const bound = boundMs(mode, 1);
      const first = await answer(sql.reserve());
      await first.unsafe("select 1");
      const second = await answer(sql.reserve());
      await second.unsafe("select 1");
      const third = await answer(sql.reserve());
      await third.unsafe("select 1");
      expect(relay.links).toHaveLength(3);

      relay.freeze(1);
      let settled = false;
      const frozen = outcome(second.unsafe("select 2"), CAP_MS).finally(() => {
        settled = true;
      });
      if (!real) await untilTrue(() => relay.links[1]?.dropped === true);
      let healthyRounds = 0;
      let closeMs = 0;
      while (!settled && (real || (!clients[1]?.destroyed && closeMs < CAP_MS))) {
        await Promise.all([first.unsafe("select 3"), third.unsafe("select 3")]);
        healthyRounds += 1;
        if (real) await sleep(HEALTHY_ROUND_MS);
        else closeMs += advanceUntilClosed(clients[1], HEALTHY_ROUND_MS);
      }
      if (!real) {
        expect(clients[1]?.destroyed).toBe(true);
        expect(closeMs).toBeLessThan(givenUpBy(bound));
        await untilTrue(() => settled);
      }
      const result = await frozen;

      expect(result.state).toBe("rejected");
      expect(result.ms).toBeLessThan(givenUpBy(bound));
      expect(healthyRounds).toBeGreaterThan(3);
      // The healthy connections were never replaced, and still answer.
      await Promise.all([first.unsafe("select 4"), third.unsafe("select 4")]);
      await clientClosed(relay, 1);
      expect(relay.links.map((link) => link.clientClosed)).toEqual([false, true, false]);
      expect(relay.links).toHaveLength(3);
      first.release();
      third.release();
    },
    TEST_TIMEOUT_MS
  );

  test(
    "a busy connection is not severed over a span three times the bound",
    async () => {
      const { sql, relay } = await start(mode, { max: 1, idleTimeout: 1 });
      const until = performance.now() + boundMs(mode, 1) * 3;
      let queries = 0;
      while (performance.now() < until) {
        await answer(sql.unsafe("select 1"));
        queries += 1;
        await elapse(150);
      }
      expect(queries).toBeGreaterThan(10);
      expect(relay.links).toHaveLength(1);
      expect(relay.links[0]?.clientClosed).toBe(false);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "a query that is silent for most of the bound, sent after an idle spell, is not cut off",
    async () => {
      // Idle 1.3 s, then a query the server answers after 1.5 s: 2.8 s without a
      // byte RECEIVED, against an idle_timeout of 2 s. Plaintext leaves it alone
      // because the query's own bytes restart the clock. Under TLS those bytes
      // are invisible, so a clock of one idle_timeout on received bytes would cut
      // this query at 2 s. This is the case the doubled bound exists for.
      const { sql, relay, front } = await start(mode, { max: 1, idleTimeout: 2 });
      await answer(sql.unsafe("select 1"));
      await elapse(1300);

      const asked = outcome(sql.unsafe("select pg_sleep(1.5)"), CAP_MS);
      if (!real) {
        // The clock stands still until the query is at the server, which then arms its timer.
        await untilTrue(() => front.replyScheduled);
        await elapse(1500);
      }
      const silent = await answer(asked);

      expect(silent.state).toBe("resolved");
      expect(silent.ms).toBeGreaterThanOrEqual(1400);
      expect(relay.links).toHaveLength(1);
      expect(relay.links[0]?.clientClosed).toBe(false);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "an idle connection is closed by idle_timeout and the next query reconnects",
    async () => {
      const { sql, relay, front } = await start(mode, { max: 1, idleTimeout: 1 });
      const closed = driverClosed(sql);
      await answer(sql.unsafe("select 1"));
      // Up to idle_timeout and no further: the inactivity bound would close it a little later.
      await elapse(1000);
      await clientClosed(relay, 0);
      await closed;
      // Only the driver sends Terminate. An inactivity reset alone must not satisfy this.
      await untilTrue(() => front.terminated);
      await elapse(RECONNECT_PAUSE_MS);

      const next = await answer(outcome(sql.unsafe("select 2"), CAP_MS));

      expect(next.state).toBe("resolved");
      expect(relay.links).toHaveLength(2);
    },
    TEST_TIMEOUT_MS
  );
});

describe("the certificate checks with the bounded socket in place (mt#3603)", () => {
  async function refused(server: Identity): Promise<{ state: string; secured: number }> {
    const { sql, front } = await start("tls", { max: 1, idleTimeout: 1, server });
    const attempt = await outcome(sql.unsafe("select 1"), CAP_MS);
    return { state: attempt.state, secured: front.secured };
  }

  test("a server certificate from an untrusted authority is refused", async () => {
    const rogue = await authority("rogue-ca");
    const result = await refused(await identity(rogue, "localhost", true));
    expect(result).toEqual({ state: "rejected", secured: 0 });
  });

  test("a trusted certificate for another host name is refused", async () => {
    const result = await refused(await identity(ca, "other.example", true));
    expect(result).toEqual({ state: "rejected", secured: 0 });
  });
});

describe("what a socket still shows once it is wrapped in TLS (mt#3603)", () => {
  test("received bytes move the inner socket's counter, written bytes do not, silence moves nothing", async () => {
    // The measurement the TLS rule rests on, kept as a test so that a runtime
    // upgrade which changes the answer is noticed. The socket is wrapped the way
    // postgres-js's secure() wraps it: connected first, then tls.connect({ socket }).
    let serverSide: tls.TLSSocket | undefined;
    const listener = net.createServer((raw) => {
      raw.on("error", () => {});
      serverSide = new tls.TLSSocket(raw, {
        isServer: true,
        key: serverIdentity.key,
        cert: serverIdentity.cert,
      });
      serverSide.on("error", () => {});
      serverSide.resume();
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", () => resolve()));
    const inner = new net.Socket();
    try {
      inner.connect((listener.address() as net.AddressInfo).port, "127.0.0.1");
      await new Promise((resolve) => inner.once("connect", resolve));
      inner.removeAllListeners();
      const secure = tls.connect({ socket: inner, ca: ca.pem, servername: "localhost" });
      secure.on("error", () => {});
      secure.resume();
      await new Promise((resolve) => secure.once("secureConnect", resolve));

      const kilobyte = Buffer.alloc(1024, 1);
      const arrived = { atServer: 0, atClient: 0 };
      serverSide?.on("data", (chunk) => (arrived.atServer += chunk.length));
      secure.on("data", (chunk) => (arrived.atClient += chunk.length));
      const moved = async (
        act: () => void,
        delivered: () => boolean
      ): Promise<{ read: number; written: number }> => {
        const before = { read: inner.bytesRead, written: inner.bytesWritten };
        for (let i = 0; i < 5; i++) {
          act();
          await sleep(40);
        }
        await untilTrue(delivered);
        return {
          read: inner.bytesRead - before.read,
          written: inner.bytesWritten - before.written,
        };
      };

      const all = 5 * kilobyte.length;
      const sending = await moved(
        () => secure.write(kilobyte),
        () => arrived.atServer === all
      );
      const receiving = await moved(
        () => serverSide?.write(kilobyte),
        () => arrived.atClient === all
      );
      const silent = await moved(
        () => {},
        () => true
      );

      // If `written` ever moves here, the runtime now counts TLS writes and the
      // TLS rule can become the plaintext one (either direction, one idle_timeout).
      expect(sending).toEqual({ read: 0, written: 0 });
      expect(receiving.read).toBeGreaterThanOrEqual(5 * 1024);
      expect(receiving.written).toBe(0);
      expect(silent).toEqual({ read: 0, written: 0 });

      // Destroying the inner socket is what settles a pending query: the TLS
      // socket that postgres-js listens on must close with it.
      const closed = new Promise((resolve) => secure.once("close", resolve));
      inner.resetAndDestroy();
      expect((await outcome(closed, 1000)).state).toBe("resolved");
    } finally {
      inner.destroy();
      serverSide?.destroy();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  });
});

describe("sslmode=verify-full by server name alone, with the bounded socket (mt#3603)", () => {
  // Without the certificate directory, postgres-js checks the certificate against
  // the runtime's default authorities and takes the name to check from
  // `socket.host`, which the bounded socket has to carry. The test authority is
  // added to the defaults for this block only.
  // The runtime has `setDefaultCACertificates`; the installed type definitions do not yet.
  const setDefaultAuthorities = (certificates: string[]): void =>
    (
      tls as unknown as { setDefaultCACertificates: (certificates: string[]) => void }
    ).setDefaultCACertificates(certificates);
  let defaults: string[] = [];
  beforeAll(() => {
    defaults = tls.getCACertificates("default");
    setDefaultAuthorities([...defaults, ca.pem]);
  });
  afterAll(() => {
    setDefaultAuthorities(defaults);
  });

  async function attempt(server: Identity): Promise<{ state: string; asked: unknown[] }> {
    const { sql, front } = await start("tls", {
      max: 1,
      idleTimeout: 1,
      server,
      sslmodeOnly: true,
    });
    const result = await outcome(sql.unsafe("select 1"), CAP_MS);
    return { state: result.state, asked: front.servernames };
  }

  test("a trusted certificate for the name in the URL is accepted, and that name is asked for", async () => {
    expect(await attempt(serverIdentity)).toEqual({ state: "resolved", asked: ["localhost"] });
  });

  test("a trusted certificate for another name is refused", async () => {
    const other = await identity(ca, "other.example", true);
    expect(await attempt(other)).toEqual({ state: "rejected", asked: [] });
  });
});
