import net from "node:net";

/** Fallback socket inactivity bound (seconds) when `idleTimeout` is unset or disabled. */
const DEFAULT_SOCKET_TIMEOUT_SECONDS = 60;

/** Floor on how often the inactivity check samples a socket's byte counters. */
const MIN_ACTIVITY_CHECK_MS = 250;

/**
 * How much longer the bound is under TLS, where only RECEIVED bytes can be seen
 * (see `createBoundedSocket`, "UNDER TLS"). Two, because a connection the
 * plaintext rule would keep has seen a byte within the last bound, and a query
 * written then is allowed one more bound of silence.
 */
export const TLS_RECEIVE_ONLY_BOUND_FACTOR = 2;

/**
 * How long a connection's socket may sit with NO traffic before it is destroyed.
 *
 * Derived from `idle_timeout` rather than getting its own config key, so the two
 * cannot drift into contradicting each other. `socket.setTimeout` measures
 * INACTIVITY, and a healthy idle pooled connection is inactive by definition —
 * so any value below `idle_timeout` would destroy healthy connections earlier
 * than the idle policy already does, adding reconnect churn against the pooler
 * (~200-350ms per TLS handshake) for no benefit. Matching it costs nothing on
 * healthy connections and bounds the pathological case.
 *
 * `idle_timeout: 0` means "never idle out" in postgres-js and `setTimeout(0)`
 * means "no timeout" in Node — composing them would silently restore the
 * unbounded hang this exists to prevent, so a non-positive value is floored.
 */
export function resolveSocketTimeoutMs(idleTimeoutSeconds: number | undefined): number {
  const seconds =
    typeof idleTimeoutSeconds === "number" && idleTimeoutSeconds > 0
      ? idleTimeoutSeconds
      : DEFAULT_SOCKET_TIMEOUT_SECONDS;
  return seconds * 1000;
}

/** The subset of postgres-js's options object this factory reads. */
export interface SocketConnectOptions {
  host?: unknown;
  port?: unknown;
  path?: unknown;
  /** postgres-js's parsed `ssl` option: `false`, an sslmode string or a TLS options object. */
  ssl?: unknown;
}

/**
 * Return a corked socket with a scheduled connection and an inactivity bound.
 *
 * THE PROBLEM. A connection dropped at the network level without the client
 * being notified — a half-open connection — leaves postgres-js's query promise
 * never settled: no error, no rejection, nothing to catch. The connection stays
 * checked out of the pool permanently, and after `max` of them the pool is dead
 * and every route hangs. Known upstream behaviour:
 * https://github.com/porsager/postgres/issues/1089. `keep_alive` does NOT detect
 * it — #1089 says so explicitly, and it is the obvious-looking fix.
 *
 * postgres-js skips its own connect for custom sockets. It awaits the factory,
 * installs error and close handlers, starts connect_timeout and may immediately
 * write a startup packet. Cork before returning so that write stays buffered.
 * Start connect on the next turn so even an immediate error reaches the driver
 * and the deadline covers the entire attempt. Then release the queued writes.
 *
 * WHY DESTROYING THE SOCKET REPAIRS THE POOL. postgres-js already errors an
 * in-flight query when its socket closes (the `closed()` handler:
 * `!hadError && (query || sent.length) && error(...CONNECTION_CLOSED...)`). The
 * queries hang precisely because the socket never closes; forcing a close turns
 * "never settles" into a rejection, which releases the pool slot and gives the
 * layers above a real error to classify and report.
 *
 * KNOWN LIMITATION 1 — multi-host. postgres-js rotates `hostIndex` across
 * `options.host` for multi-host failover, but that rotation lives in the branch
 * this factory replaces — so the first host/port pair is used. Minsky points at
 * a single Supabase pooler host, so this is not currently a behaviour change; it
 * would matter if a multi-host connection string were ever introduced.
 *
 * HOW INACTIVITY IS MEASURED, AND WHY NOT `socket.setTimeout`. By sampling the
 * socket's byte counters on an interval. `socket.setTimeout` looks like the
 * obvious mechanism — it is what upstream #1089 uses — but its meaning is
 * runtime-specific: Node refreshes that timer on socket activity, and Bun
 * 1.2.21 does not. Measured 2026-08-03 on this runtime: a socket receiving data
 * every 40ms, armed with `setTimeout(200, …)`, fired its timeout at 202ms.
 * Building on it here would sever every healthy pooled connection one
 * `idle_timeout` after it opened — and mid-query, since a query in flight moves
 * no bytes while it waits for its result. Counters are checked instead because
 * they mean the same thing in both runtimes.
 *
 * CONSEQUENCE WORTH KNOWING. At the socket layer a legitimate slow query is
 * indistinguishable from a hung one — both sit with no bytes moving — so a query
 * that runs longer than the bound WILL be severed. The bound derives from
 * `idle_timeout` (60s by default), well above anything this codebase issues on
 * the pooled client; a long DDL migration is the case to watch, since migrations
 * run on this same client.
 *
 * UNDER TLS (mt#3603) the bound is twice as long and counts RECEIVED bytes only.
 * postgres-js keeps doing the TLS part itself: `secure()` takes this socket,
 * sends the SSLRequest on it and wraps it with `tls.connect({ socket, ...ssl })`
 * (`connection.js:266-294`), so the certificate checks are the driver's own and
 * unchanged. What this function still holds is the INNER socket, and measured on
 * Bun 1.5.0 (2026-12-22) only half of it is readable once wrapped: `bytesRead`
 * moves with the ciphertext that arrives, `bytesWritten` stays 0 for the whole
 * life of the connection, the handshake included, and nothing else on the inner
 * socket records a write. A silent connection moves neither, and destroying the
 * inner socket closes the TLS socket within a millisecond, which is what settles
 * the pending query.
 *
 * So under TLS a query's own bytes cannot restart the clock. With a clock of one
 * `idle_timeout` on received bytes, a query sent after 50 s of idling would be
 * cut 10 s later. The doubled bound removes that: the plaintext rule keeps a
 * connection only if a byte moved within the last `idle_timeout`, so the first
 * unanswered query on it was written at most one `idle_timeout` after the last
 * byte received, and it still gets a full `idle_timeout` of silence. A frozen
 * TLS connection is therefore given up after two `idle_timeout`s, not one.
 * Two differences remain, both because bytes sent are invisible under TLS:
 * 1. Without TLS every further query written to the same connection restarts
 *    the clock (postgres-js pipelines onto busy connections when the pool is
 *    full); under TLS only an answer does.
 * 2. A single statement that keeps SENDING for longer than the bound while the
 *    server sends nothing back (a large COPY or bulk insert) is cut under TLS.
 *    Without TLS the bytes it sends keep the connection alive.
 *
 * `removeAllListeners()` in `secure()` also drops the listeners installed here.
 * Both are spent or replaceable by then: 'connect' has fired, and the interval
 * stops itself once it finds the socket destroyed.
 */
export function createBoundedSocket(
  timeoutMs: number,
  options: SocketConnectOptions,
  connect = connectSocket
): net.Socket {
  const socket = new net.Socket();
  // Any truthy `ssl` means postgres-js will try TLS on this socket. With
  // `prefer` it may stay plaintext; the longer, receive-only rule is still safe.
  const receiveOnly = Boolean(options.ssl);
  const boundMs = receiveOnly ? timeoutMs * TLS_RECEIVE_ONLY_BOUND_FACTOR : timeoutMs;

  let lastBytesRead = 0;
  let lastBytesWritten = 0;
  let lastActivityAt = performance.now();
  // The connect phase is postgres-js's `connect_timeout` to bound, not this
  // one's — start the inactivity clock when the connection is actually up.
  socket.once("connect", () => {
    lastActivityAt = performance.now();
  });

  // Counted from the last byte, detection lands in [boundMs, boundMs + 2 * checkMs):
  // up to one interval until a check notices that byte and starts the clock, and
  // one more when the check a full bound later fires a moment early. A quarter of
  // the bound keeps that overshoot proportional without polling hot on a small bound.
  const checkMs = Math.max(MIN_ACTIVITY_CHECK_MS, Math.floor(boundMs / 4));
  const activityCheck = setInterval(() => {
    if (socket.destroyed) {
      clearInterval(activityCheck);
      return;
    }
    const bytesRead = socket.bytesRead;
    // Under TLS this counter never moves; reading it as activity or as silence
    // would both be wrong, so it is left out.
    const bytesWritten = receiveOnly ? 0 : socket.bytesWritten;
    if (bytesRead !== lastBytesRead || bytesWritten !== lastBytesWritten) {
      lastBytesRead = bytesRead;
      lastBytesWritten = bytesWritten;
      lastActivityAt = performance.now();
      return;
    }
    if (performance.now() - lastActivityAt < boundMs) return;

    clearInterval(activityCheck);
    // resetAndDestroy sends a TCP RST, which is what #1089 recommends — it tells
    // the peer the connection is gone rather than leaving it to time out. Guarded
    // for availability; `destroy()` is sufficient, since what the pool needs is
    // the 'close' that makes postgres-js settle the pending query, and both
    // produce it.
    if (typeof socket.resetAndDestroy === "function") {
      socket.resetAndDestroy();
    } else {
      socket.destroy();
    }
  }, checkMs);
  // A pooled socket outlives most CLI invocations; the check must never be the
  // reason a process cannot exit.
  activityCheck.unref();
  socket.on("close", () => clearInterval(activityCheck));

  // postgres-js awaits the factory before subscribing to error and close. Bun
  // can report a denied connect before that continuation. Start on the next
  // turn, buffering even a synchronous startup write until connect has begun.
  socket.cork();
  setImmediate(() => {
    if (socket.destroyed) return;
    try {
      connect(socket, options);
      socket.uncork();
    } catch (error) {
      socket.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  });
  return socket;
}

function connectSocket(socket: net.Socket, options: SocketConnectOptions): void {
  // postgres-js skips its own connect for a custom socket — see the contract
  // above. It also skips its own `options.path` branch, so the unix-socket case
  // has to be handled here too.
  const path = options.path;
  if (typeof path === "string" && path.length > 0) {
    socket.connect(path);
    return;
  }

  // `host` and `port` are ARRAYS on the options object postgres-js builds
  // (`index.js`: `Array.isArray(host) ? host : host.split(',')...`), because of
  // multi-host support — reading them as scalars yields undefined.
  const host = Array.isArray(options.host) ? options.host[0] : options.host;
  const port = Array.isArray(options.port) ? options.port[0] : options.port;
  // postgres-js's own connect branch records the endpoint on the socket, and its
  // `secure()` takes the TLS server name from `socket.host` unless the `ssl`
  // object names one (`connection.js:277`). Record it the same way, so a
  // `sslmode=verify-full` connection checks the same name with this socket as
  // without it.
  Object.assign(socket, { host, port });
  socket.connect(Number(port), String(host));
}

/**
 * postgres-js starts its own connect timer after the socket factory returns.
 * Keep a full sampling interval between the driver's deadline and the first
 * possible socket reset. Resetting during startup can cause a silent redial.
 */
export function directPostgresOptions(connectTimeoutSeconds = 10) {
  if (!Number.isFinite(connectTimeoutSeconds) || connectTimeoutSeconds <= 0) {
    throw new Error("Expected a finite positive Postgres connect timeout");
  }
  const bound = Math.max(
    resolveSocketTimeoutMs(undefined),
    connectTimeoutSeconds * 1000 + MIN_ACTIVITY_CHECK_MS
  );
  return {
    connect_timeout: connectTimeoutSeconds,
    socket: (options: SocketConnectOptions) => createBoundedSocket(bound, options),
  };
}
