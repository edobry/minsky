#!/usr/bin/env bun
/**
 * mt#5324: verify that a process which booted while its database port was
 * CLOSED starts serving the database again, without a restart, within one
 * minute of the port opening, after an outage long enough for both backoff
 * gates to reach their cap.
 *
 * This is the 2026-12-17 reboot case: Docker Desktop did not start, so the
 * database port refused connections at boot. `scripts/verify-persistence-self-heal.ts`
 * covers a different case (an unresolvable host, and a fresh `PersistenceService`
 * per attempt, so only the container's gate is exercised). Here one
 * `PersistenceService` is shared across attempts and retried through
 * `getProviderWithRetry`, exactly as `composition/domain.ts` does, so BOTH gates
 * are in play.
 *
 * The closed-then-open port is a local TCP forwarder: nothing listens on it at
 * boot (connection refused, as with a stopped container), then it starts
 * forwarding to the real database.
 *
 * Env:
 *   INTEGRATION_POSTGRES_URL  database to forward to. Defaults to Minsky's own
 *                             configured persistence connection. The value is
 *                             never printed; only a masked form is.
 *   OUTAGE_SECONDS            how long the port stays closed (default 75).
 *
 * Skips with exit 0 when no reachable database is available.
 *
 *   bun scripts/verify-persistence-reboot-recovery.ts            # container + service in-process
 *   bun scripts/verify-persistence-reboot-recovery.ts --daemon   # a real `mcp start --http` daemon
 */
import "reflect-metadata";
import type { Socket, TCPSocketListener } from "bun";
import { sleep } from "@minsky/shared/sleep";
import { safeTruncate } from "../src/utils/safe-truncate";
import { TsyringeContainer } from "@minsky/domain/composition/container";
import { PersistenceService } from "@minsky/domain/persistence/service";
import { UnconfiguredPersistenceProvider } from "@minsky/domain/persistence/unconfigured-provider";
import { assessPersistenceHealth } from "@minsky/domain/persistence/health";
import { maskConnectionString } from "@minsky/domain/persistence/connection-string";
import type { PersistenceProvider } from "@minsky/domain/persistence/types";

const RECOVERY_BOUND_MS = 60_000;
const OUTAGE_MS = Number(process.env.OUTAGE_SECONDS ?? "75") * 1_000;
const CALL_INTERVAL_MS = 1_000;

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

async function resolveUpstream(): Promise<string | null> {
  if (process.env.INTEGRATION_POSTGRES_URL) return process.env.INTEGRATION_POSTGRES_URL;
  try {
    const { getConfiguration, initializeConfiguration, CustomConfigFactory } = await import(
      "@minsky/domain/configuration"
    );
    await initializeConfiguration(new CustomConfigFactory(), { workingDirectory: process.cwd() });
    const { buildPersistenceConfigFrom } = await import("@minsky/domain/persistence/service");
    const config = buildPersistenceConfigFrom(getConfiguration());
    return config.postgres?.connectionString ?? null;
  } catch (err) {
    console.log(`note: could not read Minsky's configured connection (${String(err)})`);
    return null;
  }
}

async function reachable(dsn: string): Promise<boolean> {
  const postgresModule = await import("postgres").catch(() => null);
  if (postgresModule === null) return false;
  const sql = postgresModule.default(dsn, { max: 1, connect_timeout: 5, onnotice: () => {} });
  try {
    await sql`select 1`;
    return true;
  } catch {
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
 * backpressure-aware; Postgres handshakes and the single-row queries this
 * script issues are far below a socket buffer.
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

function providerOf(c: TsyringeContainer): PersistenceProvider {
  return c.get("persistence" as never) as PersistenceProvider;
}

async function main(): Promise<void> {
  const upstreamDsn = await resolveUpstream();
  if (!upstreamDsn || !(await reachable(upstreamDsn))) {
    console.log("SKIP: no reachable Postgres (set INTEGRATION_POSTGRES_URL)");
    process.exit(0);
  }
  const upstreamUrl = new URL(upstreamDsn);
  const upstreamHost = upstreamUrl.hostname;
  const upstreamPort = Number(upstreamUrl.port || "5432");
  const port = freePort();
  const proxiedUrl = new URL(upstreamDsn);
  proxiedUrl.hostname = "127.0.0.1";
  proxiedUrl.port = String(port);
  const proxiedDsn = proxiedUrl.toString();
  console.log(`upstream    : ${maskConnectionString(upstreamDsn)}`);
  console.log(`forwarded   : 127.0.0.1:${port} (closed until the outage ends)`);

  if (process.argv.includes("--daemon")) {
    await runDaemonMode(proxiedDsn, port, upstreamHost, upstreamPort);
    return;
  }

  // Mirrors composition/domain.ts's persistence factory: ONE shared service,
  // retried through getProviderWithRetry, with a failure converted into a
  // configured-but-unavailable substitute.
  const service = new PersistenceService();
  let firstCall = true;
  const container = new TsyringeContainer();
  container.register(
    "persistence" as never,
    (async () => {
      try {
        if (firstCall) {
          firstCall = false;
          await service.initialize({
            backend: "postgres",
            postgres: { connectionString: proxiedDsn },
          });
        }
        return await service.getProviderWithRetry();
      } catch (err) {
        return new UnconfiguredPersistenceProvider(
          err instanceof Error ? err.message : String(err),
          true
        );
      }
    }) as never
  );
  await container.initialize();

  const bootProvider = providerOf(container);
  if (!(bootProvider instanceof UnconfiguredPersistenceProvider)) {
    fail(`expected a degraded substitute at boot, got ${bootProvider.constructor.name}`);
  }
  const bootHealth = assessPersistenceHealth(bootProvider);
  if (bootHealth.mode !== "unavailable")
    fail(`expected mode "unavailable", got "${bootHealth.mode}"`);
  const bootError = await bootProvider.getDatabaseConnection().then(
    () => fail("a degraded provider returned a connection"),
    (err: unknown) => (err instanceof Error ? err.message : String(err))
  );
  if (!bootError.includes("Postgres IS configured") || bootError.includes("connectionString")) {
    fail(
      `degraded-provider error does not report a configured-but-unreachable database: ${bootError}`
    );
  }
  console.log(`boot        : degraded, health mode=${bootHealth.mode}`);
  console.log(`              method error says "Postgres IS configured" (not "not configured")`);

  // Keep calling through the outage, the way a daemon serving tool calls would.
  const outageEnd = Date.now() + OUTAGE_MS;
  while (Date.now() < outageEnd) {
    if (providerOf(container).getCapabilities().sql)
      fail("recovered while the port was still closed");
    await sleep(CALL_INTERVAL_MS);
  }
  const forwarder = startForwarder(port, upstreamHost, upstreamPort);
  const upAt = Date.now();
  console.log(`outage      : port held closed for ${OUTAGE_MS / 1_000}s; port now open`);

  let recoveredAfterMs: number | null = null;
  while (Date.now() - upAt <= RECOVERY_BOUND_MS + 30_000) {
    if (providerOf(container).getCapabilities().sql) {
      recoveredAfterMs = Date.now() - upAt;
      break;
    }
    await sleep(250);
  }
  if (recoveredAfterMs === null) fail("did not recover within 90s of the port opening");

  const healed = providerOf(container);
  const health = assessPersistenceHealth(healed);
  if (!healed.getRawSqlConnection) fail("the recovered provider exposes no raw SQL connection");
  const raw = (await healed.getRawSqlConnection()) as (
    strings: TemplateStringsArray
  ) => Promise<Array<{ ok: number }>>;
  const rows = await raw`select 1 as ok`;
  console.log(
    `recovered   : ${(recoveredAfterMs / 1_000).toFixed(1)}s after the port opened, ` +
      `health mode=${health.mode}, select 1 -> ${rows[0]?.ok}`
  );

  await service.close().catch(() => undefined);
  forwarder.stop(true);

  if (recoveredAfterMs > RECOVERY_BOUND_MS) {
    fail(`recovery took ${recoveredAfterMs}ms, over the ${RECOVERY_BOUND_MS}ms bound`);
  }
  console.log(`\nPASS: recovered within ${RECOVERY_BOUND_MS / 1_000}s with no restart`);
  process.exit(0);
}

// --- Daemon mode (--daemon) -------------------------------------------------
// The same closed-then-open port, but behind a real `mcp start --http` daemon:
// what an operator sees through `/health` (which `mcp_status` reads) and
// through tool calls, rather than the container in isolation.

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

async function runDaemonMode(
  proxiedDsn: string,
  port: number,
  upstreamHost: string,
  upstreamPort: number
): Promise<void> {
  const httpPort = freePort();
  const base = `http://127.0.0.1:${httpPort}`;
  const token = crypto.randomUUID();
  const daemon = Bun.spawn(
    [
      "bun",
      "run",
      "src/cli.ts",
      "mcp",
      "start",
      "--http",
      "--host=127.0.0.1",
      `--port=${httpPort}`,
    ],
    {
      env: {
        ...process.env,
        MINSKY_PERSISTENCE_POSTGRES_URL: proxiedDsn,
        MINSKY_MCP_AUTH_TOKEN: token,
      },
      stdout: "ignore",
      stderr: "ignore",
    }
  );
  let forwarder: TCPSocketListener<ProxyData> | null = null;
  try {
    let boot: HealthBody | null = null;
    const bootDeadline = Date.now() + 60_000;
    while (Date.now() < bootDeadline && boot === null) {
      await sleep(500);
      boot = await readHealth(base);
    }
    if (boot === null) fail("daemon did not answer /health within 60s of starting");
    if (boot.ready !== false || boot.persistence?.mode !== "unavailable") {
      fail(`expected ready=false, mode=unavailable at boot; got ${JSON.stringify(boot)}`);
    }
    console.log(
      `daemon boot : ready=${boot.ready}, mode=${boot.persistence?.mode}, db=${boot.db ?? "<absent>"}`
    );

    const degradedMemory = await callToolText(base, token, "memory_search", { query: "probe" });
    const degradedForge = await callToolText(base, token, "forge_ci_run_list", {});
    for (const [name, r] of [
      ["memory_search", degradedMemory],
      ["forge_ci_run_list", degradedForge],
    ] as const) {
      if (!r.isError || !r.text.includes("Postgres IS configured")) {
        fail(
          `${name} did not report a configured-but-unreachable database: ${safeTruncate(r.text, 300, "head")}`
        );
      }
      if (/Persistence is not configured|Set persistence\.postgres/.test(r.text)) {
        fail(
          `${name} reported "not configured" while the database is configured: ${safeTruncate(r.text, 300, "head")}`
        );
      }
      console.log(
        `degraded    : ${name} isError=${r.isError}: ${safeTruncate(r.text.replace(/\s+/g, " "), 140, "head")}`
      );
    }

    const outageEnd = Date.now() + OUTAGE_MS;
    while (Date.now() < outageEnd) {
      const h = await readHealth(base);
      if (h?.ready) fail("daemon reported ready while the port was still closed");
      await sleep(CALL_INTERVAL_MS);
    }
    forwarder = startForwarder(port, upstreamHost, upstreamPort);
    const upAt = Date.now();
    console.log(`outage      : port held closed for ${OUTAGE_MS / 1_000}s; port now open`);

    let healthyAfterMs: number | null = null;
    let last: HealthBody | null = null;
    while (Date.now() - upAt <= RECOVERY_BOUND_MS + 30_000) {
      last = await readHealth(base);
      if (last?.ready && last.db === "ok") {
        healthyAfterMs = Date.now() - upAt;
        break;
      }
      await sleep(CALL_INTERVAL_MS);
    }
    if (healthyAfterMs === null) fail(`/health never reported db=ok; last ${JSON.stringify(last)}`);
    console.log(
      `recovered   : /health ready=true db=ok ${(healthyAfterMs / 1_000).toFixed(1)}s after the port opened`
    );

    const healedMemory = await callToolText(base, token, "memory_search", { query: "probe" });
    if (healedMemory.isError)
      fail(
        `memory_search still failing after recovery: ${safeTruncate(healedMemory.text, 300, "head")}`
      );
    console.log(
      `tool call   : memory_search succeeded after recovery (no restart, pid ${daemon.pid})`
    );

    if (healthyAfterMs > RECOVERY_BOUND_MS) {
      fail(`recovery took ${healthyAfterMs}ms, over the ${RECOVERY_BOUND_MS}ms bound`);
    }
    console.log(`\nPASS: daemon recovered within ${RECOVERY_BOUND_MS / 1_000}s with no restart`);
  } finally {
    daemon.kill();
    forwarder?.stop(true);
  }
  process.exit(0);
}

await main();
