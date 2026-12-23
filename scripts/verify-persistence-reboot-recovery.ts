#!/usr/bin/env bun
/**
 * mt#5324: verify that a process which booted while its database port was
 * CLOSED starts serving the database again, without a restart, after the port
 * opens, including after an outage long enough for both backoff gates to reach
 * their cap.
 *
 * This is the 2026-12-17 reboot case: Docker Desktop did not start, so the
 * database port refused connections at boot. `scripts/verify-persistence-self-heal.ts`
 * covers a different case (an unresolvable host, and a fresh `PersistenceService`
 * per attempt, so only the container's gate is exercised). Here one
 * `PersistenceService` is shared across attempts and retried through
 * `getProviderWithRetry`, as `composition/domain.ts` does, so BOTH gates are in
 * play.
 *
 * The closed-then-open port is a local TCP forwarder: nothing listens on it at
 * boot (connection refused, as with a stopped container), then it starts
 * forwarding to the target database.
 *
 * TARGET DATABASE — must be named explicitly; the script never picks one up
 * from the environment it happens to run in:
 *   INTEGRATION_POSTGRES_URL=<url>   the database to forward to, or
 *   --use-configured-database        Minsky's own configured connection.
 * `MINSKY_AUTO_MIGRATE` is removed from this process and from the daemon it
 * starts, so no run applies migrations. In `--daemon` mode the target still
 * receives a daemon's ordinary traffic (reads, and whatever background work a
 * daemon does), so name a database you are willing to point a daemon at. The
 * URL is never printed; only a masked form is.
 *
 * Other env:
 *   OUTAGE_SECONDS   how long the port stays closed (default 75).
 *
 * Skips with exit 0 when no target is named or it is unreachable. Exits 1 on a
 * failed check, after stopping everything it started.
 *
 *   bun scripts/verify-persistence-reboot-recovery.ts            # container + service in-process
 *   bun scripts/verify-persistence-reboot-recovery.ts --daemon   # a real `mcp start --http` daemon
 */
import "reflect-metadata";
import { createIsolatedServices, MINSKY_CLI } from "../src/utils/test-utils/isolated-services";
import type { Socket, TCPSocketListener } from "bun";
import { sleep } from "@minsky/shared/sleep";
import { safeTruncate } from "../src/utils/safe-truncate";
import { TsyringeContainer } from "@minsky/domain/composition/container";
import { PersistenceService } from "@minsky/domain/persistence/service";
import { UnconfiguredPersistenceProvider } from "@minsky/domain/persistence/unconfigured-provider";
import { assessPersistenceHealth } from "@minsky/domain/persistence/health";
import { maskConnectionString } from "@minsky/domain/persistence/connection-string";
import type { PersistenceProvider } from "@minsky/domain/persistence/types";
import { writeDiscoveryRecord } from "../src/mcp/daemon/local-daemon";

const RECOVERY_BOUND_MS = 60_000;
const OUTAGE_MS = Number(process.env.OUTAGE_SECONDS ?? "75") * 1_000;
const CALL_INTERVAL_MS = 1_000;
const AUTO_MIGRATE_VAR = "MINSKY_AUTO_MIGRATE";
const CONFIGURED_WORDING = "Postgres IS configured";
/** Reads the database and nothing else. The memory commands also need a key for a paid provider. */
const DATABASE_TOOL = "asks_list";

/** A failed check. Thrown, not exited on, so every `finally` below still runs. */
class CheckFailed extends Error {}

function fail(message: string): never {
  throw new CheckFailed(message);
}

async function resolveUpstream(): Promise<string | null> {
  if (process.env.INTEGRATION_POSTGRES_URL) return process.env.INTEGRATION_POSTGRES_URL;
  if (!process.argv.includes("--use-configured-database")) return null;
  const { getConfiguration, initializeConfiguration, CustomConfigFactory } = await import(
    "@minsky/domain/configuration"
  );
  await initializeConfiguration(new CustomConfigFactory(), { workingDirectory: process.cwd() });
  const { buildPersistenceConfigFrom } = await import("@minsky/domain/persistence/service");
  return buildPersistenceConfigFrom(getConfiguration()).postgres?.connectionString ?? null;
}

async function reachable(dsn: string): Promise<boolean> {
  const postgresModule = await import("postgres").catch(() => null);
  if (postgresModule === null) return false;
  const sql = postgresModule.default(dsn, { max: 1, connect_timeout: 5, onnotice: () => {} });
  try {
    await sql`select 1`;
    return true;
  } catch {
    // intentional-swallow: an unreachable target is reported as a SKIP by the caller.
    return false;
  } finally {
    await sql.end({ timeout: 5 }).catch(() => undefined);
  }
}

/** A free local port, found by binding to port 0 and releasing it. */
function freePort(): number {
  const probe = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const port = probe.port;
  probe.stop(true);
  return port;
}

interface ProxyData {
  upstream?: Socket<undefined>;
  pending: Uint8Array[];
}

/**
 * Forward 127.0.0.1:`port` to `upstreamHost`:`upstreamPort`. Writes are not
 * backpressure-aware; Postgres handshakes and the small queries this script
 * causes are far below a socket buffer.
 */
function startForwarder(
  port: number,
  upstreamHost: string,
  upstreamPort: number
): TCPSocketListener<ProxyData> {
  return Bun.listen<ProxyData>({
    hostname: "127.0.0.1",
    port,
    socket: {
      async open(client) {
        client.data = { pending: [] };
        try {
          const upstream = await Bun.connect({
            hostname: upstreamHost,
            port: upstreamPort,
            socket: {
              data(_s, chunk) {
                client.write(chunk);
              },
              close() {
                client.end();
              },
              error() {
                client.end();
              },
            },
          });
          client.data.upstream = upstream;
          for (const chunk of client.data.pending) upstream.write(chunk);
          client.data.pending = [];
        } catch {
          // intentional-swallow: closing the client is how a refused upstream is reported.
          client.end();
        }
      },
      data(client, chunk) {
        if (client.data.upstream) client.data.upstream.write(chunk);
        else client.data.pending.push(new Uint8Array(chunk));
      },
      close(client) {
        client.data.upstream?.end();
      },
      error(client) {
        client.data.upstream?.end();
      },
    },
  });
}

interface Target {
  proxiedDsn: string;
  port: number;
  upstreamHost: string;
  upstreamPort: number;
}

function providerOf(c: TsyringeContainer): PersistenceProvider {
  return c.get("persistence" as never) as PersistenceProvider;
}

async function runInProcessMode(target: Target): Promise<void> {
  // The service loads its connection the production way: from configuration,
  // where MINSKY_PERSISTENCE_POSTGRES_URL takes precedence.
  process.env.MINSKY_PERSISTENCE_POSTGRES_URL = target.proxiedDsn;
  const { initializeConfiguration, CustomConfigFactory } = await import(
    "@minsky/domain/configuration"
  );
  await initializeConfiguration(new CustomConfigFactory(), { workingDirectory: process.cwd() });
  // Registered as composition/domain.ts registers it: ONE shared service,
  // getProviderWithRetry() on every resolution, a failure converted into a
  // configured-but-unavailable substitute.
  const service = new PersistenceService();
  const container = new TsyringeContainer();
  container.register(
    "persistence" as never,
    (async () => {
      try {
        return await service.getProviderWithRetry();
      } catch (err) {
        return new UnconfiguredPersistenceProvider(
          err instanceof Error ? err.message : String(err),
          true
        );
      }
    }) as never
  );

  let forwarder: TCPSocketListener<ProxyData> | null = null;
  try {
    await container.initialize();
    const bootProvider = providerOf(container);
    if (!(bootProvider instanceof UnconfiguredPersistenceProvider)) {
      fail(`expected a degraded substitute at boot, got ${bootProvider.constructor.name}`);
    }
    const bootHealth = assessPersistenceHealth(bootProvider);
    if (bootHealth.mode !== "unavailable") {
      fail(`expected mode "unavailable", got "${bootHealth.mode}"`);
    }
    const bootError = await bootProvider.getDatabaseConnection().then(
      () => fail("a degraded provider returned a connection"),
      (err: unknown) => (err instanceof Error ? err.message : String(err))
    );
    if (!bootError.includes(CONFIGURED_WORDING) || bootError.includes("connectionString")) {
      fail(`degraded-provider error does not report a configured-but-unreachable database`);
    }
    if (!bootError.includes(`127.0.0.1:${target.port}`)) {
      fail(
        "the boot failure is not against the forwarded port; configuration did not take the target"
      );
    }
    console.log(`boot        : degraded, health mode=${bootHealth.mode}`);
    console.log(`              method error: ${safeTruncate(bootError, 140, "head")}`);

    // Keep calling through the outage, the way a daemon serving tool calls would.
    const outageEnd = Date.now() + OUTAGE_MS;
    while (Date.now() < outageEnd) {
      if (providerOf(container).getCapabilities().sql) {
        fail("recovered while the port was still closed");
      }
      await sleep(CALL_INTERVAL_MS);
    }
    forwarder = startForwarder(target.port, target.upstreamHost, target.upstreamPort);
    const upAt = Date.now();
    console.log(`outage      : port held closed for ${OUTAGE_MS / 1_000}s; port now open`);

    let recoveredAfterMs: number | null = null;
    while (Date.now() - upAt <= RECOVERY_BOUND_MS + 30_000) {
      if (providerOf(container).getCapabilities().sql) {
        recoveredAfterMs = Date.now() - upAt;
        break;
      }
      await sleep(CALL_INTERVAL_MS);
    }
    if (recoveredAfterMs === null) fail("did not recover within 90s of the port opening");

    const healed = providerOf(container);
    if (!healed.getRawSqlConnection) fail("the recovered provider exposes no raw SQL connection");
    const raw = (await healed.getRawSqlConnection()) as (
      strings: TemplateStringsArray
    ) => Promise<Array<{ ok: number }>>;
    const rows = await raw`select 1 as ok`;
    console.log(
      `recovered   : ${(recoveredAfterMs / 1_000).toFixed(1)}s after the port opened, ` +
        `health mode=${assessPersistenceHealth(healed).mode}, select 1 -> ${rows[0]?.ok}`
    );
    if (recoveredAfterMs > RECOVERY_BOUND_MS) {
      fail(`recovery took ${recoveredAfterMs}ms, over the ${RECOVERY_BOUND_MS}ms bound`);
    }
    console.log(`\nPASS: recovered within ${RECOVERY_BOUND_MS / 1_000}s with no restart`);
  } finally {
    await service.close().catch(() => undefined);
    forwarder?.stop(true);
  }
}

// --- Daemon mode (--daemon) -------------------------------------------------
// The same closed-then-open port, behind a real `mcp start --http` daemon:
// what an operator sees through `minsky mcp status` and through tool calls.

interface HealthBody {
  ready?: boolean;
  db?: string;
  persistence?: { mode?: string; reason?: string };
}

async function readHealth(base: string): Promise<HealthBody | null> {
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5_000) });
    return (await res.json()) as HealthBody;
  } catch {
    // intentional-swallow: a daemon still booting has no /health yet.
    return null;
  }
}

interface StatusReading {
  state: string | null;
  db: string | null;
  raw: string;
}

/**
 * Run `minsky mcp status` (the command `mcp_status` exposes) against a state
 * directory whose discovery record names the daemon this script started, and
 * read its `state:` and `db:` lines.
 */
async function readMcpStatus(place: { cwd: string; env: Record<string, string> }) {
  const proc = Bun.spawn(["bun", MINSKY_CLI, "mcp", "status"], {
    ...place,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  const raw = `${out}${err}`;
  const field = (name: string): string | null =>
    raw.match(new RegExp(`^${name}:\\s*(\\S+)`, "m"))?.[1] ?? null;
  return { state: field("state"), db: field("db"), raw } satisfies StatusReading;
}

async function callToolText(
  base: string,
  token: string,
  name: string,
  args: Record<string, unknown>
): Promise<{ isError: boolean; text: string }> {
  const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  const client = new Client({ name: "verify-reboot-recovery", version: "0.0.0-verify" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  try {
    const result = (await client.callTool({ name, arguments: args })) as {
      content?: Array<{ type: string; text?: string }>;
      isError?: boolean;
    };
    const text = result.content?.find((c) => c.type === "text")?.text ?? "";
    return { isError: result.isError === true, text };
  } catch (err) {
    // The daemon reports a failed tool as a JSON-RPC error, which the client
    // throws; its message is the text the caller would have seen.
    return { isError: true, text: err instanceof Error ? err.message : String(err) };
  } finally {
    await client.close().catch(() => undefined);
  }
}

function brief(text: string, max = 140): string {
  return safeTruncate(text.replace(/\s+/g, " "), max, "head");
}

async function runDaemonMode(target: Target): Promise<void> {
  const httpPort = freePort();
  const base = `http://127.0.0.1:${httpPort}`;
  const token = crypto.randomUUID();
  // Both the daemon and the status reader use this directory, so nothing the
  // test daemon writes at startup (discovery, daemon state) lands in the
  // operator's real state directory.
  const services = createIsolatedServices();
  const stateDir = services.stateDir();
  const place = services.place({
    MINSKY_PERSISTENCE_BACKEND: "postgres",
    MINSKY_PERSISTENCE_POSTGRES_URL: target.proxiedDsn,
    MINSKY_MCP_AUTH_TOKEN: token,
  });
  // `forge_ci_run_list` looks for a GitHub remote before it asks the database.
  services.makeProject();
  Bun.spawnSync(
    ["git", "remote", "add", "origin", "https://github.com/made-up/project.git"],
    place
  );

  let daemon: ReturnType<typeof Bun.spawn> | null = null;
  let forwarder: TCPSocketListener<ProxyData> | null = null;
  try {
    daemon = Bun.spawn(
      ["bun", MINSKY_CLI, "mcp", "start", "--http", "--host=127.0.0.1", `--port=${httpPort}`],
      { ...place, stdout: "ignore", stderr: "ignore" }
    );
    writeDiscoveryRecord(
      { host: "127.0.0.1", port: httpPort, pid: daemon.pid, startedAt: new Date().toISOString() },
      { env: { MINSKY_STATE_DIR: stateDir } }
    );

    let boot: HealthBody | null = null;
    const bootDeadline = Date.now() + 60_000;
    while (Date.now() < bootDeadline && boot === null) {
      await sleep(500);
      boot = await readHealth(base);
    }
    if (boot === null) fail("daemon did not answer /health within 60s of starting");

    const degradedStatus = await readMcpStatus(place);
    // `db` is published only once the readiness probe runs, which it does only
    // in connected mode, so while degraded the status output has no `db:` line.
    if (degradedStatus.state !== "not-ready" || degradedStatus.db !== null) {
      fail(
        `mcp status while degraded: expected state=not-ready and no db line, got ${brief(degradedStatus.raw, 400)}`
      );
    }
    console.log(`mcp status  : state=${degradedStatus.state}, no db line (degraded)`);

    for (const [name, args] of [
      [DATABASE_TOOL, {}],
      ["forge_ci_run_list", {}],
    ] as const) {
      const r = await callToolText(base, token, name, args);
      if (!r.isError || !r.text.includes(CONFIGURED_WORDING)) {
        fail(`${name} did not report a configured-but-unreachable database: ${brief(r.text, 300)}`);
      }
      if (/Persistence is not configured|Set persistence\.postgres/.test(r.text)) {
        fail(
          `${name} reported "not configured" while the database is configured: ${brief(r.text, 300)}`
        );
      }
      console.log(`degraded    : ${name} isError=${r.isError}: ${brief(r.text)}`);
    }

    // Keep DB-backed calls arriving through the outage; they are the traffic
    // the retry needs.
    const outageEnd = Date.now() + OUTAGE_MS;
    while (Date.now() < outageEnd) {
      const r = await callToolText(base, token, DATABASE_TOOL, {});
      if (!r.isError) fail(`${DATABASE_TOOL} succeeded while the port was still closed`);
      await sleep(CALL_INTERVAL_MS);
    }
    forwarder = startForwarder(target.port, target.upstreamHost, target.upstreamPort);
    const upAt = Date.now();
    console.log(`outage      : port held closed for ${OUTAGE_MS / 1_000}s; port now open`);

    // The bound is timed to the first DB-backed tool call that succeeds.
    let servedAfterMs: number | null = null;
    let lastError = "";
    while (Date.now() - upAt <= RECOVERY_BOUND_MS + 30_000) {
      const r = await callToolText(base, token, DATABASE_TOOL, {});
      if (!r.isError) {
        servedAfterMs = Date.now() - upAt;
        break;
      }
      lastError = r.text;
      await sleep(CALL_INTERVAL_MS);
    }
    if (servedAfterMs === null) {
      fail(
        `${DATABASE_TOOL} never succeeded after the port opened; last error ${brief(lastError, 300)}`
      );
    }
    if (daemon.exitCode !== null) fail(`the daemon exited (code ${daemon.exitCode})`);
    console.log(
      `recovered   : ${DATABASE_TOOL} succeeded ${(servedAfterMs / 1_000).toFixed(1)}s after the port opened (same pid ${daemon.pid})`
    );

    const healedStatus = await readMcpStatus(place);
    if (healedStatus.state !== "running" || healedStatus.db !== "ok") {
      fail(
        `mcp status after recovery: expected state=running db=ok, got ${brief(healedStatus.raw, 400)}`
      );
    }
    console.log(`mcp status  : state=${healedStatus.state} db=${healedStatus.db} (recovered)`);

    if (servedAfterMs > RECOVERY_BOUND_MS) {
      fail(`recovery took ${servedAfterMs}ms, over the ${RECOVERY_BOUND_MS}ms bound`);
    }
    console.log(`\nPASS: daemon recovered within ${RECOVERY_BOUND_MS / 1_000}s with no restart`);
  } finally {
    if (daemon) {
      daemon.kill();
      await daemon.exited;
    }
    forwarder?.stop(true);
    services.removeFolder();
  }
}

async function main(): Promise<number> {
  delete process.env[AUTO_MIGRATE_VAR];
  const upstreamDsn = await resolveUpstream();
  if (!upstreamDsn) {
    console.log(
      "SKIP: no target database named (set INTEGRATION_POSTGRES_URL, or pass --use-configured-database)"
    );
    return 0;
  }
  if (!(await reachable(upstreamDsn))) {
    console.log(`SKIP: target database ${maskConnectionString(upstreamDsn)} is not reachable`);
    return 0;
  }
  const upstreamUrl = new URL(upstreamDsn);
  const port = freePort();
  const proxiedUrl = new URL(upstreamDsn);
  proxiedUrl.hostname = "127.0.0.1";
  proxiedUrl.port = String(port);
  const target: Target = {
    proxiedDsn: proxiedUrl.toString(),
    port,
    upstreamHost: upstreamUrl.hostname,
    upstreamPort: Number(upstreamUrl.port || "5432"),
  };
  console.log(`upstream    : ${maskConnectionString(upstreamDsn)}`);
  console.log(`forwarded   : 127.0.0.1:${port} (closed until the outage ends)`);

  try {
    if (process.argv.includes("--daemon")) await runDaemonMode(target);
    else await runInProcessMode(target);
    return 0;
  } catch (err) {
    if (err instanceof CheckFailed) {
      console.error(`FAIL: ${err.message}`);
      return 1;
    }
    throw err;
  }
}

process.exit(await main());
