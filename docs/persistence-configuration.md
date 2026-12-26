# Postgres Persistence Configuration

This document covers the runtime behavior of the Postgres persistence backend: connection pool sizing, connection-exhaustion retry policy, and MCP graceful shutdown.
For migrating between backends, see [SessionDB Migration Guide](./sessiondb-migration-guide.md).
For common Postgres errors, see [SessionDB Troubleshooting Guide](./sessiondb-troubleshooting.md).

## Server prerequisite: pgvector

**The Postgres server must have the `pgvector` extension available, or Minsky's migrations
cannot be applied to it.** This is a hard prerequisite of the schema, not a feature flag: six
tables declare `vector(1536)` columns (`tasks_embeddings`, `rules_embeddings`,
`knowledge_embeddings`, `memories_embeddings`, `tool_embeddings`, plus
`agent_transcripts.summary_embedding` and `agent_transcript_turns.embedding`) with six HNSW
indexes over them.

- **Available** means the server has pgvector's control file on disk (`pg_available_extensions`)
  — the extension does not need to be created first. Minsky's fresh-database bootstrap snapshot
  runs `CREATE EXTENSION IF NOT EXISTS vector` as its own first statement.
- **Plain `postgres:NN` Docker images do NOT ship pgvector.** Use `pgvector/pgvector:pg17`,
  pgvector's own published image, which adds the extension to the identical upstream Postgres
  image. This is what `minsky setup db` prints and what CI has always used.
- **Hosted Postgres** (Supabase, RDS, Cloud SQL) generally offers pgvector; enable it in the
  provider's console or run `CREATE EXTENSION vector;` once as a privileged role.

### The preflight, and the two failures it replaces

`packages/domain/src/persistence/pgvector-preflight.ts` probes availability before either
migration entry point does any work, and fails with a message naming the remedy. It sits in
front of both because the two paths fail _differently_, and neither error names a fix:

| Path                           | Where it dies without the preflight                                                           |
| ------------------------------ | --------------------------------------------------------------------------------------------- |
| Fresh DB → bootstrap snapshot  | `full-schema.sql`'s first statement: `extension "vector" is not available` (SQLSTATE `0A000`) |
| Non-fresh DB → numbered replay | `0005`'s `vector(1536)` column: `type "vector" does not exist`                                |

The second is the more opaque of the two, and it is the one nothing else covers: **no numbered
migration creates the extension.** Production (Supabase) pre-enables it and the runtime vector
layer runs its own `CREATE EXTENSION` on init, so the tree never needed to — which is exactly
why `scripts/generate-bootstrap-snapshot.ts` has to prepend the statement to the snapshot it
generates.

The preflight **fails open** on an unreadable probe (a dropped connection, an unparseable
catalog result). It exists to improve a message, so refusing to migrate on a question it could
not ask would add a new failure mode in exchange for nothing; `CREATE EXTENSION` remains the
backstop. This is deliberately the opposite of its sibling
`vector-capability-probe.ts`, which throws on an inconclusive read because there the collapse
silently downgraded a provider that was then memoized for the process lifetime.

## Behavior When Initialization Fails at Boot

If a Postgres connection string is configured but `initialize()` fails at startup — DNS failure,
unreachable host, bad credentials, a migration error — the process **still boots**, so `/health`
and non-DB commands keep working. DI substitutes `UnconfiguredPersistenceProvider`, whose
capability flags are all `false` and whose every DB accessor throws.

### The data plane fails closed

**Every DB-backed read raises; none returns an empty or not-found result.** This matters because an
empty result is byte-identical to the truthful answer for an empty database, so a caller cannot
tell "the database is unreachable" from "there is nothing there":

- `tasks_*` reads (`list` / `get` / `status get`) raise `TaskBackendUnavailableError` naming the
  backend, the degraded state, and the underlying initialization error. They never
  answer `{"tasks": [], "total": 0}` or "not found" with exit 0.
- `session_*` raises via the DI container's boot-deferral path.
- `memory_*` and `asks_*` raise, and their messages also carry the boot reason rather
  than a bare "not SQL-capable".

### The diagnostic plane stays available

Deliberately — "refuse to boot at all" would make the failure undiagnosable without a database:

```bash
minsky persistence check     # reports the underlying initialization failure
minsky debug systemInfo      # answers normally
minsky config list           # answers normally
```

### Two causes, opposite responses

Both raise; the messages are deliberately distinguishable, because the capability flags are
all-false in both cases and give the operator nothing to act on:

| State                                                      | Message says                                                            | Response                                                                                                                         |
| ---------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Configured, init failed (`configuredButUnavailable: true`) | "Postgres IS configured, but initialization failed at boot: `<reason>`" | Fix connectivity; no restart is needed — a later DB-backed call re-initializes the provider (see _Boot-time init failure_ below) |
| Not configured (`configuredButUnavailable: false`)         | "Persistence is not configured: `<reason>`"                             | Set `persistence.postgres.connectionString` or `MINSKY_PERSISTENCE_POSTGRES_URL`                                                 |

The distinction is rendered once by `describePersistenceUnavailability()` in
`packages/domain/src/persistence/unconfigured-provider.ts`. Per ADR-018 (quoted in ADR-027), the
unconfigured case is also an error rather than a silent fallback: _"A bare install with no Postgres
connection should fail with a clear 'configure Postgres' error, not silently fall back."_

A boot failure is logged at error level once at startup — but on **stderr**, which an MCP client
never sees. That is why each failing tool result carries the cause itself.

## PostgreSQL client certificates

To use a role-specific client certificate, set `MINSKY_PERSISTENCE_POSTGRES_TLS_DIR`
to an absolute directory for that process. Supply `ca.crt` (the trust root),
`tls.crt` (the client chain) and `tls.key` (its private key) in PEM format.
Keep host directories private to the user with mode 0700 and private keys
at 0600. In a pod, mount the credential directory read-only and give only
the application user or group access. Never put these files in a checkout.

Set `MINSKY_PERSISTENCE_POSTGRES_URL` separately through the process's
private configuration. Use a single PostgreSQL endpoint, an explicit role
and password, one database name and only `?sslmode=verify-full`. The server
must authorize that same login and require both SCRAM and the client
certificate. Match the DNS name on the server certificate. For a Mac
loopback route, use the localhost certificate name. Use the same TLS
requirements and the same login for an explicit `MINSKY_POSTGRES_SESSION_URL`.
A second login needs its own certificate and cannot share this setting. Avoid port
6543 on a local route because the default notification connection treats
it as a transaction pooler and changes it to 5432.

The opt-in applies to the shared pool, its LISTEN connection, connectivity
checks, migrations, project provisioning, local capacity history and
Reviewer's direct database connection. Independent migration targets do not inherit the source certificate.
Keep migration credentials separate
from application logins. Audit standalone administrative scripts and
configure libpq clients independently. This switch does not configure
every external database tool.

Leaving the directory variable unset preserves the prior connection behavior.
A configured but invalid directory or incompatible URL blocks new connections.
The driver reads material at client creation. Drain and recreate all clients
after replacing it, including the notification connection. Verify a new
authenticated read and a notification before withdrawing the previous trust
root. The pooled TLS connections carry the socket inactivity bound
(see [Under TLS](#under-tls)); the notification connection does not.
Check reconnect behavior after a server restart and reconcile interrupted
writes before retrying them.

## Commit durability for the managed local PostgreSQL profile

An opt-in for the managed local PostgreSQL deployment only. Set
`MINSKY_PERSISTENCE_POSTGRES_REQUIRE_SYNC_COMMIT=true` beside the client
certificate setting above. Unset or `false` leaves every other installation
unchanged. Any other value is rejected.

The operator and client enforce different parts of this check.

- **Database side (the database operator).** The database owner provisions a
  PostgreSQL 17 login event trigger, `minsky_login_guard`, set `ENABLE ALWAYS`.
  It calls `minsky_guard.login_guard()`, which rejects a login whose effective
  `synchronous_commit` is unsafe. The trigger runs on every physical connection,
  including each replacement the driver opens after a drop. Install and
  verify it independently, with disposable clients on both new and replacement
  connections. A client switch is not evidence that the trigger exists.
- **Client side (this switch).** The shared pool builders, the notification
  connection, migrations, project provisioning, local capacity history and
  Reviewer's connection refuse to start when the switch is on and any of these
  holds: the verified-TLS directory is unset, `PGOPTIONS` names
  `synchronous_commit`, or the driver requests a startup parameter outside
  `application_name`, `default_transaction_read_only` and `statement_timeout`. The client never sends its own value. An override, even a
  safe one, would hide role-default drift from the trigger. Errors name no
  connection string, path or secret.

The following limits apply.

- The check happens at login. A client that runs SQL afterward, including
  `SET synchronous_commit`, can change the value for that connection, and
  nothing here detects it. Keep application code from issuing it.
- A database operator changing the role default after a connection is open does
  not affect that connection until it reconnects.
- This makes no claim about a standby or any other receiver, and does not
  assert that acknowledged writes are never lost.
- An independent migration target that is not the configured source is not
  covered, since it is a different database. Standalone scripts that bypass the shared client
  constructor also bypass these client checks. The login guard still applies to managed roles.
- Read-only capacity connections set only `default_transaction_read_only` and
  `statement_timeout`, and still go through the same checks.

## Connection Pool Size

### Default

Each Minsky process opens a postgres-js connection pool whose **default maximum is derived, not
hardcoded** (`DEFAULT_POSTGRES_MAX_CONNECTIONS`). It currently evaluates to **25**.

Minsky runs as many concurrent processes — every Claude Code conversation runs its own MCP process,
plus the Railway-hosted MCP server, the reviewer service, and the cockpit menu-bar app — all sharing
one Supabase/Supavisor pooler. What that pooler rations is **client connections**, and that budget is
finite and tier-dependent — not a "practical ceiling in the thousands":

| Input                             | Value | Where it comes from                                                                                                                                                                                                                                                                                                        |
| --------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POOLER_CLIENT_BUDGET`            | 600   | Supabase's published compute table. `max_connections = 120` pins the tier to Medium, whose pooler ceiling is 600 clients                                                                                                                                                                                                   |
| `POOL_BUDGET_FRACTION`            | 0.5   | the remainder is left for hosted services, ephemeral probes, and burst                                                                                                                                                                                                                                                     |
| `ASSUMED_CONCURRENT_POOL_HOLDERS` | 12    | provisioned headroom, NOT the current reading — the last recorded measurement found **2** holders across 59 processes (an earlier one found 8 across 70-84, before ADR-038 consolidated the fleet) — re-measure before relying on either. See the constant's comment for why the value does not track the measurement down |

`floor(600 × 0.5 / 12) = 25`, subject to a floor of 4 (`MIN_DERIVED_POOL_SIZE`) that preserves the
fan-out width the default exists to buy.

**Re-check the budget input directly — do not copy it from here.** It is one query plus a table
lookup:

```
select current_setting('max_connections')
```

against the configured connection string, then look the result up in
[Supabase's compute-and-disk table](https://supabase.com/docs/guides/platform/compute-and-disk)
(Nano/Micro 60 → 200, Small 90 → 400, Medium 120 → 600, Large 160 → 800). This row goes wrong by being copied rather than measured — see below.

**Why the default is derived, and why the inputs are re-measured.** A session-mode pooler
(`:5432`) has a hard 15-slot ceiling, which forces a tiny per-process pool. The transaction-mode
pooler (`:6543`) removes that ceiling but does not make the budget unbounded: the tier's client
ceiling is **200 client connections** at Nano/Micro (`max_connections = 60`) and **600** at Medium
(`max_connections = 120`). At 200, **fourteen** processes running a pool of 15 saturate the pooler.
A claim that the transaction-mode ceiling is "effectively gone (practical ceiling in the
thousands)" is wrong: it came from an agent-authored memory, not from the vendor, and was never
measured. Sizing the default for per-process fan-out alone was correct for the fleet it was
measured against, but nothing re-examined it as the fleet grew by an order of magnitude, because
the assumption lived in prose rather than in code. Deriving the value is what makes it
re-checkable: if the tier, the fleet, or the share changes, change the corresponding input and the
default follows.

**A derived constant converts a wrong number into a stale one; it does not make it
self-updating.** When the project moves to a larger tier, both the budget input and the pool
default it produced stay put until somebody re-runs the measurement. The value is only as fresh as
the last time somebody ran the query. That is why the re-check command sits beside the table above
and beside the constant in `postgres-provider.ts`, rather than the reading being quoted from one
place to another: a stale reading copied forward into a new document reads as current.

The per-process limit still sizes query **fan-out concurrency** (how many parallel queries one
process issues without client-side queueing); the derivation just bounds it by what the pooler can
actually serve.

> **If you switch back to the session-mode pooler (`:5432`, 15-slot hard ceiling)** — only needed
> when session-scoped state like prepared statements, `LISTEN`, or advisory locks is required —
> lower this per-process limit so the fleet stays under 15 total. The retry policy below still
> applies in that case.

### Overriding the Pool Size

The pool size is resolved in priority order (highest wins):

1. **Config file** — `persistence.postgres.maxConnections` in `.minsky/config.yaml` or
   `~/.config/minsky/config.yaml`
2. **Environment variable** — `MINSKY_POSTGRES_MAX_CONNECTIONS`
3. **Built-in default** — derived, currently **25** (`DEFAULT_POSTGRES_MAX_CONNECTIONS`; see the
   derivation table above, which is the single source for this number — do not restate it elsewhere)

Example config override:

```yaml
persistence:
  backend: postgres
  postgres:
    connectionString: "postgresql://user:pass@host/db"
    maxConnections: 5
```

Example environment override:

```bash
export MINSKY_POSTGRES_MAX_CONNECTIONS=5
```

**Valid range:** 1–100. Values outside this range behave as follows:

- Non-positive values (0, negative, non-numeric) are **silently ignored** — the next source in
  the precedence chain is tried (env falls back to default; config falls back to env or default).
- Values above 100 are **clamped** to 100 with a warning log:
  `maxConnections (N) exceeds upper bound (100); clamping to prevent pooler saturation`

### `PostgresStorage.maxConnections` is informational

The `PostgresStorageConfig.maxConnections` field (used when constructing `PostgresStorage`
directly) is **informational only**. `PostgresStorage` reuses the connection pool opened by
`PostgresPersistenceProvider` — it does not open its own sockets. The pool size that matters is
the one set on the provider via the config key or env var described above.

## Connection-Exhaustion Retry Policy

When Supavisor, PgBouncer, or Postgres itself rejects a new connection because the pool is full,
Minsky retries the operation automatically rather than failing immediately.

Under the current **transaction-mode** pooler (`:6543`) this rejection is unlikely, but **not because the ceiling is "in the
thousands"** — that figure is unmeasured (see the top of this document). The real reason is that the tier's client ceiling is **600** and the fleet's
measured demand is far below it: 2 pool holders at a derived default of 25 is ~50 connections, under
10% of the budget.

The distinction matters because the two claims fail differently. "Thousands" implies the ceiling can
be ignored; 600 against measured demand is a headroom statement that stops being true if either
number moves — so re-check both rather than treating exhaustion as impossible. The policy remains as
defense-in-depth and is the primary guard when running against the **session-mode** pooler (`:5432`,
15-slot ceiling), where the ceiling genuinely is tight.

### Conditions that trigger a retry

The pool exhaustion check recognizes these connection failures.

| Condition                                                            | Detail                                              |
| -------------------------------------------------------------------- | --------------------------------------------------- |
| SQLSTATE `53300`                                                     | Standard Postgres "too many connections" error code |
| Message matches `max clients reached` (case-insensitive)             | Supavisor session-mode pooler rejection             |
| SQLSTATE `XX000` and exactly `Max client connections reached`        | Requires an own `query` property set to `undefined` |
| Message matches `sorry, too many clients already` (case-insensitive) | PgBouncer rejection                                 |
| Message matches `too_many_connections` (case-insensitive)            | Postgres error name variant                         |

The retry guard rejects an error whose own `query` property contains SQL, `null`, an empty string
or any other defined value. Replaying a statement that reached Postgres could repeat a write.

For the exact `XX000` match above, postgres-js must have attached `query` directly to the error
with value `undefined`. A missing or inherited property gives insufficient evidence that the
connection failed before the statement was sent. A statement can raise the same code and message.

### Retry schedule

| Attempt | Wait before next attempt (±20% jitter) |
| ------- | -------------------------------------- |
| 1 → 2   | ~150 ms (range: 120–180 ms)            |
| 2 → 3   | ~300 ms (range: 240–360 ms)            |
| 3       | Error is raised; no further retry      |

Maximum attempts: **3** (the first attempt plus two retries).

The ±20% jitter spreads simultaneous retries from concurrent callers to prevent all processes from
hammering the pooler at the same instant (thundering herd).

### Log signature

When a retry fires, a `WARN`-level log is emitted with this format:

```
[retry N/M] <label>: pg pool saturation (code=<code>): <error message> — retrying in <ms>ms
```

For example:

```
[retry 1/3] postgres-storage.readState: pg pool saturation (code=53300): too many connections — retrying in 163ms
[retry 2/3] postgres-storage.readState: pg pool saturation (code=53300): too many connections — retrying in 271ms
```

If you see `[retry 2/3]` in your logs, the third attempt is the final one. If that attempt also
fails, the error is propagated to the caller.

### Counters — read these instead of grepping the log

The log line above is not the only record of a retry; a log-only record could not answer "is the
retry mechanism still firing?" without a log grep. `withPgPoolRetry` keeps
outcome counters, exported as `getPgRetryCounters()` and published as `dbRetry` on both the
cockpit's `/api/health` and minsky-mcp's `/health`:

```
curl -s 127.0.0.1:3737/api/health | jq -c '.dbRetry'
{"saturationRetries":0,"staleConnectionRetries":0,"retriesExhausted":0,"lastRetryAt":null}
```

They are split by the same two classes the log line's `pg pool saturation` /
`pg stale connection` label already distinguished, because the classes have **opposite expected
rates**:

- `saturationRetries` is **near-zero by design** — exhaustion on the
  transaction pooler needs far more concurrent clients than this fleet produces, so a zero is the
  expected steady state rather than a health claim.
- `staleConnectionRetries` is the class production actually hits.
- `retriesExhausted` is **the alarm** — the budget ran out and the error reached the caller. It is
  the only field safe to read on its own, and it is what the post-deploy monitor keys on.

Do not build a "retry rate dropped to zero" alert on these. Over a normally-zero signal such a
rule cannot fail: it emits the same answer whether the mechanism is healthy or dead.

To investigate persistent pool saturation:

1. **Count the actual pool HOLDERS, not the processes** — most processes never open a pool, so a
   process count overstates demand by an order of magnitude:

   ```
   lsof -nP -iTCP -sTCP:ESTABLISHED | awk '$9 ~ /:6543$/ {print $2}' | sort | uniq -c
   ```

   That gives connections per pid. A pid holding more than the derived default is itself the
   finding — it means something opened more than one pool.

2. **Read the pool size in force, rather than assuming the default applies** — a config or env
   override may be in play: `debug_systemInfo` reports `poolerSaturation.limit`, which is the
   pool's own `max`, alongside `inFlight` / `queued` / `peakQueued` / `refused`.

3. **Check the pooler's client ceiling** with the query and table at the top of this document
   (`select current_setting('max_connections')`) — do not carry a remembered figure into the
   arithmetic; that is how a stale figure gets copied forward.

4. Then consider reducing `maxConnections` per process or restarting idle MCP servers.

<a id="in-process-admission-bound-mt2773-extended-mt4473"></a>

## In-process admission bound

Separate from the retry policy above, which handles a pooler that REFUSES a connection. This bounds
what happens when the process's OWN pool is full.

`postgres` (postgres.js) has no checkout timeout — with all `max` connections busy, a new query is
either pipelined behind a running one or pushed onto an untimed queue, and in both cases it waits
without bound. That is the mechanism by which eight concurrent
long-running MCP calls can hang every subsequent DB-backed call for ~45 minutes with no error and no log
line. Minsky therefore admits queries above the driver, in
`packages/domain/src/persistence/raw-sql-pooler-guard.ts`.

**What is bounded.** In-flight queries are capped at the pool's own `max`, and callers beyond the
cap wait in an in-process FIFO for at most `POOL_ADMISSION_DEADLINE_MS` (30s) before being refused.
This covers **drizzle traffic as well as `.unsafe()`** — drizzle's postgres-js driver
issues every query through `client.unsafe()`, and the drizzle client is built over the same guarded
instance, so both share one counter. `sql.begin()` transactions still bypass it.

### Reading `debug_systemInfo.poolerSaturation`

| Field                           | Means                                                                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `limit` / `inFlight` / `queued` | The cap, what is executing now, and who is parked waiting now.                                                                 |
| `peakInFlight` / `peakQueued`   | High-water marks for the process's lifetime — a burst is over by the time anyone looks.                                        |
| `everSaturated`                 | The cap was reached at least once. Ordinary under load; not a fault on its own.                                                |
| `refused` / `lastRefusedAt`     | **Read these first.** A caller waited the full admission deadline and got nothing. This is the outage shape, not a load level. |
| `guardCount`                    | Should be `1`. Above 1 means something re-wrapped the client and the other fields understate demand.                           |

A zero reading is meaningful for both the `.unsafe()` and drizzle paths (still not for `sql.begin()`). A counter that observed `.unsafe()` only would read all zeros for a pool exhausted by drizzle traffic.

### `EPOOLADMISSIONTIMEOUT` / `PoolAdmissionTimeoutError`

**This is not a database outage.** It means this process's pool was full and stayed full for the
whole admission deadline — the queries holding it are long-running or wedged. The database is
typically healthy throughout; the discriminator is that a CLI DB read (which opens its own
connection) returns promptly while MCP calls hang.

```bash
minsky mcp status                # reports `db: degraded` for this condition
minsky mcp restart --execute     # clears it; the tray respawns the daemon
```

Refusal is deliberately preferred over an unbounded wait: a bounded failure naming its cause is
recoverable in seconds, and the unbounded one cost 45 minutes. A refusal under ORDINARY load would
be a regression, not expected behaviour — `refused` climbing during normal use means the pool is
undersized for real demand, which is a different question.

### Checking the bound on a live system

`scripts/verify-drizzle-pooler-bound.ts` exercises the real provider against whatever database is
configured: it fires `3 x max` concurrent drizzle SELECTs and asserts they are counted, capped, and
not refused. It is read-only, and it skips with exit 0 where no SQL-capable persistence is
configured — which is also why CI does not run it (CI has no live pool to saturate).

```bash
bun scripts/verify-drizzle-pooler-bound.ts
```

## Socket Inactivity Bound

Each connection in the shared pool carries a bound on how long its socket may sit silent before it
is destroyed. Without TLS that means **no bytes moving in either direction** for one `idleTimeout`.
With TLS it means **no bytes received** for two `idleTimeout`s; [Under TLS](#under-tls) says why. Without it, a single half-open connection removes a pool
slot permanently, and after `maxConnections` of them the pool is dead: every DB-backed route hangs
indefinitely while the process itself stays healthy.

### The failure this prevents

A connection dropped at the network level without the client being notified leaves postgres-js's
query promise **never settled** — no error, no rejection, nothing to catch or retry
([porsager/postgres#1089](https://github.com/porsager/postgres/issues/1089)). `keep_alive` does not
detect this; #1089 says so explicitly, and it is the obvious-looking wrong fix. Observed on the
cockpit daemon repeatedly, each time cleared only by a manual restart.

Destroying the socket converts "never settles" into a rejection: postgres-js errors the in-flight
query on close (`connection.js:453`), which releases the pool slot and gives the layers above a real
error to classify.

### How it is configured

The bound derives from `idleTimeout` (`idle_timeout` in postgres-js terms) rather than taking its
own config key, so the two cannot drift into contradicting each other. A healthy idle pooled
connection is inactive by definition, so any shorter bound would tear down healthy connections
earlier than the idle policy already does. A non-positive `idleTimeout` floors to **60 seconds** —
postgres-js reads `idle_timeout: 0` as "never idle out", and composing that with a disabled socket
bound would restore the unbounded hang.

### How inactivity is measured, and why not `socket.setTimeout`

By **sampling the socket's byte counters** on an interval — not with `socket.setTimeout`, whose
meaning is runtime-specific. Node refreshes that timer on socket activity; **Bun 1.2.21 does not.**
Measured: a socket receiving data every 40 ms with `setTimeout(200, …)` armed fired its
timeout at 202 ms. Building on it would have severed every healthy pooled connection one
`idle_timeout` after it opened, mid-query. The check runs every quarter of the bound (at least every
250 ms). Counted from the last byte, a silent socket is destroyed after between one bound and about
one and a half: up to one interval passes before a check notices that byte and starts the clock,
and when the check a full bound later fires a moment early, the next one does it.

### Consequence worth knowing

At the socket layer a legitimately slow query is indistinguishable from a hung one — both sit with
no bytes moving — so **a query that runs longer than the bound will be severed.** At the 60 s
default this is far above anything this codebase issues on the pooled client, but migrations run on
this same client, so a long DDL statement is the case to watch. Raise `idleTimeout` if you need a
longer ceiling.

### Under TLS

The bound is installed on TLS connections too, both for a plain `sslmode` in the connection string
and for the client-certificate path. postgres-js still does the TLS part itself: it takes the
socket the factory returns, sends the SSLRequest on it and wraps it with its own `tls.connect`
(`connection.js:266-294`). The certificate checks are therefore the driver's, with the options
configured for it, exactly as without the factory. The factory records the host on the socket the
way the driver's own connect does, because `sslmode=verify-full` takes the server name to check
from there.

What differs is what can be measured. Once the socket is wrapped, only one of its two byte counters
still moves. Measured on Bun 1.5.0, 1 KB every 100 ms for one second per row:

| Traffic               | inner `bytesRead` | inner `bytesWritten` |
| --------------------- | ----------------- | -------------------- |
| client to server only | +0                | +0                   |
| server to client only | +10910            | +0                   |
| none                  | +0                | +0                   |
| both directions       | +10460            | +0                   |

Received ciphertext is counted; nothing written is, the handshake included, and nothing else on the
inner socket records a write. Destroying the inner socket closes the TLS socket at once, so a
pending query is still rejected that way.

So under TLS the clock runs on **received bytes only**, and the bound is **two `idleTimeout`s**
(120 s at the default). The doubling is what keeps a legitimate query safe. A query's own bytes
cannot restart the clock, so with a single `idleTimeout` a query sent after 50 s of idling would be
cut 10 s later. With two, a query still gets at least one full `idleTimeout` of silence, as it does
without TLS: a connection that the non-TLS rule would keep has seen a byte within the last
`idleTimeout`, and the query was written after that.

Consequences:

- A frozen TLS connection is given up between 120 s and about 180 s after the last byte received,
  at the default. Without TLS it is 60 s to about 90 s. The 120 s are the bound; the rest is the
  check, which runs every 30 s there: up to 30 s until a check notices the last byte, and 30 s
  more when the check a full bound later fires a moment early.
- A silent query is cut after one to two `idleTimeout`s, depending on how long the connection had
  idled before. Without TLS it is cut after exactly one.
- Without TLS, each further query written to the same connection restarts the clock (postgres-js
  sends queries to busy connections when the pool is full). Under TLS only an answer does. A query
  that is silent for more than one `idleTimeout` and survives without TLS only because other
  queries were queued behind it can be cut under TLS.
- A single statement that keeps sending for longer than the bound while the server sends nothing
  back, such as a large `COPY` or bulk insert, is cut under TLS, because the bytes it sends are
  not seen. Without TLS those bytes keep the connection alive.
- An idle connection behaves the same with and without TLS: postgres-js closes it after one
  `idleTimeout`, before either bound applies, and the next query opens a new one.

### Direct clients

The Reviewer runtime, project provisioning, setup connectivity probes and migration status
reads in `persistence check` and `persistence migrate` use the same socket implementation as the
shared pool. So do local capacity history, recent history, subscription binding and the Cockpit's
Conductor Codex reading. Scripts that use the Reviewer runtime or capacity history options
inherit this protection.

These direct clients use a **60-second** inactivity bound without TLS and **120 seconds** with
TLS, independent of the shared pool's `idleTimeout`. The sampling intervals described above
also apply. Connection attempts have a shorter deadline of 5 seconds for capacity clients and
10 seconds for the others. A custom setup probe deadline can extend the base inactivity bound
to the connection deadline plus 250 ms, so the driver can report a connection timeout before
a socket reset causes a retry.

### Not covered

- LISTEN/NOTIFY connections can stay silent indefinitely while healthy.
- Migration statements can legitimately run without traffic. Schema migration execution,
  including target database preparation, and `migrate-capacity-identity` retain their own limits.
  The Reviewer uses a separate client for applying migrations, both at startup and in its
  standalone migration command. Startup verification and reporting use the bounded runtime pool.
- One-off scripts and diagnostics that construct their own `postgres(...)` client without the
  shared socket options can still wait indefinitely on a half-open connection.

Shared pool startup and connection validation use an overall deadline across authentication
retries. That deadline ends when the probe succeeds. It does not cover subsequent queries, idle
LISTEN sessions or other direct clients.

**Multi-host failover.** Supplying a custom socket factory means postgres-js skips the branch that
rotates `hostIndex` across `options.host`, so the first host/port pair is used. Minsky points at a
single Supabase pooler host; this would matter only if a multi-host connection string were
introduced.

### Why the factory connects the socket itself

`connection.js`, in `connect()`:

```js
if (options.socket) return ssl ? secure() : connected();
```

With a custom socket factory, postgres-js skips its own `socket.connect()`. It awaits the
factory result before attaching error and close handlers. Starting the connection inside the
factory can let an immediate denial reach Bun before those handlers exist, leaving the first
query pending while the driver reconnects.

The factory calls `socket.cork()` and returns the unconnected socket immediately. This buffers
even a large startup packet written synchronously by the driver. The driver installs its handlers
and starts its connection deadline. On the next event loop turn, a `setImmediate()` callback
starts the TCP or Unix socket connection and calls `socket.uncork()` to release buffered writes.
The deadline covers connection establishment, and a denial now rejects the pending query.

The provider tests exercise this ordering with synthetic failures and a local protocol peer.
`tests/integration/postgres-client-bounded-socket.integration.test.ts` covers a real connection
through `buildPostgresClient`.

## MCP Graceful Shutdown

When the MCP server process receives **SIGTERM** (the normal shutdown signal on Linux/Docker, sent
during Railway redeploys and `docker stop`), it runs the following sequence before exiting:

1. **Drain in-flight requests** — waits for any tool calls currently executing to complete (with a
   timeout).
2. **Close DB connections** — calls `persistence.close()`, which sends a TCP FIN to the Postgres
   server and releases pooler slots immediately.
3. **Exit** — calls `process.exit(0)`.

The same cleanup runs on **SIGINT** (Ctrl+C).

### Why this matters for redeploys

Without explicit connection closing, Postgres-side sockets remain open until TCP keepalive timeout
(minutes). During a rolling redeploy on Railway (or any platform that starts a new container
while the old one drains), the old container's open connections linger. Under the session-mode
pooler this counts against the global 15-slot ceiling and the new container hits pool saturation;
under the transaction pooler saturation is unlikely, but releasing sockets promptly is still good
hygiene (it avoids leaking idle connections during every redeploy).

Graceful shutdown fixes this: the old container releases its slots before the new container
starts, so the new container connects cleanly.

### Observing shutdown

Enable `DEBUG` logging (`MINSKY_LOG_LEVEL=debug`) to see the shutdown sequence:

```
[persistence] PostgreSQL connections closed
```

If you see this line, the connection was released cleanly. If the process was killed with SIGKILL
(which bypasses signal handlers), you will not see this line and connections will remain open
until Postgres times them out.

## Saturation Integration Tests

The files `tests/integration/postgres-pool-saturation.shared.ts` and
`tests/integration/postgres-pool-saturation.supabase.integration.test.ts` provide an end-to-end
harness that exercises `withPgPoolRetry` against a real Supavisor pool. Supavisor 1.1.56 in
session mode returned `XX000` with `Max client connections reached` at the per-user client limit
in a local test.

Four acceptance tests are covered:

Every test saturates the pool and then releases it ~300ms in so the consumer under test can
succeed on a retry — but the two groups saturate it differently. Tests 1-2 hold `poolSize`
connections and then RACE `poolSize + 5` more, so their combined demand exceeds the ceiling on its
own. Tests 3-4 open a single consumer, which adds no pressure, so they HOLD `poolSize + 5` — the
held connections are their entire saturation mechanism.

1. **Concurrent retry** — `poolSize + 5` clients race to connect; all eventually succeed and at
   least one retry is observed.
2. **CRUD idempotency** — a mutating `INSERT … ON CONFLICT DO NOTHING` issued concurrently from
   saturated clients produces exactly one row.
3. **Provider recovery** — `PostgresPersistenceProvider.initialize()` succeeds after pool
   saturation resolves; `getConnectionInfo()` shows `"connected"`.
4. **Vector search backoff** — `PostgresVectorStorage.search()` returns results under saturation.
   Once the suite is enabled, the server must offer `pgvector`. If `pg_available_extensions`
   reports it missing, the case fails with a prerequisite error. If the query itself fails, the
   case propagates the database error and its SQLSTATE.

Tests 3 and 4 open a SINGLE consumer rather than racing many, so they are the two that depend on
the ceiling being fully consumed. Both call `assertSaturated()` first — one more connection must
be REFUSED — and log the denominator they achieved (`held 10/13, further connection refused
(code=53300)`). Read that line before trusting a pass: holding exactly
`poolSize` leaves free slots on the testcontainer target, so test 4 would fail its elapsed-time
guard while test 3 reported green having exercised no retry at all.

### Provisioning a Supabase Preview Branch

1. **Via the Supabase dashboard** — open your project, go to _Branches_, click _Create branch_,
   and select _Micro Compute_ as the compute size. The Micro Compute tier uses a Supavisor
   session-mode pool with `pool_size = 15` by default.

2. **Via the Supabase MCP tool** (if connected in your agent session):

   ```
   mcp__supabase__create_branch(name: "saturation-test")
   ```

   The branch inherits the project's compute tier. No API to override `pool_size` at branch
   creation time — the Micro Compute default of 15 is the intended target for these tests.

3. **Get the connection string** — in the dashboard, go to _Project Settings → Database → Connection
   string_ and select the **Session mode** (port 5432) pooler URL for your branch. It looks like:

   ```
   postgresql://postgres.PROJECT_REF:PASSWORD@aws-0-us-east-1.pooler.supabase.com:5432/postgres
   ```

### Running the Tests

Set the required environment variables and run:

```bash
export RUN_INTEGRATION_TESTS=1
export SUPABASE_INTEGRATION_BRANCH_URL="postgresql://postgres.xxx:PASSWORD@aws-0-us-east-1.pooler.supabase.com:5432/postgres"

# Optional: override if your branch has a non-default pool_size
# export SUPABASE_INTEGRATION_BRANCH_POOL_SIZE=15

bun test --preload ./tests/setup.ts --timeout=60000 \
  tests/integration/postgres-pool-saturation.supabase.integration.test.ts
```

When either env var is absent the file produces **zero tests and zero failures** — the gate is
the critical contract that keeps this file safe to include in a broad `bun test` run.

### Cost

| Resource               | Rate          | Estimate                                             |
| ---------------------- | ------------- | ---------------------------------------------------- |
| Supabase Micro Compute | $0.01344 / hr | ~$10 / mo (always-on branch)                         |
| Ephemeral CI branch    | $0.01344 / hr | Sub-dollar / mo for typical nightly or on-label runs |

An always-on saturation branch costs roughly $10/mo. For CI usage where the branch is created and
destroyed per run, the cost is negligible (a few cents per month at typical nightly cadence).
Delete the branch via the dashboard or `mcp__supabase__delete_branch` when no longer needed.

## Local Raw-Postgres Saturation Harness

`tests/integration/postgres-pool-saturation.testcontainer.integration.test.ts` provides the
**durable contract test** for the pool-saturation retry path: a single Postgres container
(`pgvector/pgvector:pg16`) started with `max_connections = 10`, managed by Testcontainers, with
the same `runSaturationSuite` helper as the Supabase harness driving the four acceptance tests against the
container's connection string. Tests 1-2 hold 8 long-lived clients and race 13 more against that
ceiling of 10; tests 3-4 hold 13 — establishing the 10 the server will give and discarding the
overflow — and then open a single consumer. Either way the demand placed on the server exceeds its
ceiling, which is what makes saturation guaranteed without the harness having to know that ceiling,
so a background worker taking a slot cannot change the outcome.

Holding 8 long-lived clients does not consume a ceiling of 10, so the harness is built so that
demand exceeds the ceiling rather than relying on a held count that happens to match it. Note that
`superuser_reserved_connections` is not a hazard for this harness — it reserves slots FOR
superusers, and the harness connects as `postgres`.

### Why this exists alongside the Supabase harness

The two harnesses exercise different branches of `isPgPoolExhaustionError`.

| Shape                               | Source                                     | End-to-end coverage                    |
| ----------------------------------- | ------------------------------------------ | -------------------------------------- |
| `SQLSTATE 53300`                    | Raw Postgres (any deployment)              | **THIS file** (durable)                |
| Session login limit                 | Supavisor (see the retry conditions above) | Supabase harness (version-dependent)   |
| `"sorry, too many clients already"` | PgBouncer                                  | Unit tests only (not in our prod path) |

The Supabase harness always has Supavisor in front, so it never produces the bare `53300` shape.
This harness is the only place we exercise that path against a real driver. It also stays valid
regardless of which managed Postgres host Minsky uses — `53300` is a stable Postgres protocol
error, not a vendor-specific message. If/when Minsky migrates off Supabase, the Supabase harness should be
retired or repointed at the new pooler; this file stays put.

### Requirements

- A reachable docker daemon (Testcontainers handles container lifecycle from inside the test).
- No external credentials, no per-run cost.

### Run

The dedicated script handles env vars and the longer timeout this test needs:

```bash
bun run test:integration:docker
```

Or manually:

```bash
RUN_INTEGRATION_TESTS=1 RUN_TESTCONTAINER_TESTS=1 \
  bun test --preload ./tests/setup.ts --timeout=180000 \
    tests/integration/postgres-pool-saturation.testcontainer.integration.test.ts
```

### Two-level gate

Unlike the Supabase harness wrapper (one env var), this test sits behind **two** env vars:
`RUN_INTEGRATION_TESTS=1` AND `RUN_TESTCONTAINER_TESTS=1`. Both must be set for the file to
register any tests; otherwise it produces zero tests and zero failures.

The second gate exists because container-based tests have stricter preconditions than other
integration tests — they need a Docker daemon, and first-time image pull can exceed the default
30s `test:integration` timeout by minutes. The dedicated `test:integration:docker` script uses
`--timeout=180000` to give bun:test enough headroom for the test bodies after container startup.
Sitting behind a second sentinel keeps the standard `bun run test:integration` script free of
this Docker requirement.

If both env vars are set but the Docker daemon is unreachable, container start throws with a
clear error rather than silently passing — silent passes on missing infra are a false-negative
class we explicitly avoid.

### Lifecycle

A top-level `await` starts the container and computes the connection string; the file then
registers a `describe` block whose `afterAll` stops the container. Container startup happens
outside Bun's per-test timeout. With the no-op wait strategy, Testcontainers'
`withStartupTimeout(120_000)` effectively bounds only the docker exec/socket calls — the wait
strategy itself returns immediately. The real readiness deadline is the **60-second SQL probe
loop** that runs after `start()` returns (described in the compatibility note below); that probe
is what guarantees we don't move on to test execution against a non-ready Postgres. The
`test:integration:docker` script uses `--timeout=180000` to give bun:test enough headroom for
the test bodies after startup. Testcontainers handles cleanup automatically and reaps orphaned
containers via Ryuk on next start if a previous run was killed mid-flight.

### Bun + Testcontainers compatibility note

The built-in port and log wait strategies have hung under Bun. The wrapper supplies a
no-op `WaitStrategy` and checks readiness itself after `start()` returns. It runs `SELECT 1`
with a 500 ms pause between attempts and a 60-second deadline.

If a Bun upgrade breaks the harness or Testcontainers stalls during startup, run the
same four tests with a known-good local Bun and the URL-based wrapper. This path binds
Postgres to loopback. The Testcontainers wrapper leaves the host address to
[Docker's bridge defaults](https://docs.docker.com/engine/network/drivers/bridge/#default-host-binding-address),
which can publish the database on all interfaces.

The suite imports `bun:test`, so it needs a working Bun. This example was verified with
Bun 1.5.0 at `$HOME/.bun/bin/bun`. Substitute the absolute path of your working copy if
it lives elsewhere. The inner command uses `process.execPath` to run that same copy even
when `bun` on `PATH` is broken or missing. Run from the repository root with Docker
running locally and `pgvector/pgvector:pg16` already cached.

```bash
"$HOME/.bun/bin/bun" -e '
import * as pg from "./scripts/lib/throwaway-postgres.ts";
const handle = pg.newHandle("saturation");
const run = args => pg.docker(args[0] === "create" ? [...args, "-c", "max_connections=10"] : args);
const { port } = await pg.startThrowawayPostgres(handle, "saturation", "postgres", run, {
  image: "pgvector/pgvector:pg16",
});
try {
  const file = "tests/integration/postgres-pool-saturation.supabase.integration.test.ts";
  await Bun.$`${process.execPath} test --preload ./tests/setup.ts --timeout=180000 ${file}`.env({
    ...Bun.env,
    RUN_INTEGRATION_TESTS: "1",
    SUPABASE_INTEGRATION_BRANCH_POOL_SIZE: "8",
    SUPABASE_INTEGRATION_BRANCH_URL: `postgres://postgres@127.0.0.1:${port}/postgres`,
  });
} finally {
  pg.removeThrowawayPostgres(handle);
}
'
```

The helper starts a disposable server on loopback and removes it when the test command
finishes. The output says `supabase-preview` because that is the wrapper's label. The URL
points to the local container, so expect four tests against raw Postgres (`53300`).

#### If no local Bun works

If `command -v bun` finds nothing, try `"$HOME/.bun/bin/bun" --version` or the
absolute path of another installed copy. If it runs, use that path in the example
above. Only a run reporting four passing tests establishes that the suite passed.

Without a working copy, check the local Docker engine and cached image first.
Use a local Docker context with no remote host override. Stop if either command fails.

```bash
docker version --format '{{.Server.Version}}'
docker image inspect --format '{{.Id}}' pgvector/pgvector:pg16
```

A server version confirms the engine answered. An image ID confirms the image is
cached. To check Postgres itself, start a fresh cluster inside a disposable container.
This command disables pulls and networking, publishes no ports and uses only a
private Unix socket. It needs no database URL or password.

```bash
(
  set -eu
  id=$(docker run -d --rm --pull=never --network=none \
    -e POSTGRES_HOST_AUTH_METHOD=trust pgvector/pgvector:pg16 \
    -c listen_addresses= -c max_connections=10)
  trap 'docker stop "$id"' EXIT
  docker exec "$id" sh -ec '
    for i in $(seq 1 60); do
      if [ "$(cat /proc/1/comm)" = postgres ] && pg_isready -q -U postgres; then
        exec psql -X -w -U postgres -d postgres -At -v ON_ERROR_STOP=1 \
          -c "SELECT 1" -c "SHOW max_connections"
      fi
      sleep 1
    done
    echo "Postgres did not become ready" >&2
    exit 1
  '
)
```

The loop waits for the final server to replace the image's startup process, then
checks socket readiness. Expect `1` and `10` on separate lines, followed by the
container ID when Docker stops it.
Those numbers confirm a SQL round trip and the configured connection limit.
A startup failure points to the fixture. If startup succeeds but the query fails,
check the socket and client errors.

**This runs zero saturation tests.** Both wrappers import the same `bun:test` suite.
The probe cannot establish concurrent retry success, absence of duplicate writes,
provider initialization under load or vector search after backoff. Run the four
tests with a working Bun once one is available.

The previously suggested Node fallback has no supported entry point. Both wrappers
depend on Bun's test runner, and the repository requires Bun for JavaScript and
TypeScript commands, including documentation examples. A supported Node route would
require both a change to that policy and a port of the suite.

### Choosing a harness

| Scenario                                                 | Harness                           |
| -------------------------------------------------------- | --------------------------------- |
| CI on every commit (no Supabase credentials)             | Local harness (Testcontainers)    |
| Authoritative production-shape verification              | Supabase harness (preview branch) |
| Catch raw-Postgres `53300` regressions                   | Local harness                     |
| Catch Supavisor `XX000` regressions                      | Supabase harness                  |
| Quick local iteration on the saturation tests themselves | Local harness (no provisioning)   |
| Verify against the actual production pooler              | Supabase harness                  |

Both harnesses share the same `runSaturationSuite` helper, so adding a new acceptance test
covers both backends with one change. Convergent results across both is the strongest signal
that the retry path behaves correctly.

<a id="migration-safety-unmerged-migration-guard-mt2277"></a>

## Migration Safety: Unmerged-Migration Guard

`minsky persistence migrate --execute` will **refuse to apply a pending migration to a live
database if that migration's `.sql` file is not present on `origin/main`**. The same check stops
the two processes that can migrate while they start: Minsky with `MINSKY_AUTO_MIGRATE` on, and the
Reviewer, which applies its own migrations (`services/reviewer/migrations/pg`) by default. The
Reviewer then exits, and a Minsky server does not connect to the database. Both write the reason to
their log, and the database stays as it was.

This prevents a known failure class: a feature-branch-only migration is applied to the live
database, the branch is then closed without merging, and the database and the repo diverge
(the applied migration has no record on `main`).

**Which databases are live.** Every database is live unless its own server says it is a
throwaway, whatever its address: a live database can run on `127.0.0.1` or behind a
port-forward, exactly like a test container. A server says so with the Postgres setting
`cluster_name=minsky-throwaway`, which can only be given when the server starts. If the setting
cannot be read, the database counts as live. The rule and the name are defined in
`packages/domain/src/persistence/live-database.ts`.

**Test databases.** Servers started through `scripts/lib/throwaway-postgres.ts` carry the mark
already. For your own disposable container, add it after the image name:

```bash
docker run -d -e POSTGRES_PASSWORD=test -p 127.0.0.1::5432 \
  pgvector/pgvector:pg17 -c cluster_name=minsky-throwaway
```

**What it checks.** For each pending migration (journal entries not yet in the ledger), the
guard verifies the `<tag>.sql` file resolves on `origin/main` (`git cat-file -e
origin/main:<path>`), in the Minsky checkout the migration files belong to, or else the one the
command was started in. If any pending migration is absent, nothing is applied and the message
lists the migrations and where the guard looked. It reads the checkout's own copy of
`origin/main`, so run `git fetch origin main` after a merge and before applying.

**When it cannot check.** The guard does **not** block, but says so and proceeds, in two cases:

- The migrations belong to no Minsky checkout. This is the normal case for an installed copy,
  including one used inside another project, and for a deployed image.
- `origin/main` does not resolve in the checkout (no remote, a differently-named remote, or not
  fetched). Run `git fetch origin main` to enable the check.

**Break-glass override.** Set `MINSKY_SKIP_UNMERGED_MIGRATION_CHECK=1` (or `true` / `yes`) to
bypass the guard when a migration is intentionally applied ahead of merge. The override is
audit-logged (env value + masked connection + timestamp). The command and a starting process both
write it to the error output (stderr), at a terminal too and at every log level:

```bash
MINSKY_SKIP_UNMERGED_MIGRATION_CHECK=1 minsky persistence migrate --execute
```

The override env-var name is registered in `HOOK_ONLY_ENV_VARS`
(`packages/domain/src/configuration/sources/environment.ts`) and exported as the
constant `UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV` so the guard, tests, and this doc cannot drift.

**Complement:** the immutable-migration _pre-commit_ guard blocks _editing_ an
already-applied migration file; this guard blocks _applying_ an unmerged one. Together they
close the migration-drift class.

<a id="migration-folder-resolution-bundle-aware-mt2369"></a>

## Migration Folder Resolution (bundle-aware)

`minsky persistence migrate` resolves its Postgres migrations folder via
`resolvePgMigrationsFolder()` in
`packages/domain/src/persistence/postgres-migration-operations.ts`. The resolver tries
candidates in order and returns the first one whose `meta/_journal.json` exists:

| #   | Candidate                                         | When it wins                                                                                                                                                                 |
| --- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a   | `import.meta.dir/../storage/migrations/pg`        | Source-tree (dev): this file is at `packages/domain/src/persistence/`, one level up is `src/storage/migrations/pg`                                                           |
| b-1 | `import.meta.dir/storage/migrations/pg`           | Primary bundled-dist probe: `import.meta.dir` is the directory containing `dist/minsky.js`; migrations are copied there as `dist/storage/migrations/pg`                      |
| b-2 | `dirname(process.argv[1])/storage/migrations/pg`  | Secondary bundled-dist probe: `process.argv[1]` is the invoked script path (e.g. `/usr/local/bin/minsky.js`); useful when `import.meta.dir` differs from the binary location |
| c   | `<cwd>/packages/domain/src/storage/migrations/pg` | Legacy fallback: preserves the original source-tree behaviour for `bun run src/cli.ts` from the repo root                                                                    |

**Why `process.argv[1]`, not `process.argv[0]` or `process.execPath`.**
`process.argv[0]` and `process.execPath` both point to the Bun runtime binary (e.g.
`/home/user/.bun/bin/bun`), which is NOT co-located with the migration assets.
`process.argv[1]` is the path of the invoked script (`dist/minsky.js`), which IS
co-located with the bundled migrations at `dist/storage/migrations/pg`. Using
`process.argv[0]` / `process.execPath` would produce a wrong path like
`/home/user/.bun/bin/storage/migrations/pg` and fail to find the migrations.

**Diagnostic output.** If none of the candidates contains `meta/_journal.json`, the
command throws with the full list of tried paths so the operator can diagnose the issue.

**Cold-start regression gate.** The `cold-start-migrate` check in
`.github/workflows/bundle-boot-smoke.yml`
validates this resolver end-to-end on every PR: it builds the bundle, runs
`minsky persistence migrate --execute` from a temp directory outside the repo, then asserts
via `psql` that the `tasks` table was created AND that a follow-up dry-run reports 0 pending
migrations. The same check then runs `scripts/verify-bootstrap-schema.ts`, which compares the
schema a new installation gets with the schema of a database that ran every migration. A successful run conclusively proves the bundled binary resolves its migrations
from an arbitrary working directory.

### Pending-migration detection (per-migration hash, not row count)

`persistence migrate` (both `--dry-run` and `--execute`) reports which local migrations
are **pending** — not yet recorded as applied — by comparing each local `.sql` file's
sha256 hash against the full set of hashes recorded in `drizzle.__drizzle_migrations`,
NOT by subtracting row counts (`fileCount - appliedCount`). A raw count comparison
silently reports 0 pending whenever the DB's applied-row count meets or exceeds the local
file count for any reason unrelated to a specific migration's apply state — a historical
ledger squash/consolidation, a duplicate or orphaned ledger row, an out-of-band insert —
while a genuinely-unapplied migration goes unreported. The per-migration hash comparison
is robust to any such count offset: a migration is pending iff its file's hash is absent
from the ledger, full stop.

`getPostgresMigrationsStatus` exposes this as `pendingCount` (a number) and `pendingTags`
(the specific migration tags, e.g. `["0060_slow_kang"]`); the dry-run plan additionally
carries `plan.pendingFiles` (the same set, as filenames with `.sql`). A missing or
unreadable migration file (partial checkout, in-flight rename, permissions issue) is
never silently dropped. A dry run reports it as pending and logs a warning. `--execute`
stops with an error before it applies anything.

**The pending list is informational, not a guaranteed preview of what `migrate()` will
apply.** drizzle-orm's own `migrate()` does not decide what to run by hash-set
membership — it applies by a single-row **timestamp high-water-mark** (the latest
`created_at` already in the ledger vs. each journal entry's `when`). When the ledger has
an anomaly (a duplicate/orphaned row, an out-of-band insert, migrations recorded out of
`when`-order), the hash-missing set this tool reports and the set drizzle's own
high-water-mark check will actually apply can diverge — a migration this list names may
be silently skipped by drizzle (permanently shadowed), or the reverse. Every CLI listing
of pending migrations is labeled accordingly; treat it as "these files' hashes are not
recorded as applied," not as an exact forecast of `migrate()`'s next run.

## Cockpit daemon: unhandled-rejection dispositions

When a DB-layer error reaches the cockpit daemon's `unhandledRejection` handler, the
daemon degrades gracefully or survives in place instead of crashing.

### The three dispositions

`classifyUnhandledRejection(reason)` returns one of three, over **two distinct code
spaces** — conflating them is an easy mistake, so the docblock names which is which:

| Disposition | What reaches it                                                                                                                                                                                                                                                                                                     | Response                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `degrade`   | postgres-js **client-side** codes (`ECIRCUITBREAKER`, `EDBHANDLEREXITED`, `CONNECTION_CLOSED`, `CONNECTION_DESTROYED`), `PersistenceInitTimeoutError`, and **server-side** SQLSTATEs whose connection or server is unusable — class `08` (Connection Exception), `53` (Insufficient Resources), and `57P01`–`57P04` | steps 1–3 below                                                            |
| `survive`   | server-side SQLSTATEs where one STATEMENT failed on a healthy connection — `57014` query_canceled, `57P05` idle_session_timeout, and class `40` (Transaction Rollback)                                                                                                                                              | log via the rate-limited survived-error logger; **no state change at all** |
| `exit`      | anything else, including class `42` (Syntax Error or Access Rule Violation) — a malformed query is our bug                                                                                                                                                                                                          | `cleanupSync()` + `process.exit(1)`                                        |

Server-side codes are matched by SQLSTATE **class**, not by an enumerated list, so a
sibling code is covered without another incident. Class names are PostgreSQL's own
([Appendix A, Error Codes](https://www.postgresql.org/docs/current/errcodes-appendix.html)).
The assignment principle for a member named nowhere above: _is the connection unusable,
or did just this statement fail?_

### What happens on a `degrade`

1. `markDbDegraded()` resets the shared-persistence singleton so the next
   `getSharedPersistenceService()` call retries from scratch, and bumps the
   persistence epoch every cached consumer keys on.
2. `startDbRetryBackoff()` starts a background loop that retries
   `getSharedPersistenceService()` every 30 s (default;
   `DEFAULT_DB_RETRY_INTERVAL_MS`). On success the loop cancels its pending timer
   and stops — no further retries.
3. The `/api/health` endpoint returns `db: "degraded"` until the retry succeeds,
   at which point it returns `db: "ok"`.

A `survive` does **none** of that, deliberately: a cancelled statement leaves the pool
working, so tearing it down would invalidate every epoch-keyed cache and publish
`db: "degraded"` for a database that is fine.

The daemon **does not call `process.exit(1)`** for a condition at the database. Only
errors that are not classified as DB conditions (programming errors, unrelated library
bugs, etc.) still trigger the exit path.

### Why this matters

A handler that called `process.exit(1)` for all unhandled rejections,
including DB circuit-breaker events, combined with `KeepAlive` in the launchd plist,
produces a restart storm (one such incident reached 49,650 restarts): the daemon crashes on every circuit-breaker
trip, launchd restarts it immediately (ThrottleInterval: 5), the new process
re-triggers the circuit breaker, and the loop continues until launchd's throttle
threshold is hit (~9 s later).

### Configuration

| Name                                         | Default   | Description                                                 |
| -------------------------------------------- | --------- | ----------------------------------------------------------- |
| `DEFAULT_DB_RETRY_INTERVAL_MS`               | 30,000 ms | Gap between DB reconnect attempts                           |
| `MINSKY_COCKPIT_PERSISTENCE_INIT_TIMEOUT_MS` | 30,000 ms | Deadline for each `PersistenceService.initialize()` attempt |

### Observability

- `WARN [shared-persistence] DB retry failed (...); next attempt in 30000ms` — each failed retry
- `INFO [shared-persistence] DB reconnected successfully via retry backoff` — on success
- `GET /api/health` returns `{ "db": "degraded" }` while retrying, `{ "db": "ok" }` after

### Related files

| File                                    | Role                                                                                  |
| --------------------------------------- | ------------------------------------------------------------------------------------- |
| `src/cockpit/shared-persistence.ts`     | `startDbRetryBackoff`, `markDbDegraded`, `getDbStatus`, `PersistenceInitTimeoutError` |
| `src/commands/cockpit/start-command.ts` | `classifyUnhandledRejection`, `createUnhandledRejectionHandler`                       |
| `src/cockpit/server.ts`                 | `/api/health` endpoint (`db: getDbStatus()`)                                          |

## Boot-time init failure: re-initialization on use

Applies to every process built on the DI container — the MCP server and the CLI.
(The cockpit daemon has its own singleton and its own recovery path, documented above; this section is not about that one.)

### What happens when initialization fails at boot

`createDomainContainer()`'s persistence factory is boot-tolerant: when a Postgres connection IS
configured but `initialize()` fails — an unreachable host, bad credentials, a migration error — it
returns `UnconfiguredPersistenceProvider` instead of throwing, so the process still starts and
`/health`, `config_*`, and `persistence_check` keep answering.

That substitute is **enrolled for re-initialization**. On a later `container.get("persistence")`
the container re-runs the factory in the background; if it succeeds, the real provider replaces the
substitute AND every service registered after it is rebuilt, because services capture the provider
at their own construction time and would otherwise keep serving the degraded one. No process
restart or `/mcp` reconnect is required.

Without the retry, a transient failure at boot — for example a ~20-second
DNS blip — would leave the process degraded for its entire lifetime. Per ADR-035, that is the class the
rule "a composition root must not register a substitute value for a failed initialization without
also registering the retry" exists to close.

### Retry schedule

| Property              | Value                                        |
| --------------------- | -------------------------------------------- |
| Trigger               | a `get()` of the affected key                |
| Minimum interval      | 10 s (`RETRY_MIN_INTERVAL_MS`)               |
| Backoff               | doubles per failed attempt, reset on success |
| Ceiling               | 20 s (`RETRY_MAX_INTERVAL_MS`)               |
| Concurrency           | at most one attempt in flight per key        |
| During `initialize()` | suppressed                                   |

Attempts are usage-gated, so there is no fixed attempt cap: a process that stops calling stops
retrying. The 10 s floor is what prevents a busy process from re-attempting once per call.

`PersistenceService.getProviderWithRetry` runs a second gate on the same schedule (with ±20%
jitter), and the persistence key passes through both. How long a process that booted without its
database takes to serve it again has two parts:

- **Backoff delay** — how long the gates hold off a new attempt after the database is back.
  `packages/domain/src/composition/persistence-recovery-bound.test.ts` measures this through the
  real container and `PersistenceService`: at most 20 s, including after an outage long enough for
  both gates to reach the ceiling. It assumes one DB-backed call per second and an initialization
  that completes as soon as it is attempted.
- **Initialization time** — the attempt itself: connecting, plus running migrations when
  `MINSKY_AUTO_MIGRATE` is opted in. This adds to the delay above.

End to end, `bun scripts/verify-persistence-reboot-recovery.ts --daemon` (against a database you
name explicitly) measures a real daemon whose database port is closed at boot and opened later,
timed to the first `memory_search` call that succeeds; that was about 15 s after the port opened. Retries are driven by calls, so a process that
receives none does not retry, and the call that arrives just after the gate opens may still be
served the degraded provider.

This is a **cross-call re-initialization** and is distinct from `withPgPoolRetry` (the
3-attempt / 150 ms / 2 s-cap schedule documented above), which is a **within-call** retry for pool
saturation on an already-initialized client. They compose: a re-init attempt runs a full
`PersistenceService.initialize()`, which uses `withPgPoolRetry` internally.

### Telling a stuck process from a live outage

Both `persistence_check` and the persistence block of `/health` report the last re-init attempt:

- **No attempt recorded** — nothing has been retried since boot. `persistence_check` says
  "No re-initialization has been attempted since boot"; `assessPersistenceHealth` omits
  `lastAttemptAt`.
- **An attempt recorded** — the provider is retrying and the database is still unreachable.
  Both surfaces name the attempt timestamp and its error, and `persistence_check` says explicitly
  that no restart is needed.

The distinction is the point: the first state calls for a restart, the second for fixing the
database, so the two must not produce identical output.

### Verifying it

`bun scripts/verify-persistence-self-heal.ts` drives the whole arc against a real Postgres —
initialization failing with `getaddrinfo ENOTFOUND`, then recovering on a later use with no
restart, the dependent service rebuilt, and the rate limit holding. It skips with exit 0 when no
database is reachable; point it at one with `INTEGRATION_POSTGRES_URL`.

### Related files

| File                                                       | Role                                                |
| ---------------------------------------------------------- | --------------------------------------------------- |
| `packages/domain/src/composition/container.ts`             | enrollment, backoff, dependent rebuild              |
| `packages/domain/src/composition/domain.ts`                | the persistence factory that returns the substitute |
| `packages/domain/src/persistence/unconfigured-provider.ts` | `DegradedSubstitute` marker + attempt bookkeeping   |
| `packages/domain/src/persistence/health.ts`                | `lastAttemptAt` on the liveness surface             |
| `packages/domain/src/persistence/validation-operations.ts` | `persistence_check`'s retry-state report            |

## Private local CLI database selection

During a local database migration, a standalone `minsky` command or a database-backed hook can
inherit a service role or reach the previous endpoint. A user can opt in, for their own account
only, with a private selection file at `~/.local/state/minsky/local-cli.json` (mode 0600, owned by
the user, not a symlink). It holds references only, never credentials.

Route to the `minsky_cli` role over verified loopback TLS:

```json
{
  "version": 1,
  "mode": "cli",
  "port": 5433,
  "database": "minsky",
  "tlsDir": "/abs/private/dir",
  "passwordFile": "/abs/private/password"
}
```

Give schema migrations their own login, which owns the tables, by adding one entry to
the same file:

```json
"migrate": { "tlsDir": "/abs/private/migrate", "passwordFile": "/abs/private/migrate/pass" }
```

Refuse every connection, also to an address in the environment (maintenance hold):

```json
{ "version": 1, "mode": "hold" }
```

Behavior:

- Resolved at the CLI entry and the hook database bootstrap, before configuration loads. Every
  other program, such as a script in `scripts/`, resolves it when it loads its configuration. A hold,
  a malformed file, a wrong role or host, missing key material, or loose modes fail
  before any database socket is opened. Hooks report this through their existing `ok: false`
  failure path. The TLS handshake verifies the certificate chain and server identity.
- The host must be `127.0.0.1`, the role `minsky_cli`, the port not 6543, and every path
  absolute and normalized. `tlsDir` (mode 0700) must contain `ca.crt`, `tls.crt` and `tls.key`,
  and those files and the password file must be owned by you with no group or other access. The
  password file holds one line with at most one trailing newline. Use canonical paths without
  symlinks. Parent directories must belong to you or root and exclude group and other writes,
  except for root-owned sticky directories such as `/private/tmp`.
- An address in the environment that names another database wins over the selection, so a
  command with a test address reaches the test database. The address variables are
  `MINSKY_PERSISTENCE_POSTGRES_URL`, `MINSKY_PERSISTENCE_POSTGRES_CONNECTION_STRING` and
  `MINSKY_POSTGRES_URL`. The command stops when two of them name different databases, when one
  cannot be read, or when only the LISTEN address (`MINSKY_POSTGRES_SESSION_URL`) names another
  database.
- An address of the selected database is a login inherited from a Minsky service. It is removed,
  and `minsky_cli` is used. A script keeps such a login when it is complete, with its certificate
  directory, because the Reviewer's starter and the capacity jobs hand it on. `DATABASE_URL`, `MINSKY_SESSIONDB_*` and other names that the command
  line does not read are removed too. The backend is set to postgres, the LISTEN connection
  follows the same route, and auto-migration is turned off. Unrelated tuning such as connect
  timeouts is kept.
- An unreadable path (any error other than "does not exist") is an error, not "no selection".
  A relative or non-POSIX `HOME` means no selection.
- A hook whose configuration was already initialized by something else fails closed when a
  selection exists, because env changes cannot reach a route already loaded.
- No selection file means no change in behavior. Native service starts (`mcp start`,
  `ops start`, `cockpit start`, optionally after `--non-interactive`), Reviewer and remote
  installations are never rerouted. Flags such as `--local-daemon` on any other command do not
  make it a service, and a hook never takes a service bypass.
- `persistence migrate`, from the command line and through the Minsky server, and
  `bun services/reviewer/scripts/migrate.ts` connect as `minsky_migrate` when their target is the
  selected host, port and database. Every other login is refused when it changes a table. For
  another target, and for a dry run, the configured login is used.
  The Reviewer's script, and `reconcile-schema.ts` beside it, count every variable that names a
  database, `MINSKY_SESSIONDB_POSTGRES_URL` included. They stop when two of them name different
  databases or one is not a complete address (`postgres://host:port/database`, without a
  `?database=` that names another one). When none of them is set, any other variable that holds
  the address of another database stops the migration too, for example `DATABASE_URL`. Name the
  database in `MINSKY_PERSISTENCE_POSTGRES_URL` or unset the other variable.
  `persistence migrate` checks these variables too. Each of the three programs gets the login of
  `minsky_migrate` only while no database variable and no variable for the LISTEN connection names
  another database than the selection, even if the target itself is right. The error names the
  variable to unset.
- Only the TLS client receives the password. Configuration shows a passwordless URL.
  The CLI does not export the selected
  connection string to children. A child running as the same user can still read the files.

`bun scripts/select-local-database.ts` writes this file and the tray's
`local-service-database.json` from the folder of logins that the install command makes. `hold`,
`use --clients <folder>` and `restore` show what they would do, and do it with `--execute`.
`restore` puts back both files as they were before the first change.

Limits: this does not block older code, other clients, or direct PostgreSQL tools. During a
switch the old database has to refuse them itself: by staying stopped, or with
`ALTER DATABASE minsky ALLOW_CONNECTIONS false`, which also binds the superuser, followed by
ending the open connections.

The logins and their rights are in [logins.sql](../deploy/minikube/logins.sql). Run
`bun scripts/verify-database-logins.ts` to check them, and the migration login, against a
throwaway container. `bun scripts/verify-programs-on-own-logins.ts` starts all programs together,
each with its own login, and then simulates the switch. A test in CI,
`scripts/lib/login-rights.test.ts`, fails when a program's code uses a table in a way that its
login may not.

Run `bun scripts/verify-local-cli-routing.ts` to check the source CLI, bundle and hook with synthetic loopback endpoints.
