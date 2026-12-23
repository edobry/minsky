/**
 * PostgreSQL Persistence Provider
 *
 * Full-featured persistence provider with SQL, transactions, JSONB, and vector support.
 */

import { withPostgresStartupDeadline } from "../postgres-startup";
import { existsSync, statSync } from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import {
  PersistenceProvider,
  VectorCapablePersistenceProvider,
  SqlCapablePersistenceProvider,
  PersistenceCapabilities,
  PersistenceConfig,
} from "../types";
import type { VectorStorage } from "../../storage/vector/types";
import { log } from "@minsky/shared/logger";
import { resolveNativeAssetDir } from "@minsky/shared/native-distribution";
import { logPostgresNotice } from "../postgres-notice-handler";
import { guardRawSqlAgainstPoolerWedge, type GuardedRawSql } from "../raw-sql-pooler-guard";
import { PostgresVectorStorage } from "../../storage/vector/postgres-vector-storage";
import { withPgPoolRetry } from "../postgres-retry";
import { profileCheckpoint } from "@minsky/shared/cold-start-profile";
import {
  EMBEDDINGS_CONFIGS,
  type VectorDomain,
} from "../../storage/schemas/embeddings-schema-factory";
import { getLoggableErrorSummary } from "../../errors/index";
import {
  createPostgresClientWithOptionalTls,
  assertSameDatabaseUser,
  resolvePostgresTlsConnection,
  type PostgresTlsDeps,
} from "../postgres-tls";

// Per-process pool size, DERIVED from a measured budget rather than picked
// (mt#4308). Minsky shares a single Supabase/Supavisor transaction-mode pooler
// (port 6543) across the whole fleet — every Claude Code conversation runs its
// own MCP process, plus the hosted Railway MCP, the reviewer, the cockpit, and
// ephemeral probes. What that pooler rations is CLIENT connections, and the
// budget is an order of magnitude smaller than this comment used to claim.
//
// WHAT THE PRIOR COMMENT GOT WRONG. It said the transaction-pooler swap
// (2026-04-24, memory 63fbc195) left a "practical ceiling in the thousands", so
// the value "no longer rations a scarce global budget" and could be sized purely
// for per-process fan-out. That ceiling was never measured — it came from an
// agent-authored memory, not from the vendor.
//
// MEASURED 2026-08-24 (mt#4360): this project reports `max_connections = 120`
// (PostgreSQL 17.6, read through the transaction pooler on :6543). Supabase's
// published compute table maps 120 direct connections to the MEDIUM tier, whose
// pooler ceiling is 600 CLIENT connections:
//   https://supabase.com/docs/guides/platform/compute-and-disk
//   Nano/Micro 60 -> 200 | Small 90 -> 400 | Medium 120 -> 600 | Large 160 -> 800
//
// TO RE-CHECK, run this against the configured connection string — it is one
// query and it is the whole provenance of this constant:
//   select current_setting('max_connections')
// then look the result up in the table above. Do NOT re-derive this from a
// memory, a doc, or another comment; all three have been wrong here before.
//
// BOUND ON THE TIER CLAIM, stated because the constant depends on it: the
// Supabase page calls these "recommended values [that] can be customized", so
// `max_connections = 120` implies Medium via the published table rather than by
// reading the tier itself. That is strong evidence, not a direct read. The
// falsifier is the tier as reported by the Supabase dashboard or Management API.
//
// HISTORY, kept because the number moved twice for different reasons and the
// next reader needs to tell a stale value from a wrong one:
//   - Pre-mt#4308 the comment claimed a "practical ceiling in the thousands",
//     sourced from an agent-authored memory (63fbc195) rather than the vendor.
//     Never measured; simply false.
//   - mt#4308 measured `max_connections = 60` on 2026-08-19 -> Nano/Micro -> 200.
//     Correct then. mt#3497 independently measured 60 on 2026-08-05.
//   - The project was upgraded to Medium between then and 2026-08-24, so 200 was
//     STALE rather than wrong. This is the failure mode to expect here: a
//     correctly-derived value quietly outliving its measurement.
//
// WHY DERIVED. mt#2224 set 15 correctly for the fleet IT measured, and nothing
// re-examined it when the fleet grew by an order of magnitude, because the
// assumption lived in prose rather than in code. Naming the three inputs makes
// the assumption checkable: if any of them changes, the default follows, and a
// reader can see WHICH one to re-measure.
//
// HOW TO READ ACTUAL CONSUMPTION AGAINST THIS BUDGET (mt#4547). The budget caps
// CLIENT connections to Supavisor, and **`pg_stat_activity` cannot show them** —
// every row there carries `application_name = 'Supavisor'` because those rows are
// the pooler's own BACKEND connections, a different quantity (Supabase's
// Performance Tuning guide says so outright). The one channel that can:
//
//   GET https://api.supabase.com/v1/projects/{ref}/analytics/endpoints/metrics
//   -> supavisor_connections_active{mode="transaction",user="postgres"}
//
// `scripts/verify-supavisor-slot-reclaim.ts --baseline` prints it. Observed
// 2026-08-27: 65-88 in use against this 600, i.e. roughly 11-15% — and swinging
// by ±23 between refreshes, at ~44-68 client joins per minute.
//
// TWO BOUNDS ON THAT READING, both measured, before anyone builds on it: the
// `supavisor_*` series refresh only every ~4-5 minutes (independently of the
// `node_*`/`pgbouncer_*` series in the SAME payload, so a fresh-looking scrape
// says nothing about their freshness) and carry no staleness indicator; and the
// endpoint returns HTTP 429 if polled much faster than once a minute. It is a
// usable gauge of steady-state consumption and NOT a usable instrument for
// resolving a small deliberate delta — see mt#4547's findings and mt#4687.
const POOLER_CLIENT_BUDGET = 600;
// Share of that budget this fleet's long-lived local pools may claim. The rest
// is left for the hosted services (Railway MCP, reviewer, cockpit), ephemeral
// probes, and burst headroom — all of which contend for the same 600.
const POOL_BUDGET_FRACTION = 0.5;
// How many processes are assumed to hold an OPEN pool at once. Grounded in
// measurement, not process count — pools open lazily, so holders are far fewer
// than processes. Re-measure with:
//   lsof -nP -iTCP -sTCP:ESTABLISHED | awk '$9 ~ /:6543$/ {print $2}' | sort -u
//
//   2026-08-18 (mt#4308): 31 connections from 8 distinct pids, 70-84 processes.
//   2026-08-24 (mt#4360): 32 connections from  2 distinct pids, 59 processes.
//
// HOLDERS FELL, AND THE VALUE IS DELIBERATELY NOT FOLLOWING IT DOWN. ADR-038
// consolidated the fleet behind one shared local MCP daemon, so the 8 peer
// holders became ~2 long-lived ones. Tracking that literally would put the
// derived default at 150 and hand a single process a quarter of the tenant's
// client budget — a large behavioural change bought with no evidence that
// anything needs it. 12 is retained as HEADROOM against the consolidation
// partially reversing (a second cockpit, a preview daemon, a burst of one-shot
// CLI invocations), not as a claim that 12 pools exist. The measurement above is
// what is true; this constant is what we are willing to provision for.
const ASSUMED_CONCURRENT_POOL_HOLDERS = 12;
// Floor: below this, a widget that fans out queues on itself. mt#2224 raised the
// old value of 3 because it "starved widgets that fan out, e.g. the 4-parallel-
// query path in mt#2183" — so the fan-out latency mt#2224 bought is preserved
// only while the derived value stays at or above that width.
const MIN_DERIVED_POOL_SIZE = 4;
const DEFAULT_POSTGRES_MAX_CONNECTIONS = Math.max(
  MIN_DERIVED_POOL_SIZE,
  Math.floor((POOLER_CLIENT_BUDGET * POOL_BUDGET_FRACTION) / ASSUMED_CONCURRENT_POOL_HOLDERS)
);
// Override via persistence.postgres.maxConnections in config or the
// MINSKY_POSTGRES_MAX_CONNECTIONS env var.
// Note: the transaction-mode pooler is the primary connection used for all
// normal queries. For LISTEN/NOTIFY, a separate session-mode connection is
// maintained via `getListenCapableSqlConnection()` (mt#1852).

// Upper bound matching the config schema's .max(100). The env-var path
// (MINSKY_POSTGRES_MAX_CONNECTIONS) bypasses Zod validation, so this clamp is
// the only thing bounding it. NOTE (mt#4308, renumbered mt#4360): this ceiling
// is NOT safe to use fleet-wide — at 100 per process, SIX processes exceed the
// 600-client pooler budget (it was THREE against the old 200-client figure).
// It bounds a deliberate single-process override (a migration runner, a
// one-off backfill), and the mt#2224-era claim that "the transaction pooler is
// no longer easy to saturate" that previously justified it is false. Kept at 100
// to stay consistent with the schema's .max(100) rather than because 100 is safe.
const MAX_POSTGRES_MAX_CONNECTIONS = 100;

/**
 * Seconds `close()` gives postgres-js to drain gracefully before it force-terminates
 * the pool's connections (mt#4515).
 *
 * WHY A BOUND EXISTS AT ALL. `sql.end()` with no argument defaults `timeout` to
 * `null`, which means postgres-js never arms the internal timer that calls
 * `destroy()` → `c.terminate()` on each connection
 * (`node_modules/postgres/src/index.js:365-389`). Its only runner is then a
 * `Promise.all` over per-connection `end()`, and on a half-open pool — the exact
 * failure the cockpit's recycle exists to recover from — those never settle. The
 * connections stay ESTABLISHED for the life of the process. Measured: 88 abandoned
 * recycle closes and ZERO clean ones across every retained cockpit log rotation,
 * and +8 sockets (one full pool at the then-max) across a single observed recycle.
 *
 * WHY 3, per `decision-defaults §Thresholds` — this is the CEILING case, so the
 * value is derived from a budget declared elsewhere rather than from observed
 * cadence. The binding constraint is the cockpit's own outer deadline,
 * `RECYCLE_CLOSE_TIMEOUT_MS = 5_000` (`src/cockpit/shared-persistence.ts`), which
 * abandons the close and moves on. This bound must fire STRICTLY FIRST or it is
 * dead code: if the outer deadline wins, the recycle walks away before
 * `terminate()` has run and nothing is released — which is precisely today's
 * behaviour. 3s leaves ~2s of margin for the terminate round-trip.
 *
 * Raising this above the cockpit's 5s, or lowering that below this, re-creates the
 * defect. `shared-persistence.test.ts` asserts the ordering so the two cannot drift
 * apart silently — the domain layer must not import cockpit code, so the assertion
 * lives on the cockpit side where both constants are in scope.
 */
export const CLOSE_TIMEOUT_SECONDS = 3;

/**
 * mt#1763 (PR #1065 R1 BLOCKING #3) — pure-function predicate for the
 * auto-migration decision. Extracted so tests can exercise the decision
 * logic without needing a real DB connection.
 *
 * Default OFF (mt#2560). Returns true ONLY when both:
 *   - the caller did NOT inject any `deps` (sqlClient or postgresFactory), AND
 *   - `MINSKY_AUTO_MIGRATE` is explicitly opted in ("true"/"1"/"yes"/"on", case-insensitive).
 *
 * Rationale: auto-migrate-on-boot is a shared-prod hazard — every binary
 * (hosted MCP, reviewer, cockpit daemon, stdio MCP servers, CLI) points at the
 * one shared Postgres. Prod migrations were applied by a deploy-keyed single
 * runner (mt#2505, .github/workflows/deploy-minsky-mcp.yml). That workflow is
 * disabled while minsky-mcp runs as the local daemon, so nothing applies them
 * automatically: the daemon reports pending migrations on `/health`
 * (persistence/schema-status.ts, mt#5388) and an operator applies them with
 * `minsky persistence migrate --execute`. The opt-in here is still the "I
 * solely own this non-shared/local DB" assertion (runtime owner-detection is
 * mt#2430). It is not taken on trust for unmerged migrations: `runMigrations`
 * refuses those on a live database (mt#5911).
 *
 * The `env` parameter is injectable so tests can override the env-var lookup
 * without mutating `process.env` (which leaks across tests).
 */
export function shouldAutoMigrate(
  deps?: { sqlClient?: unknown; postgresFactory?: unknown },
  env: NodeJS.ProcessEnv = process.env
): boolean {
  // Opt-in truthy set matches the repo convention (services/reviewer
  // review-worker.ts REVIEWER_MONOTONICITY_RECOVERY_ENABLED, PR #922):
  // true/1/yes/on, case-insensitive.
  const optedIn = /^(true|1|yes|on)$/i.test((env.MINSKY_AUTO_MIGRATE ?? "").trim());
  if (!optedIn) return false;
  const callerOwnsClient = deps?.sqlClient !== undefined || deps?.postgresFactory !== undefined;
  return !callerOwnsClient;
}

/**
 * mt#1767 — bundle-aware migrations folder resolution. Replaces mt#1763's
 * single-candidate path that worked in dev (Bun running `src/`) but failed
 * in the production bundle (Bun running `/app/dist/minsky.js`) because the
 * `import.meta.url`-relative `../../storage/migrations/pg` landed at
 * `/storage/migrations/pg`, outside `/app`.
 *
 * Resolution order (first existing wins):
 *   1. `MINSKY_MIGRATIONS_FOLDER` env override (errors loud if set + missing).
 *   2. Native executable embedded assets (when running the native entry).
 *   3. `./storage/migrations/pg` relative to this module — production bundle
 *      path: bundle is at `/app/dist/minsky.js`, Dockerfile copies migrations
 *      to `/app/dist/storage/migrations/pg/`.
 *   4. `../../storage/migrations/pg` relative to this module — dev path:
 *      this file is at `src/domain/persistence/providers/postgres-provider.ts`,
 *      migrations are at `packages/domain/src/storage/migrations/pg/`.
 *
 * If none exist, throws with the candidates listed so the operator sees
 * exactly where the lookup looked. The mt#1787 bundle-boot-smoke CI gate
 * exercises this path on every PR — any regression in the Dockerfile copy
 * step or path-resolution logic surfaces at PR time.
 */
export function resolveMigrationsFolder(): string {
  const override = process.env.MINSKY_MIGRATIONS_FOLDER;
  if (override) {
    // PR #1094 R1 BLOCKING: validate the override is a directory, not just any
    // existing path. Without `isDirectory()`, a regular-file path would pass
    // this gate and then fail downstream inside drizzle's migrator with a less
    // actionable error. The error message below promises a directory check, so
    // honor that contract here.
    if (!existsSync(override) || !statSync(override).isDirectory()) {
      throw new Error(
        `MINSKY_MIGRATIONS_FOLDER=${override} but the directory does not exist or is not a directory. ` +
          `Set MINSKY_MIGRATIONS_FOLDER to a directory containing Drizzle migrations or unset to use the default.`
      );
    }
    return override;
  }
  const nativeMigrations = resolveNativeAssetDir("storage/migrations/pg", "meta/_journal.json");
  if (nativeMigrations) return nativeMigrations;
  const candidates = [
    fileURLToPath(new URL("./storage/migrations/pg", import.meta.url)),
    fileURLToPath(new URL("../../storage/migrations/pg", import.meta.url)),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Auto-migration directory not found. Tried: ${candidates.join(", ")}. ` +
      `This indicates the build artifact does not include the migrations folder. ` +
      `Either copy packages/domain/src/storage/migrations/pg/ next to the compiled module, ` +
      `or set MINSKY_MIGRATIONS_FOLDER to an absolute path, ` +
      `or unset MINSKY_AUTO_MIGRATE (auto-migrate is off by default) and apply migrations out-of-band.`
  );
}

function resolveMaxConnections(configured: number | undefined): number {
  const pick = (n: number): number => {
    if (n > MAX_POSTGRES_MAX_CONNECTIONS) {
      log.warn(
        `maxConnections (${n}) exceeds upper bound (${MAX_POSTGRES_MAX_CONNECTIONS}); clamping to prevent pooler saturation`
      );
      return MAX_POSTGRES_MAX_CONNECTIONS;
    }
    return n;
  };
  if (typeof configured === "number" && configured > 0) return pick(configured);
  const envRaw = process.env.MINSKY_POSTGRES_MAX_CONNECTIONS;
  if (envRaw) {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed > 0) return pick(parsed);
  }
  return DEFAULT_POSTGRES_MAX_CONNECTIONS;
}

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
 * Build the production postgres-js client for a config's `postgres` block.
 *
 * Single source of truth for the connection options (mt#2973) so the factory's
 * capability-probe connection and the provider's runtime connection are the
 * SAME shape of client — which lets the factory hand its already-open,
 * SELECT-1-validated client to the provider for reuse instead of each opening a
 * separate remote TLS handshake to the pooler.
 */
export function buildPostgresClient(
  pgConfig: NonNullable<PersistenceConfig["postgres"]>,
  factory: typeof postgres = postgres,
  /** Injectable env/filesystem reads for the verified-TLS opt-in (mt#5605). */
  tlsDeps?: PostgresTlsDeps
): ReturnType<typeof postgres> {
  const options = {
    max: resolveMaxConnections(pgConfig.maxConnections),
    connect_timeout: pgConfig.connectTimeout || 10,
    idle_timeout: pgConfig.idleTimeout || 60,
    prepare: pgConfig.prepareStatements ?? false,
    onnotice: logPostgresNotice,
  };
  // Fails closed here, before anything is built.
  const verifiedTls = resolvePostgresTlsConnection(pgConfig.connectionString, tlsDeps);
  const socketTimeoutMs = resolveSocketTimeoutMs(pgConfig.idleTimeout);
  // Installed on every path, TLS included (mt#3603). postgres-js hands the
  // factory its parsed options, so `opts.ssl` tells the socket whether it will
  // be wrapped; under TLS the bound is longer and counts received bytes only.
  // Assigned rather than declared inline: `socket` is honoured at runtime and
  // documented in the README, but is absent from postgres@3.4.8's shipped types.
  // Scoping the cast to this one key keeps full checking on every option above.
  (options as Record<string, unknown>).socket = (opts: SocketConnectOptions) =>
    createBoundedSocket(socketTimeoutMs, opts);
  return verifiedTls
    ? factory({ ...options, ...verifiedTls })
    : factory(pgConfig.connectionString, options);
}

/**
 * Build the client for one migration run (mt#6081): one connection, and without the
 * inactivity bound of `buildPostgresClient`. A migration run is silent while it waits
 * for the run lock or works on one long statement, for longer than that bound when an
 * approved ask allows it, and the bound would cut the connection. The run has limits
 * of its own (`guarded-migrate.ts`).
 */
export function buildMigrationPostgresClient(
  pgConfig: NonNullable<PersistenceConfig["postgres"]>,
  factory: typeof postgres = postgres,
  tlsDeps?: PostgresTlsDeps
): ReturnType<typeof postgres> {
  return createPostgresClientWithOptionalTls(
    factory,
    pgConfig.connectionString,
    {
      max: 1,
      connect_timeout: pgConfig.connectTimeout ?? 10,
      idle_timeout: 0,
      prepare: false,
      onnotice: logPostgresNotice,
    },
    tlsDeps
  );
}

/** Run `work` on a migration client and close it afterwards, also when the work fails. */
export async function withMigrationClient<T>(
  pgConfig: NonNullable<PersistenceConfig["postgres"]>,
  work: (sql: ReturnType<typeof postgres>) => Promise<T>,
  build: typeof buildMigrationPostgresClient = buildMigrationPostgresClient
): Promise<T> {
  const sql = build(pgConfig);
  try {
    return await work(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/**
 * Build the dedicated LISTEN/NOTIFY client (mt#1852). Extracted from the
 * provider so the verified-TLS opt-in (mt#5605) is observable without a live
 * server. The session DSN is validated and resolved independently of the pooled
 * one. The database login must match the configured client certificate.
 */
export function buildListenPostgresClient(
  pgConfig: NonNullable<PersistenceConfig["postgres"]>,
  factory: typeof postgres = postgres,
  tlsDeps?: PostgresTlsDeps
): ReturnType<typeof postgres> {
  const sessionConnectionString = resolveSessionConnectionString(pgConfig);
  assertSameDatabaseUser(pgConfig.connectionString, sessionConnectionString, tlsDeps);
  return createPostgresClientWithOptionalTls(
    factory,
    sessionConnectionString,
    {
      max: 1, // listener needs one connection; LISTEN state is per-connection
      connect_timeout: pgConfig.connectTimeout ?? 10,
      idle_timeout: 0, // never idle out — LISTEN must persist
      prepare: false,
      onnotice: logPostgresNotice,
    },
    tlsDeps
  );
}

/**
 * Resolve the session-mode connection string for LISTEN/NOTIFY.
 * Uses the explicit sessionConnectionString config when set; otherwise
 * auto-derives by swapping :6543 → :5432 (Supavisor port-swap), which leaves a
 * non-Supavisor URL unchanged (assumed already session-mode-capable).
 */
function resolveSessionConnectionString(
  pgConfig: NonNullable<PersistenceConfig["postgres"]>
): string {
  return pgConfig.sessionConnectionString || swapSupavisorPort(pgConfig.connectionString);
}

/**
 * Derive a session-mode-pooler URL from a Supavisor transaction-pooler URL by
 * swapping the URL's port from 6543 → 5432. Returns the input unchanged if the
 * URL is not on port 6543 (so non-Supavisor hosts pass through — the URL is
 * assumed to already be session-mode-capable).
 *
 * Supavisor exposes the same logical pooler on two ports with different semantics:
 *   - :6543 — transaction mode (pool connections between transactions; LISTEN-incompatible)
 *   - :5432 — session mode (one backend connection per client; LISTEN-compatible)
 *
 * Uses URL parsing (handles IPv6 literals, credentials, query strings correctly)
 * with a regex fallback for non-URL-shaped strings (e.g. libpq key=value format
 * — rare but supported by postgres-js). PR #1135 R1 NON-BLOCKING refinement.
 */
export function swapSupavisorPort(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    if (url.port === "6543") {
      url.port = "5432";
      return url.toString();
    }
    return connectionString;
  } catch {
    // Not URL-shaped (e.g. libpq key=value DSN). Fall back to a bounded regex
    // that only touches the authority's port segment between `@` and `/`.
    return connectionString.replace(/(@[^/?]*):6543(?=\/|$|\?)/, "$1:5432");
  }
}

/**
 * Base PostgreSQL persistence provider (without vector storage)
 */
export class PostgresPersistenceProvider
  extends PersistenceProvider
  implements SqlCapablePersistenceProvider
{
  protected db: PostgresJsDatabase | null = null;
  protected sql: ReturnType<typeof postgres> | null = null;
  /** Lazily-built pooler-guarded view of `sql` handed out by getRawSqlConnection (mt#2773). */
  protected guardedSql: GuardedRawSql | null = null;
  /** Dedicated session-mode connection for LISTEN/NOTIFY (mt#1852). Created lazily. */
  protected listenSql: ReturnType<typeof postgres> | null = null;
  protected config: PersistenceConfig;
  protected isInitialized = false;
  /**
   * mt#2973: a factory-probed, already-SELECT-1-validated client handed in for
   * REUSE. When set, initialize() adopts this client and skips its own connect
   * + SELECT 1 (the redundant second cold-boot handshake). Null on the
   * standalone path (the provider opens its own client). The provider OWNS this
   * client's lifecycle once adopted (close() ends it).
   */
  protected preValidatedSql: ReturnType<typeof postgres> | null = null;
  /**
   * mt#2973: whether the factory already verified pgvector on the pre-validated
   * client. When true, the vector provider skips its redundant re-probe.
   *
   * **This is a cold-boot optimization signal, NOT a capability verdict (mt#5037).**
   * The distinction used to be invisible because the two coincided: the factory
   * branched on the probe and passed the same boolean here. It no longer branches —
   * an absent extension throws `VectorExtensionAbsentError` — so every provider
   * reaching this class FROM THE FACTORY carries `true`, and the field's only job is
   * to say "a probe already ran on this client, do not pay for a second round trip."
   *
   * The `false` default is still load-bearing and must not be removed: it covers the
   * STANDALONE path, where a provider is constructed directly (tests, and any caller
   * not going through `PostgresProviderFactory`). There, no probe has run, and
   * `initialize()` below must perform its own — that branch is now the only place the
   * extension is checked outside the factory, so defaulting this to `true` would
   * silently remove the last check on that path.
   */
  protected pgvectorVerified = false;

  /**
   * Base PostgreSQL capabilities (no vector storage)
   */
  readonly capabilities: PersistenceCapabilities & { sql: true } = {
    sql: true,
    transactions: true,
    jsonb: true,
    vectorStorage: false,
    migrations: true,
  };

  // Note: Capabilities are returned by getCapabilities() method below

  constructor(
    config: PersistenceConfig,
    preValidated?: { sql: ReturnType<typeof postgres>; pgvectorVerified: boolean }
  ) {
    super();
    if (config.backend !== "postgres" || !config.postgres) {
      throw new Error("PostgresPersistenceProvider requires postgres configuration");
    }
    this.config = config;
    // mt#2973: the factory may hand us an already-open, capability-probed client
    // to reuse (eliminating a redundant second handshake). Adopted in initialize().
    if (preValidated) {
      this.preValidatedSql = preValidated.sql;
      this.pgvectorVerified = preValidated.pgvectorVerified;
    }
  }

  /** Returns the postgres config — guaranteed non-null by the constructor. */
  private get pgConfig(): NonNullable<PersistenceConfig["postgres"]> {
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    return this.config.postgres!;
  }

  /**
   * Initialize PostgreSQL connection
   */
  async initialize(deps?: {
    sqlClient?: ReturnType<typeof postgres>;
    postgresFactory?: typeof postgres;
    /**
     * Test-only override (mt#1763 PR #1065 R2 / mt#1767): when explicitly set,
     * overrides the deps-based suppression in `shouldAutoMigrate`. Lets a test
     * that injects a `postgresFactory` (to avoid a real socket) still flow
     * through the auto-migrate branch so behavioral coverage of the happy path
     * is possible without a real DB. Production callsites leave this
     * `undefined` and let `shouldAutoMigrate` decide.
     */
    _overrideAutoMigrate?: boolean;
    /** Test operation for caller-supplied clients. Only the explicit override enables it. */
    runAutoMigrations?: () => Promise<void>;
  }): Promise<void> {
    if (this.isInitialized) {
      return;
    }

    const pgConfig = this.pgConfig;
    // Track whether we created the connection (vs injected) for cleanup
    let createdSql: ReturnType<typeof postgres> | null = null;

    try {
      log.debug("Initializing PostgreSQL persistence provider");

      // Resolve the factory — allows tests to inject a mock without mock.module()
      const pgFactory = deps?.postgresFactory ?? postgres;

      // Connection sourcing (mt#2973), in priority order:
      //   1. deps.sqlClient — the test seam (caller owns it; suppresses
      //      auto-migrate via shouldAutoMigrate).
      //   2. this.preValidatedSql — a factory-probed client handed in for REUSE.
      //      The factory already opened the remote connection AND ran SELECT 1
      //      on it, so we adopt it and skip the provider's own handshake +
      //      SELECT 1 (the ~486ms redundant second cold-boot handshake). The
      //      provider OWNS this client now (tracked as createdSql for cleanup),
      //      and auto-migrate is honored normally (unlike the deps.sqlClient seam).
      //   3. Otherwise open a fresh client (the standalone path).
      // `onnotice` (inside buildPostgresClient) routes NOTICEs through log.debug
      // (postgres-notice-handler.ts) to keep stdout clean (mt#1827/mt#1828).
      const reusingProbedClient = !deps?.sqlClient && this.preValidatedSql !== null;
      // A supplied factory is unused when a probed client takes precedence.
      if (
        deps?.runAutoMigrations &&
        (reusingProbedClient || (!deps.sqlClient && !deps.postgresFactory))
      ) {
        throw new Error("runAutoMigrations requires an injected client or factory");
      }
      const sql =
        deps?.sqlClient ?? this.preValidatedSql ?? buildPostgresClient(pgConfig, pgFactory);

      // Track connections we created/own so we can clean up on failure without
      // closing an injected test-seam client the caller still owns. The
      // factory-probed client IS provider-owned (the factory deliberately left
      // it open), so it is tracked here too.
      if (!deps?.sqlClient) {
        createdSql = sql;
      }

      // Create Drizzle instance over the POOLER-GUARDED view, not the raw
      // client (mt#4473). drizzle-orm's postgres-js driver issues every query
      // through `client.unsafe(query, params)`
      // (`drizzle-orm/postgres-js/session.js:58,68,90,128,131`), so handing it
      // the raw instance here was the entirety of mt#2773's "drizzle bypasses
      // the guard" carve-out — not a property of drizzle at all. With every
      // DB-backed MCP tool on this path, that bypass is what let eight
      // concurrent long-running calls saturate the pool and hang the daemon
      // for ~45 minutes on 2026-08-23 with no error and no log line.
      //
      // Cached into `this.guardedSql` alongside `this.sql` below so
      // `getGuardedSql()` hands out this SAME instance: the cap is a shared
      // in-flight counter and a second wrap would double it (mt#4298).
      const guardedSql = guardRawSqlAgainstPoolerWedge(sql);

      // GuardedRawSql narrows `.unsafe()`'s return type, which makes it structurally
      // incompatible with postgres-js `Sql` even though the Proxy IS that instance at runtime.
      // eslint-disable-next-line custom/no-excessive-as-unknown -- deliberate boundary cast, above
      const db = drizzle(guardedSql as unknown as ReturnType<typeof postgres>);

      // Verify connection — retry on pool saturation (mt#1193). Skip when
      // reusing the factory's pre-validated client: it already ran SELECT 1
      // during the capability probe, so a second round-trip here is pure
      // redundant remote latency (the second handshake mt#2973 eliminates).
      if (!reusingProbedClient) {
        profileCheckpoint("pg_init_select1_start");
        await withPostgresStartupDeadline(
          sql,
          () => withPgPoolRetry(() => sql`SELECT 1`, "postgres-provider.initialize"),
          pgConfig.connectTimeout || 10
        );
        profileCheckpoint("pg_init_select1_done");
      } else {
        profileCheckpoint("pg_init_reused_probed_client");
      }

      // Cache the connection objects BEFORE running migrations. runMigrations
      // uses `this.db` / `this.sql`, but `this.isInitialized` stays false until
      // migrations succeed — per mt#1763 R1 BLOCKING #1, callers waiting on
      // initialize() must not see isInitialized=true while migrations are
      // still running (race window where they could read pre-migration schema).
      this.sql = sql;
      // mt#4473: publish the guard built above rather than letting
      // getGuardedSql() lazily build a SECOND one — two guards would each
      // admit `max` concurrent queries and double the bound (mt#4298).
      this.guardedSql = guardedSql;
      this.db = db;
      // mt#2973: ownership of a reused probed client transfers fully to
      // this.sql now (createdSql tracks it for failure cleanup); clear the
      // field so close()'s orphan-cleanup path (never-initialized case) doesn't
      // double-end it.
      this.preValidatedSql = null;

      // mt#2560: auto-migrate-on-boot is OFF by default. It runs ONLY when the
      // MINSKY_AUTO_MIGRATE opt-in is set ("true"/"1") AND no deps were injected
      // (see `shouldAutoMigrate`, which says how prod is migrated instead); no
      // binary migrates a shared DB on boot. The
      // `_overrideAutoMigrate` test seam can force the branch (see initialize
      // signature for rationale).
      const autoMigrate = deps?._overrideAutoMigrate ?? shouldAutoMigrate(deps);
      if (autoMigrate) {
        // mt#2560 SC2: audit-log when the opt-in actually fires. This should
        // only happen for a local/dev/throwaway DB the caller solely owns —
        // NEVER a shared/prod DB.
        log.warn(
          "Auto-migrating on boot: MINSKY_AUTO_MIGRATE opt-in enabled. " +
            "Only safe for a local/dev/throwaway DB you solely own; " +
            "prod is migrated out-of-band (`minsky persistence migrate --execute`)."
        );
        const migrate =
          deps?.runAutoMigrations ?? (() => this.runMigrations(resolveMigrationsFolder()));
        await migrate();
      } else if (deps?.sqlClient !== undefined || deps?.postgresFactory !== undefined) {
        log.debug("Skipping auto-migration: caller-injected deps (test seam)");
      } else {
        // debug (not warn): this is now the routine per-boot path on every CLI/
        // hook/session/MCP process — consistent with the sibling test-seam skip
        // above. Verified (mt#2560): no CI gate / smoke / runbook greps this line.
        log.debug(
          "Skipping auto-migration (default OFF, mt#2560): MINSKY_AUTO_MIGRATE not opted in. " +
            "Migrations are applied out-of-band (`minsky persistence migrate --execute`)."
        );
      }

      // All checks passed AND migrations applied — now mark initialized.
      this.isInitialized = true;
      log.debug("Base PostgreSQL persistence provider initialized");
    } catch (error) {
      // Clean up connection we created to prevent pool leaks.
      // Bounded (mt#4515, PR #3308 R1). This is a FAILURE path, so the client is
      // more likely to be in a bad state here than anywhere else — an unbounded
      // `end()` on a half-open connection never settles, and this one sits
      // inside the catch of `initialize()`, so hanging here means the caller
      // never sees the original error either.
      if (createdSql) {
        try {
          await createdSql.end({ timeout: CLOSE_TIMEOUT_SECONDS });
        } catch {
          /* ignore cleanup errors */
        }
      }
      this.sql = null;
      this.guardedSql = null;
      this.db = null;
      this.isInitialized = false;
      log.error(
        "Failed to initialize PostgreSQL provider:",
        error instanceof Error ? error : { error: String(error) }
      );
      throw error;
    }
  }

  /**
   * Get provider capabilities
   */
  getCapabilities(): PersistenceCapabilities {
    return this.capabilities;
  }

  /**
   * Get direct database connection
   */
  async getDatabaseConnection(): Promise<PostgresJsDatabase> {
    if (!this.isInitialized) {
      throw new Error("PostgresPersistenceProvider not initialized");
    }

    if (!this.db) {
      throw new Error("Database connection not available");
    }

    return this.db;
  }

  /**
   * Get raw SQL connection for migrations and low-level operations.
   *
   * Returns the pooler-guarded view (mt#2773 / PR #1922 R1): `.unsafe()` is
   * capped at pool-max in-flight and returns plain rows — see GuardedRawSql.
   */
  async getRawSqlConnection(): Promise<GuardedRawSql> {
    if (!this.isInitialized) {
      throw new Error("PostgresPersistenceProvider not initialized");
    }

    if (!this.sql) {
      throw new Error("Raw SQL connection not available");
    }

    // mt#2773: hand out a guarded view that bounds in-flight `.unsafe()`
    // queries at the pool's max — zero-bind raw queries submitted beyond pool
    // capacity wedge the Supavisor transaction pooler (connections destroyed
    // during ramp-up) and postgres-js never settles some of the destroyed
    // connection's promises. See raw-sql-pooler-guard.ts for the experiment
    // matrix and rationale. As of mt#4473 the drizzle client is built over
    // this SAME guarded instance, so both paths share one in-flight counter;
    // only `sql.begin()` transactions still reach the raw instance untouched.
    return this.getGuardedSql();
  }

  /**
   * Memoized guarded view of `this.sql` (mt#2773; second consumer wired
   * mt#4298; the drizzle client wired mt#4473).
   *
   * Every guarded consumer MUST come through here rather than wrapping
   * `this.sql` itself. The guard's protection is a SHARED in-flight counter
   * bounded at the pool's `max`; two independently-constructed guards would
   * each admit `max` concurrent queries, so wrapping twice doubles the very
   * bound the cap exists to hold and reinstates the wedge it prevents.
   *
   * Takes no argument, deliberately (PR #3166 R1, carried via mt#4336): the
   * memoization means a `sql` parameter would be silently discarded after the
   * first call, so a caller could hand in a DIFFERENT client and receive a
   * guard wrapped around the first one with nothing to indicate it — the
   * wrong shape for an accessor whose entire purpose is that there is exactly
   * one instance.
   */
  protected getGuardedSql(): GuardedRawSql {
    if (!this.sql) {
      throw new Error("Raw SQL connection not available");
    }
    if (!this.guardedSql) {
      this.guardedSql = guardRawSqlAgainstPoolerWedge(this.sql);
    }
    return this.guardedSql;
  }

  /**
   * Get a session-mode-capable Sql instance for LISTEN/NOTIFY (mt#1852).
   *
   * The transaction-mode pooler (:6543) is incompatible with LISTEN — the pooler
   * may route each command to a different backend connection, breaking per-connection
   * LISTEN registrations. This method returns a connection over the session-mode pooler
   * (:5432 on Supabase/Supavisor), which preserves backend connections for the life of
   * the client session.
   *
   * The connection is created lazily on first call and cached for the lifetime of this
   * provider instance. It uses max:1 and idle_timeout:0 so the LISTEN state persists
   * without expiration.
   *
   * The underlying Sql instance is NOT closed by this method — lifecycle is owned by
   * the caller (typically a `PostgresChannelListener`). `close()` on this provider
   * closes the listen connection as part of full teardown.
   */
  async getListenCapableSqlConnection(): Promise<ReturnType<typeof postgres>> {
    if (!this.isInitialized) {
      throw new Error("PostgresPersistenceProvider not initialized");
    }

    if (this.listenSql) {
      return this.listenSql;
    }

    this.listenSql = buildListenPostgresClient(this.pgConfig);

    return this.listenSql;
  }

  /**
   * Run database migrations
   */
  async runMigrations(migrationsFolder: string): Promise<void> {
    if (!this.db) {
      throw new Error("Database connection not available");
    }

    try {
      log.info(`Running migrations from ${migrationsFolder}`);
      let freshAtStart = false;

      // Fresh-DB bootstrap (mt#2439): a database with an absent-or-empty
      // drizzle ledger cannot replay the migration tree — `0000` is an empty
      // baseline that assumes the pre-baseline schema exists, so `0001` fails
      // on a fresh database. Bootstrap from the committed full-schema snapshot
      // first; migrate() below then applies only entries newer than the
      // snapshot. Non-empty databases never enter this branch.
      if (this.sql) {
        // pgvector preflight (mt#5016): the schema's `vector` columns make the
        // extension a hard prerequisite for BOTH branches below — the fresh-DB
        // bootstrap and the plain `migrate()` replay. Fails with a named remedy
        // instead of a raw `CREATE EXTENSION` / `type "vector" does not exist`.
        const { assertPgvectorAvailableForMigration } = await import("../pgvector-preflight");
        await assertPgvectorAvailableForMigration(this.sql);

        // Before the bootstrap, which already changes the database (mt#5911).
        const { MINSKY_MIGRATIONS, refuseUnmergedMigrationsAtStart } = await import(
          "../unmerged-migration-guard"
        );
        await refuseUnmergedMigrationsAtStart(this.sql, migrationsFolder, MINSKY_MIGRATIONS);

        const { bootstrapFreshPostgres, isMigrationLedgerEmpty } = await import(
          "../postgres-bootstrap"
        );
        if (await isMigrationLedgerEmpty(this.sql)) {
          const { readFileSync } = await import("fs");
          const { join } = await import("path");
          const journalRaw = readFileSync(join(migrationsFolder, "meta", "_journal.json"), {
            encoding: "utf8",
          }) as string;
          const bootstrap = await bootstrapFreshPostgres(
            this.sql,
            migrationsFolder,
            JSON.parse(journalRaw)
          );
          if (bootstrap) {
            freshAtStart = true;
            log.info(
              `Bootstrapped fresh database through ${bootstrap.throughTag} ` +
                `(${bootstrap.stampedCount} journal entries stamped)`
            );
          }
        }
      }

      if (this.sql) {
        // Lock, limits and the operator's yes, as for `persistence migrate` (mt#6081).
        const { applyMigrationsGuarded } = await import("../guarded-migrate");
        const { MINSKY_MIGRATIONS } = await import("../unmerged-migration-guard");
        const { host, port, database } = this.sql.options;
        const target = `${host[0]}:${port[0]}/${database}`;
        // On a client of its own: the pooled one cuts a connection that is silent too long.
        const result = await withMigrationClient(this.pgConfig, (migrationSql) =>
          applyMigrationsGuarded(migrationSql, {
            migrationsFolder,
            tree: MINSKY_MIGRATIONS,
            target,
            say: (line) => log.info(line),
            freshAtStart,
          })
        );
        // `info` is not shown everywhere (see unmerged-migration-guard.ts). A start that
        // changed the database says so where it is always seen.
        if (result.applied.length > 0) {
          log.cliError(
            `Applied ${result.applied.length} migration(s) to ${target}: ` +
              `${result.applied.join(", ")}. ${result.comparison}`
          );
        }
      } else {
        await migrate(this.db, { migrationsFolder });
      }
      log.info("Migrations completed successfully");
    } catch (error) {
      log.error(
        "Failed to run migrations:",
        error instanceof Error ? error : { error: String(error) }
      );
      throw error;
    }
  }

  /**
   * Close database connections
   */
  async close(): Promise<void> {
    try {
      // Close the session-mode listen connection first (if created).
      // Bounded like the others (mt#4515): this one is max:1, but a single
      // wedged LISTEN socket is exactly as unsettleable as a pooled one, and it
      // is FIRST — an unbounded wait here never reaches the primary pool below.
      if (this.listenSql) {
        try {
          await this.listenSql.end({ timeout: CLOSE_TIMEOUT_SECONDS });
        } catch (listenErr) {
          log.warn(`Error closing listen SQL connection: ${getLoggableErrorSummary(listenErr)}`);
        }
        this.listenSql = null;
      }
      // mt#2973: if a factory-probed client was handed in for reuse but
      // initialize() never adopted it into this.sql (constructed-then-closed
      // without initializing), end it here so the pool doesn't leak.
      if (!this.sql && this.preValidatedSql) {
        try {
          await this.preValidatedSql.end({ timeout: CLOSE_TIMEOUT_SECONDS });
        } catch {
          /* ignore cleanup errors */
        }
        this.preValidatedSql = null;
      }
      if (this.sql) {
        // The primary pool. `{ timeout }` is what arms postgres-js's internal
        // destroy → terminate path (mt#4515); omitting it defaults to `null`,
        // which leaves an unsettleable await on a half-open pool and strands
        // every socket for the life of the process.
        await this.sql.end({ timeout: CLOSE_TIMEOUT_SECONDS });
        this.sql = null;
        this.guardedSql = null;
        this.db = null;
        this.isInitialized = false;
        log.debug("PostgreSQL connections closed");
      }
    } catch (error) {
      log.error(
        "Error closing PostgreSQL connections:",
        error instanceof Error ? error : { error: String(error) }
      );
      throw error;
    }
  }

  /**
   * Get connection information
   */
  getConnectionInfo(): string {
    if (!this.config.postgres) {
      return "PostgreSQL: Not configured";
    }

    const connectionString = this.config.postgres.connectionString;
    // Remove credentials for display
    const displayString = connectionString.replace(/\/\/[^@]+@/, "//***@");

    return `PostgreSQL: ${displayString} (${this.isInitialized ? "connected" : "disconnected"})`;
  }
}

/**
 * PostgreSQL persistence provider with vector storage support
 * Only created when pgvector extension is available
 */
export class PostgresVectorPersistenceProvider
  extends PostgresPersistenceProvider
  implements VectorCapablePersistenceProvider
{
  /**
   * PostgreSQL capabilities with vector storage
   */
  override readonly capabilities: PersistenceCapabilities & { sql: true; vectorStorage: true } = {
    sql: true,
    transactions: true,
    jsonb: true,
    vectorStorage: true,
    migrations: true,
  };

  async initialize(deps?: Parameters<PostgresPersistenceProvider["initialize"]>[0]): Promise<void> {
    // Initialize base PostgreSQL functionality first
    await super.initialize(deps);

    // Verify pgvector extension is available (should have been checked by factory)
    if (!this.sql) {
      throw new Error("SQL connection not available");
    }

    // mt#2973: when the factory already verified pgvector (on the client it
    // handed us for reuse), the class choice IS the verification — re-running
    // the pg_extension probe here is a redundant remote round-trip (~81ms).
    // Only probe on the standalone path (no factory verdict), where this IS the
    // first and only check.
    if (this.pgvectorVerified) {
      profileCheckpoint("pg_init_vector_reprobe_skipped");
      log.debug(
        "PostgreSQL persistence provider initialized with vector support (factory-verified)"
      );
      return;
    }

    try {
      const result = await this.sql`
        SELECT EXISTS (
          SELECT 1 FROM pg_extension WHERE extname = 'vector'
        ) as exists
      `;
      profileCheckpoint("pg_init_vector_reprobe");

      if (!result[0]?.exists) {
        throw new Error("pgvector extension not available - factory should have prevented this");
      }

      log.debug("PostgreSQL persistence provider initialized with vector support");
    } catch (error) {
      log.error(
        "Failed to verify pgvector extension:",
        error instanceof Error ? error : { error: String(error) }
      );
      throw error;
    }
  }

  /**
   * Get vector storage for a specific domain.
   * Each domain has its own embeddings table (EMBEDDINGS_CONFIGS); this method
   * routes to the correct table, preventing cross-domain contamination.
   */
  getVectorStorageForDomain(domain: VectorDomain, dimension: number): VectorStorage {
    if (!this.isInitialized) {
      throw new Error("PostgresVectorPersistenceProvider not initialized");
    }

    if (!this.sql || !this.db) {
      throw new Error("Database connections not available");
    }

    const config = EMBEDDINGS_CONFIGS[domain];
    // The `metadata` (JSONB) and `content_hash` (TEXT) columns are created by
    // createEmbeddingsTable() on every embeddings table; pass them through so
    // PostgresVectorStorage actually writes the values it's been given.
    // Pre-mt#1930 these were silently dropped on the floor.
    // mt#4298: hand vector storage the GUARDED instance. Its queries — the
    // `<-> $1::vector` search, store, and delete — all go through `.unsafe()`,
    // which is exactly the surface mt#2773's guard bounds. Passing the raw
    // `this.sql` here left every tasks_search / *_similar / index write as
    // unguarded raw fan-out at the Supavisor transaction pooler, whose wedge
    // leaves postgres-js promises permanently unsettled — hangs with no error.
    // The mt#2773 carve-out covered drizzle-driver traffic and sql.begin(),
    // not this consumer; as of mt#4473 the drizzle half is closed too and only
    // sql.begin() remains outside the bound.
    return new PostgresVectorStorage(this.getGuardedSql(), this.db, dimension, {
      tableName: config.tableName,
      idColumn: config.idColumn,
      embeddingColumn: config.vectorColumn,
      lastIndexedAtColumn: config.indexedAtColumn,
      metadataColumn: "metadata",
      contentHashColumn: "content_hash",
    });
  }

  getConnectionInfo(): string {
    const baseInfo = super.getConnectionInfo();
    return baseInfo.replace("PostgreSQL:", "PostgreSQL (with vectors):");
  }
}
