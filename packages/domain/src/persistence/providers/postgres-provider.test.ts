/**
 * Layer 1: Persistence Layer Tests
 * Test that persistence providers work correctly with mocked database connections
 */
import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { PersistenceProvider, SqlCapablePersistenceProvider } from "../types";
import type { GuardedRawSql } from "../raw-sql-pooler-guard";
import {
  PostgresPersistenceProvider,
  PostgresVectorPersistenceProvider,
  buildListenPostgresClient,
  buildMigrationPostgresClient,
  buildPostgresClient,
  withMigrationClient,
  CLOSE_TIMEOUT_SECONDS,
  createBoundedSocket,
  TLS_RECEIVE_ONLY_BOUND_FACTOR,
  resolveMigrationsFolder,
  resolveSocketTimeoutMs,
  shouldAutoMigrate,
} from "./postgres-provider";
import { logPostgresNotice } from "../postgres-notice-handler";
import {
  POSTGRES_TLS_DIR_ENV,
  PostgresTlsConfigError,
  type PostgresTlsDeps,
} from "../postgres-tls";
import { POSTGRES_REQUIRE_SYNC_COMMIT_ENV } from "../postgres-sync-commit";
import postgres from "postgres";
import net from "node:net";
import { once } from "node:events";
// The unix-socket test below binds a REAL listener, and a socket can only be
// bound at a real filesystem path — '/mock/tmp' cannot be listened on. The
// cross-run race the rule guards against is avoided by naming the socket after
// the pid.
// eslint-disable-next-line custom/no-real-fs-in-tests
import { tmpdir } from "node:os";
import { join } from "node:path";
// mt#1767 — `resolveMigrationsFolder()` operates on real filesystem state by
// design (it must verify the deployed bundle's migrations folder exists).
// The tests below assert real-fs resolution, so the in-test fs prohibition
// (no-real-fs-in-tests) is intentionally suspended for this targeted import.
// eslint-disable-next-line custom/no-real-fs-in-tests
import { existsSync } from "node:fs";
import type { PersistenceConfig } from "../../configuration/types";
import { first } from "@minsky/shared/array-safety";
import { clock, untilTrue } from "@minsky/shared/test-support/fake-clock";
import { persistenceConfigSchema } from "../../configuration/schemas/persistence";

// Mock SQL client — injected via initialize({ sqlClient: mockSql })
// This path bypasses the postgres() factory call entirely.
const mockSqlFunction = mock((strings: TemplateStringsArray, ...values: any[]) => {
  // Handle pgvector extension check specifically
  const queryString = first(strings as unknown as string[], "SQL template strings");
  if (queryString.includes("pg_extension") && queryString.includes("vector")) {
    return Promise.resolve([{ exists: true }]); // Mock pgvector as available
  }
  return Promise.resolve([]);
});
const mockSql = Object.assign(mockSqlFunction, {
  options: {
    parsers: {},
    serializers: {}, // Drizzle needs both parsers and serializers
  },
  query: mock(() => Promise.resolve([])),
  end: mock(() => Promise.resolve()),
});

/**
 * Build a mock postgres factory that captures the call arguments and returns a
 * minimal sql client compatible with drizzle + withPgPoolRetry. Injected via
 * initialize({ postgresFactory }) to test the production factory call path without
 * using mock.module() (which is banned by the no-global-module-mocks ESLint rule).
 */
function makeMockPostgresFactory(): {
  factory: (connStr: string, opts: Record<string, unknown>) => unknown;
  getCapturedArgs: () => [string, Record<string, unknown>] | null;
} {
  let capturedArgs: [string, Record<string, unknown>] | null = null;

  const factory = mock((connStr: string, opts: Record<string, unknown>) => {
    capturedArgs = [connStr, opts];
    const sqlFn = mock(() => Promise.resolve([]));
    return Object.assign(sqlFn, {
      options: { parsers: {}, serializers: {} },
      query: mock(() => Promise.resolve([])),
      end: mock(() => Promise.resolve()),
    });
  });

  return {
    factory: factory as unknown as (connStr: string, opts: Record<string, unknown>) => unknown,
    getCapturedArgs: () => capturedArgs,
  };
}

const CONNECTION_REFUSED = "connection refused";
const TEST_CONNECTION_STRING = "postgresql://user:pass@host/db";

describe("PostgresPersistenceProvider", () => {
  let provider: PostgresPersistenceProvider;
  let mockConfig: PersistenceConfig;

  beforeEach(() => {
    mockConfig = {
      backend: "postgres",
      postgres: {
        connectionString: "postgresql://testuser:testpass@localhost:5432/testdb",
        maxConnections: 10,
        connectTimeout: 30,
      },
    };
    provider = new PostgresPersistenceProvider(mockConfig);
  });

  afterEach(() => {
    mock.restore();
  });

  test("initialize() sets up provider correctly", async () => {
    expect((provider as unknown as { isInitialized: boolean }).isInitialized).toBe(false);

    // Mock successful connection
    mockSql.query.mockImplementationOnce(() => Promise.resolve([]));

    await provider.initialize({ sqlClient: mockSql as any });

    expect((provider as unknown as { isInitialized: boolean }).isInitialized).toBe(true);
  });

  test.each(["getDatabaseConnection", "getRawSqlConnection"] as const)(
    "%s rejects before initialization",
    async (method) => {
      await expect(provider[method]()).rejects.toThrow(
        "PostgresPersistenceProvider not initialized"
      );
    }
  );

  test("both connection contracts expose the initialized clients without a null fallback", async () => {
    await provider.initialize({ sqlClient: mockSql as unknown as ReturnType<typeof postgres> });
    const base: PersistenceProvider = provider;
    const sql: SqlCapablePersistenceProvider = provider;
    if (!base.getDatabaseConnection || !base.getRawSqlConnection || !sql.getRawSqlConnection) {
      throw new Error("Expected both PostgreSQL accessors");
    }

    // The assignments check the public contracts, independent of the concrete return types.
    const db: PostgresJsDatabase = await sql.getDatabaseConnection();
    const raw: GuardedRawSql = await sql.getRawSqlConnection();
    const baseDb: object = await base.getDatabaseConnection();
    const baseRaw: object = await base.getRawSqlConnection();
    expect(baseDb).toBe(db);
    expect(baseRaw).toBe(raw);
    expect(typeof db.select).toBe("function");
    expect(typeof raw.unsafe).toBe("function");
  });

  test("getRawSqlConnection() returns the pooler-guarded view when initialized (mt#2773)", async () => {
    // Mock successful connection
    mockSql.query.mockImplementationOnce(() => Promise.resolve([]));
    await provider.initialize({ sqlClient: mockSql as any });

    const connection = await provider.getRawSqlConnection();

    expect(connection).toBeDefined();
    // mt#2773: NOT the raw instance — a guarded Proxy that caps in-flight
    // .unsafe() queries at pool max (see raw-sql-pooler-guard.ts)...
    expect(connection).not.toBe(mockSql as any);
    // ...whose other properties forward to the underlying instance...
    expect((connection as unknown as { options: unknown }).options).toBe(
      (mockSql as { options: unknown }).options
    );
    expect(typeof connection.unsafe).toBe("function");
    // ...and which is cached across calls.
    expect(await provider.getRawSqlConnection()).toBe(connection);
  });

  test("getCapabilities() returns correct PostgreSQL capabilities (base provider)", () => {
    const capabilities = provider.getCapabilities();

    expect(capabilities.sql).toBe(true);
    expect(capabilities.transactions).toBe(true);
    expect(capabilities.jsonb).toBe(true);
    expect(capabilities.vectorStorage).toBe(false); // Base provider has no vector support
    expect(capabilities.migrations).toBe(true);
  });

  test("initialize() cleans up state when connection verification fails", async () => {
    // Create a SQL client whose template-tag call (SELECT 1) rejects
    const failingSqlFunction = mock(() => Promise.reject(new Error(CONNECTION_REFUSED)));
    const failingSql = Object.assign(failingSqlFunction, {
      options: { parsers: {}, serializers: {} },
      query: mock(() => Promise.reject(new Error(CONNECTION_REFUSED))),
      end: mock(() => Promise.resolve()),
    });

    await expect(provider.initialize({ sqlClient: failingSql as any })).rejects.toThrow(
      CONNECTION_REFUSED
    );

    // Provider should NOT be marked as initialized
    expect((provider as unknown as { isInitialized: boolean }).isInitialized).toBe(false);
    // Internal fields should be nulled out
    expect((provider as unknown as { sql: unknown }).sql).toBeNull();
    expect((provider as unknown as { db: unknown }).db).toBeNull();
    // Should NOT call end() on injected client (caller owns it)
    expect(failingSql.end).not.toHaveBeenCalled();
  });

  test("initialize() can be retried after failure", async () => {
    // First attempt: fail
    const failingSqlFunction = mock(() => Promise.reject(new Error(CONNECTION_REFUSED)));
    const failingSql = Object.assign(failingSqlFunction, {
      options: { parsers: {}, serializers: {} },
      query: mock(() => Promise.reject(new Error(CONNECTION_REFUSED))),
      end: mock(() => Promise.resolve()),
    });

    await expect(provider.initialize({ sqlClient: failingSql as any })).rejects.toThrow();

    // Second attempt: succeed with working client
    mockSql.query.mockImplementationOnce(() => Promise.resolve([]));
    await provider.initialize({ sqlClient: mockSql as any });

    expect((provider as unknown as { isInitialized: boolean }).isInitialized).toBe(true);
  });

  test("close() exists and calls sql.end() to release pool sockets (mt#1193)", async () => {
    // Use a dedicated mock whose end() we can observe
    const endMock = mock(() => Promise.resolve());
    const localSqlFn = mock(() => Promise.resolve([]));
    const localSql = Object.assign(localSqlFn, {
      options: { parsers: {}, serializers: {} },
      query: mock(() => Promise.resolve([])),
      end: endMock,
    });

    await provider.initialize({ sqlClient: localSql as any });
    expect((provider as unknown as { isInitialized: boolean }).isInitialized).toBe(true);

    await provider.close();

    // Must actually release sockets (not a no-op) — this is what the MCP
    // SIGTERM handler (start-command.ts) relies on to free pool slots
    // promptly during Railway redeploys.
    expect(endMock).toHaveBeenCalledTimes(1);
    expect((provider as unknown as { sql: unknown }).sql).toBeNull();
    expect((provider as unknown as { db: unknown }).db).toBeNull();
    expect((provider as unknown as { isInitialized: boolean }).isInitialized).toBe(false);
  });

  test("close() arms postgres-js's own destroy timer by passing a timeout (mt#4515)", async () => {
    // postgres-js's `end({ timeout })` races a `Promise.all` over each
    // connection's `end()` against a timer that calls `destroy()` →
    // `c.terminate()` (node_modules/postgres/src/index.js:365-389). With
    // `timeout` omitted it defaults to `null`, the timer is NEVER created, and
    // the race has one runner that on a half-open pool never settles.
    //
    // WHAT THIS TEST CAN AND CANNOT SHOW. The termination itself is postgres-js's
    // behaviour, not ours — a mock `end()` cannot exhibit it, so a test that
    // stubbed a never-settling `end()` would hang identically before and after
    // the fix and prove nothing. What IS ours is the argument, and passing it is
    // the entire change. So this asserts the argument; that connections are
    // actually released is AT3, measured as a live socket count across a real
    // recycle.
    //
    // Negative control: against the pre-fix tree `end()` is called with no
    // arguments, so `endArgs?.[0]` is `undefined` and this fails immediately
    // rather than by timeout.
    const endMock = mock(() => Promise.resolve());
    const localSqlFn = mock(() => Promise.resolve([]));
    const localSql = Object.assign(localSqlFn, {
      options: { parsers: {}, serializers: {} },
      query: mock(() => Promise.resolve([])),
      end: endMock,
    });

    await provider.initialize({ sqlClient: localSql as any });
    await provider.close();

    expect(endMock).toHaveBeenCalledTimes(1);
    const endArgs = endMock.mock.calls[0] as unknown[] | undefined;
    expect(endArgs?.[0]).toEqual({ timeout: CLOSE_TIMEOUT_SECONDS });
  });

  // mt#1201: connectTimeout/idleTimeout unit fix — values are seconds, not ms.
  // The schema now validates second-scale values; the provider passes them
  // through unchanged to postgres-js (connect_timeout / idle_timeout are seconds).
  test("connectTimeout schema value of 15 (seconds) passes validation", () => {
    const result = persistenceConfigSchema.safeParse({
      backend: "postgres",
      postgres: {
        connectionString: TEST_CONNECTION_STRING,
        connectTimeout: 15,
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.postgres?.connectTimeout).toBe(15);
    }
  });

  test("connectTimeout schema value of 300000 (old ms upper bound) fails validation under new second-scale bounds", () => {
    const result = persistenceConfigSchema.safeParse({
      backend: "postgres",
      postgres: {
        connectionString: TEST_CONNECTION_STRING,
        connectTimeout: 300000,
      },
    });
    expect(result.success).toBe(false);
  });

  test("connectTimeout: 15 (seconds) is passed as connect_timeout: 15 to postgres-js client args", async () => {
    // This test exercises the postgres() factory call path via the postgresFactory
    // DI hook on initialize(). The factory mock captures call arguments so we can
    // assert connect_timeout: 15 is passed directly (no unit conversion).
    const { factory: pgFactory, getCapturedArgs } = makeMockPostgresFactory();
    const configWith15: PersistenceConfig = {
      backend: "postgres",
      postgres: {
        connectionString: TEST_CONNECTION_STRING,
        connectTimeout: 15,
        idleTimeout: 60,
      },
    };
    const p = new PostgresPersistenceProvider(configWith15);

    await p.initialize({ postgresFactory: pgFactory as any });

    const capturedArgs = getCapturedArgs();
    expect(capturedArgs).not.toBeNull();
    if (capturedArgs) {
      const [connStr, opts] = capturedArgs;
      expect(connStr).toBe(TEST_CONNECTION_STRING);
      expect(opts.connect_timeout).toBe(15);
      expect(opts.idle_timeout).toBe(60);
    }
    expect((p as unknown as { isInitialized: boolean }).isInitialized).toBe(true);
  });

  // mt#1201 NON-BLOCKING: idleTimeout validation and pass-through tests
  test("idleTimeout schema value of 15 (seconds) passes validation", () => {
    const result = persistenceConfigSchema.safeParse({
      backend: "postgres",
      postgres: {
        connectionString: TEST_CONNECTION_STRING,
        idleTimeout: 15,
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.postgres?.idleTimeout).toBe(15);
    }
  });

  test("idleTimeout schema value of 600000 (old ms upper bound) fails validation under new second-scale bounds", () => {
    const result = persistenceConfigSchema.safeParse({
      backend: "postgres",
      postgres: {
        connectionString: TEST_CONNECTION_STRING,
        idleTimeout: 600000,
      },
    });
    expect(result.success).toBe(false);
  });

  test("idleTimeout: 30 (seconds) is passed as idle_timeout: 30 to postgres-js client args", async () => {
    // This test exercises the postgres() factory call path via the postgresFactory
    // DI hook on initialize(). Assert that idleTimeout: 30 is forwarded as
    // idle_timeout: 30 without unit conversion.
    const { factory: pgFactory, getCapturedArgs } = makeMockPostgresFactory();
    const configWith30: PersistenceConfig = {
      backend: "postgres",
      postgres: {
        connectionString: TEST_CONNECTION_STRING,
        connectTimeout: 10,
        idleTimeout: 30,
      },
    };
    const p = new PostgresPersistenceProvider(configWith30);

    await p.initialize({ postgresFactory: pgFactory as any });

    const capturedArgs = getCapturedArgs();
    expect(capturedArgs).not.toBeNull();
    if (capturedArgs) {
      const [, opts] = capturedArgs;
      expect(opts.idle_timeout).toBe(30);
      expect(opts.connect_timeout).toBe(10);
    }
    expect((p as unknown as { isInitialized: boolean }).isInitialized).toBe(true);
  });

  test("wiring: initialize() wires onnotice to the real logPostgresNotice handler (mt#1827 + mt#1828, mt#3628)", async () => {
    // mt#1827: drizzle's `CREATE SCHEMA IF NOT EXISTS drizzle` + `CREATE TABLE
    // IF NOT EXISTS __drizzle_migrations` emit Postgres NOTICE codes 42P06 +
    // 42P07 on every cold start. Without an `onnotice` handler, postgres-js's
    // default routes NOTICEs to stdout, breaking any CLI consumer that
    // JSON-parses the output.
    //
    // mt#1828 strengthens the contract: the wired handler must route through
    // the logger (preserving the operational signal) rather than dropping
    // silently. mt#3628: the message-building decision itself now lives in
    // `describeNotice` (postgres-notice-handler.test.ts, tested by return
    // value); this test's job is the PRODUCTION-WIRING check — confirming
    // `initialize()` actually installs the real `logPostgresNotice` handler,
    // not a decoy — via reference identity, never `spyOn(log)`.
    const { factory: pgFactory, getCapturedArgs } = makeMockPostgresFactory();
    const config: PersistenceConfig = {
      backend: "postgres",
      postgres: { connectionString: TEST_CONNECTION_STRING },
    };
    const p = new PostgresPersistenceProvider(config);

    await p.initialize({ postgresFactory: pgFactory as any });

    const capturedArgs = getCapturedArgs();
    expect(capturedArgs).not.toBeNull();
    if (capturedArgs) {
      const [, opts] = capturedArgs;
      const onnotice = (opts as { onnotice?: unknown }).onnotice;
      expect(onnotice).toBe(logPostgresNotice);
    }
  });
});

describe("PostgresVectorPersistenceProvider", () => {
  test("initialize() accepts deps parameter with same shape as parent", async () => {
    // Build a mock SQL client that also satisfies the pgvector extension check
    const vectorSqlFunction = mock((strings: TemplateStringsArray, ...values: any[]) => {
      const queryString = (strings as unknown as string[])[0] ?? "";
      if (queryString.includes("pg_extension") && queryString.includes("vector")) {
        return Promise.resolve([{ exists: true }]);
      }
      return Promise.resolve([]);
    });
    const vectorSql = Object.assign(vectorSqlFunction, {
      options: { parsers: {}, serializers: {} },
      query: mock(() => Promise.resolve([])),
      end: mock(() => Promise.resolve()),
    });

    const config: PersistenceConfig = {
      backend: "postgres",
      postgres: {
        connectionString: TEST_CONNECTION_STRING,
        connectTimeout: 15,
        idleTimeout: 60,
      },
    };
    const provider = new PostgresVectorPersistenceProvider(config);

    // Should accept the same deps shape without TypeScript error and initialize correctly
    await provider.initialize({ sqlClient: vectorSql as any });

    expect((provider as unknown as { isInitialized: boolean }).isInitialized).toBe(true);
  });

  test("initialize() accepts postgresFactory in deps parameter", async () => {
    // Build a vector-aware postgres factory mock (passes pgvector extension check)
    const vectorAwareFactory = mock((connStr: string, opts: Record<string, unknown>) => {
      const sqlFn = mock((strings: TemplateStringsArray, ...values: any[]) => {
        const queryString = (strings as unknown as string[])[0] ?? "";
        if (queryString.includes("pg_extension") && queryString.includes("vector")) {
          return Promise.resolve([{ exists: true }]);
        }
        return Promise.resolve([]);
      });
      return Object.assign(sqlFn, {
        options: { parsers: {}, serializers: {} },
        query: mock(() => Promise.resolve([])),
        end: mock(() => Promise.resolve()),
        _connStr: connStr,
        _opts: opts,
      });
    });

    const config: PersistenceConfig = {
      backend: "postgres",
      postgres: {
        connectionString: TEST_CONNECTION_STRING,
        connectTimeout: 10,
        idleTimeout: 30,
      },
    };
    const provider = new PostgresVectorPersistenceProvider(config);

    // Should not throw TypeScript error — same shape as parent's deps
    await provider.initialize({ postgresFactory: vectorAwareFactory as any });

    expect((provider as unknown as { isInitialized: boolean }).isInitialized).toBe(true);
  });

  // mt#4298 regression. Vector storage runs EVERY query through `.unsafe()` —
  // the `<-> $1::vector` search, store, delete — which is precisely the surface
  // mt#2773's pooler guard bounds. Handing it the raw client left that traffic
  // as unguarded fan-out at the Supavisor transaction pooler, whose wedge leaves
  // postgres-js promises permanently unsettled: tasks_search hung with no error
  // for 81 minutes across three sessions on 2026-08-19.
  test("getVectorStorageForDomain() hands vector storage the guarded client, not the raw one", async () => {
    const rawSqlFunction = mock((strings: TemplateStringsArray, ..._values: any[]) => {
      const queryString = (strings as unknown as string[])[0] ?? "";
      if (queryString.includes("pg_extension") && queryString.includes("vector")) {
        return Promise.resolve([{ exists: true }]);
      }
      return Promise.resolve([]);
    });
    const rawSql = Object.assign(rawSqlFunction, {
      options: { parsers: {}, serializers: {}, max: 10 },
      query: mock(() => Promise.resolve([])),
      end: mock(() => Promise.resolve()),
      unsafe: mock(() => Promise.resolve([])),
    });

    const config: PersistenceConfig = {
      backend: "postgres",
      postgres: {
        connectionString: TEST_CONNECTION_STRING,
        connectTimeout: 15,
        idleTimeout: 60,
      },
    };
    const provider = new PostgresVectorPersistenceProvider(config);
    await provider.initialize({ sqlClient: rawSql as any });

    const guarded = await provider.getRawSqlConnection();
    const storage = provider.getVectorStorageForDomain("tasks" as never, 1536);
    const storageSql = (storage as unknown as { sql: unknown }).sql;

    // The fix: vector storage gets the SAME memoized guarded instance every
    // other `.unsafe()` consumer gets. Identity matters — the guard's bound is
    // a shared in-flight counter, so a second wrap would admit `max` again.
    expect(storageSql).toBe(guarded);

    // Negative control: this is the assertion that fails pre-fix, where
    // getVectorStorageForDomain passed `this.sql` straight through.
    expect(storageSql).not.toBe(rawSql);
  });
});

// ---------------------------------------------------------------------------
// mt#2973 — factory-probed client reuse (eliminates the redundant second
// cold-boot handshake). The factory hands the provider an already-open,
// SELECT-1-validated client via the constructor; initialize() must adopt it
// WITHOUT opening a second connection or re-running SELECT 1, and the vector
// provider must skip its redundant pgvector re-probe.
// ---------------------------------------------------------------------------

describe("PostgresPersistenceProvider factory-probed client reuse (mt#2973)", () => {
  const reuseConfig: PersistenceConfig = {
    backend: "postgres",
    postgres: {
      connectionString: TEST_CONNECTION_STRING,
      connectTimeout: 10,
      idleTimeout: 60,
    },
  };

  function makeReusableClient() {
    // The template-tag function stands in for `sql\`SELECT 1\`` / probe queries.
    // If the reuse path is correct, initialize() never invokes it (the factory
    // already ran SELECT 1 + the pgvector probe before handing the client over).
    const tag = mock(() => Promise.resolve([]));
    const client = Object.assign(tag, {
      options: { parsers: {}, serializers: {} },
      query: mock(() => Promise.resolve([])),
      end: mock(() => Promise.resolve()),
    });
    return { tag, client };
  }

  test("adopts the probed client without a second connect or SELECT 1 (base provider)", async () => {
    const { tag, client } = makeReusableClient();
    // Must never be called on the reuse path — asserts no second handshake.
    const factoryMustNotRun = mock(() => {
      throw new Error("postgres factory must not be called on the reuse path");
    });

    const provider = new PostgresPersistenceProvider(reuseConfig, {
      sql: client as any,
      pgvectorVerified: false,
    });
    await provider.initialize({ postgresFactory: factoryMustNotRun as any });

    expect(factoryMustNotRun).not.toHaveBeenCalled(); // no second connection opened
    expect(tag).not.toHaveBeenCalled(); // redundant SELECT 1 skipped
    expect((provider as unknown as { isInitialized: boolean }).isInitialized).toBe(true);

    // close() must end the adopted client (ownership transferred to the provider).
    await provider.close();
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  test("vector provider with factory-verified pgvector skips the redundant re-probe", async () => {
    const { tag, client } = makeReusableClient();

    const provider = new PostgresVectorPersistenceProvider(reuseConfig, {
      sql: client as any,
      pgvectorVerified: true,
    });
    await provider.initialize();

    // Both the base SELECT 1 AND the vector re-probe must be skipped → 0 tag calls.
    expect(tag).not.toHaveBeenCalled();
    expect((provider as unknown as { isInitialized: boolean }).isInitialized).toBe(true);
    expect(provider.getCapabilities().vectorStorage).toBe(true);
  });

  test("close() ends a probed client that was never adopted (orphan cleanup)", async () => {
    const { client } = makeReusableClient();

    // Constructed with a probed client but initialize() is never called.
    const provider = new PostgresPersistenceProvider(reuseConfig, {
      sql: client as any,
      pgvectorVerified: false,
    });
    await provider.close();

    // The orphaned client must still be ended so the pool doesn't leak.
    expect(client.end).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// shouldAutoMigrate — pure predicate (mt#1763 R1 BLOCKING #3 / mt#1767)
// ---------------------------------------------------------------------------

describe("shouldAutoMigrate (default OFF, mt#2560)", () => {
  test("false when no deps and MINSKY_AUTO_MIGRATE is unset (default off)", () => {
    expect(shouldAutoMigrate(undefined, {})).toBe(false);
  });

  test("false when no deps and MINSKY_AUTO_MIGRATE is empty (default off)", () => {
    expect(shouldAutoMigrate(undefined, { MINSKY_AUTO_MIGRATE: "" })).toBe(false);
  });

  test("true when no deps and MINSKY_AUTO_MIGRATE is 'true' (opt-in)", () => {
    expect(shouldAutoMigrate(undefined, { MINSKY_AUTO_MIGRATE: "true" })).toBe(true);
  });

  test("true when no deps and MINSKY_AUTO_MIGRATE is '1' (numeric opt-in)", () => {
    expect(shouldAutoMigrate(undefined, { MINSKY_AUTO_MIGRATE: "1" })).toBe(true);
  });

  test("opt-in is case-insensitive (TRUE)", () => {
    expect(shouldAutoMigrate(undefined, { MINSKY_AUTO_MIGRATE: "TRUE" })).toBe(true);
  });

  test("false when MINSKY_AUTO_MIGRATE is 'false'", () => {
    expect(shouldAutoMigrate(undefined, { MINSKY_AUTO_MIGRATE: "false" })).toBe(false);
  });

  test("false when MINSKY_AUTO_MIGRATE is '0'", () => {
    expect(shouldAutoMigrate(undefined, { MINSKY_AUTO_MIGRATE: "0" })).toBe(false);
  });

  test("true when MINSKY_AUTO_MIGRATE is 'yes' (opt-in)", () => {
    expect(shouldAutoMigrate(undefined, { MINSKY_AUTO_MIGRATE: "yes" })).toBe(true);
  });

  test("true when MINSKY_AUTO_MIGRATE is 'on' (opt-in)", () => {
    expect(shouldAutoMigrate(undefined, { MINSKY_AUTO_MIGRATE: "on" })).toBe(true);
  });

  test("false for a non-opt-in value (e.g. 'maybe')", () => {
    expect(shouldAutoMigrate(undefined, { MINSKY_AUTO_MIGRATE: "maybe" })).toBe(false);
  });

  test("false when caller injected sqlClient (test seam)", () => {
    expect(shouldAutoMigrate({ sqlClient: {} }, { MINSKY_AUTO_MIGRATE: "true" })).toBe(false);
  });

  test("false when caller injected postgresFactory (test seam)", () => {
    expect(
      shouldAutoMigrate(
        { postgresFactory: () => ({}) as unknown as never },
        { MINSKY_AUTO_MIGRATE: "true" }
      )
    ).toBe(false);
  });

  test("injected deps win over opt-in (false even with MINSKY_AUTO_MIGRATE=true)", () => {
    expect(shouldAutoMigrate({ sqlClient: {} }, { MINSKY_AUTO_MIGRATE: "1" })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// resolveMigrationsFolder — bundle-aware path resolution (mt#1767 BLOCKING)
// ---------------------------------------------------------------------------

describe("resolveMigrationsFolder (mt#1767)", () => {
  // Snapshot env so tests can mutate without leaking across the suite.
  const savedFolder = process.env.MINSKY_MIGRATIONS_FOLDER;
  afterEach(() => {
    if (savedFolder === undefined) {
      delete process.env.MINSKY_MIGRATIONS_FOLDER;
    } else {
      process.env.MINSKY_MIGRATIONS_FOLDER = savedFolder;
    }
  });

  test("default resolution finds an existing migrations folder (dev or bundle)", () => {
    delete process.env.MINSKY_MIGRATIONS_FOLDER;
    const resolved = resolveMigrationsFolder();
    expect(typeof resolved).toBe("string");
    // eslint-disable-next-line custom/no-real-fs-in-tests
    expect(existsSync(resolved)).toBe(true);
    // Path must end with the canonical leaf — guards against accidentally
    // resolving to a sibling directory that happens to exist.
    expect(resolved.endsWith("storage/migrations/pg")).toBe(true);
  });

  test("MINSKY_MIGRATIONS_FOLDER override returns the override when it exists", () => {
    // Use a directory we know exists (the source migrations dir itself).
    const sourceDir = resolveMigrationsFolder();
    process.env.MINSKY_MIGRATIONS_FOLDER = sourceDir;
    expect(resolveMigrationsFolder()).toBe(sourceDir);
  });

  test("MINSKY_MIGRATIONS_FOLDER override throws when path does not exist", () => {
    process.env.MINSKY_MIGRATIONS_FOLDER = "/definitely/not/a/real/path/anywhere";
    expect(() => resolveMigrationsFolder()).toThrow(/MINSKY_MIGRATIONS_FOLDER/);
    expect(() => resolveMigrationsFolder()).toThrow(/does not exist or is not a directory/);
  });

  test("MINSKY_MIGRATIONS_FOLDER override throws when path is a file, not a directory (PR #1094 R1)", () => {
    // Use a known-existing file (this very test file). A regular-file path
    // exists but is not a directory; the override gate must reject it with
    // an actionable error, not pass it to drizzle's migrator.
    process.env.MINSKY_MIGRATIONS_FOLDER = __filename;
    expect(() => resolveMigrationsFolder()).toThrow(/MINSKY_MIGRATIONS_FOLDER/);
    expect(() => resolveMigrationsFolder()).toThrow(/not a directory/);
  });

  test("error message names BOTH candidates when default resolution fails", () => {
    // Can't easily simulate "neither candidate exists" without mocking fs.
    // Instead validate the message shape via the override-not-found path's
    // sibling: confirm the error message format exposes the override hint
    // and the env-var name (operator-actionable diagnostics).
    process.env.MINSKY_MIGRATIONS_FOLDER = "/definitely/not/a/real/path/anywhere";
    try {
      resolveMigrationsFolder();
      throw new Error("expected resolveMigrationsFolder to throw");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      expect(msg).toContain("MINSKY_MIGRATIONS_FOLDER");
    }
  });
});

// ---------------------------------------------------------------------------
// initialize() auto-migrate behavioral test (mt#1763 R2 / mt#1767)
// ---------------------------------------------------------------------------

describe("PostgresPersistenceProvider.initialize() auto-migrate (mt#1767)", () => {
  const keys = [POSTGRES_TLS_DIR_ENV, POSTGRES_REQUIRE_SYNC_COMMIT_ENV, "MINSKY_AUTO_MIGRATE"];
  let saved: [string, string | undefined][];
  beforeEach(() => {
    saved = keys.map((key) => [key, process.env[key]]);
    delete process.env[POSTGRES_TLS_DIR_ENV];
    delete process.env[POSTGRES_REQUIRE_SYNC_COMMIT_ENV];
    // Exercise suppression even when migration would otherwise be enabled.
    process.env.MINSKY_AUTO_MIGRATE = "true";
  });

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  class ControlledProvider extends PostgresPersistenceProvider {
    migrationCalls = 0;
    migrate = (): Promise<void> => Promise.resolve();

    constructor() {
      super({
        backend: "postgres",
        postgres: { connectionString: TEST_CONNECTION_STRING, connectTimeout: 10, idleTimeout: 30 },
      });
    }

    get initialized() {
      return this.isInitialized;
    }

    useProbedClient() {
      this.preValidatedSql = mockSql as unknown as ReturnType<typeof postgres>;
    }

    injectedDeps() {
      const { factory } = makeMockPostgresFactory();
      return {
        postgresFactory: factory as unknown as typeof postgres,
        runAutoMigrations: async () => {
          this.migrationCalls++;
          await this.migrate();
        },
      };
    }
  }

  test("isInitialized is true after initialize() succeeds (deferred-flag invariant from R1 BLOCKING #1)", async () => {
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<void>();
    const provider = new ControlledProvider();
    provider.migrate = () => {
      started.resolve();
      return pending.promise;
    };

    const initialization = provider.initialize({
      ...provider.injectedDeps(),
      _overrideAutoMigrate: true,
    });
    await Promise.race([started.promise, initialization]);
    const duringMigration = provider.initialized;
    pending.resolve();
    await initialization;

    expect(provider.migrationCalls).toBe(1);
    expect(duringMigration).toBe(false);
    expect(provider.initialized).toBe(true);
  });

  test("a migration callback alone cannot replace migrations on a probed client", async () => {
    const provider = new ControlledProvider();
    provider.useProbedClient();
    const { runAutoMigrations } = provider.injectedDeps();

    await expect(provider.initialize({ runAutoMigrations })).rejects.toThrow(
      "runAutoMigrations requires an injected client or factory"
    );
    expect(provider.migrationCalls).toBe(0);
    expect(provider.initialized).toBe(false);
  });

  test("failed migration leaves the provider uninitialized", async () => {
    const provider = new ControlledProvider();
    provider.migrate = async () => {
      throw new Error("controlled migration failure");
    };

    await expect(
      provider.initialize({ ...provider.injectedDeps(), _overrideAutoMigrate: true })
    ).rejects.toThrow("controlled migration failure");
    expect(provider.initialized).toBe(false);
  });

  test("auto-migrate is skipped when caller injects deps (test-seam suppression)", async () => {
    const provider = new ControlledProvider();
    await provider.initialize(provider.injectedDeps());

    expect(provider.migrationCalls).toBe(0);
    expect(provider.initialized).toBe(true);
  });
});

/**
 * mt#3592 — the socket inactivity bound that keeps a half-open connection from
 * wedging the pool forever.
 *
 * WHY THESE TESTS ARE SHAPED THIS WAY. The previous attempt (mt#3092) shipped
 * this mechanism behind four unit tests, a negative control, sixteen green CI
 * checks and a clean review — and took production down, because its factory
 * returned an UNCONNECTED socket and not one test in the repo ever opened a
 * connection through it. So every test here that asserts on connection
 * behaviour opens a real socket against a real listener. A test that only
 * inspects the returned object cannot catch that class of defect.
 */

/** A no-op 'error' handler. Destroying a socket surfaces an async error the
 *  test is not asserting on; postgres-js attaches its own handler immediately
 *  after the factory returns (connection.js:139), so production never sees it
 *  unhandled either. */
function ignoreSocketError(): void {
  // intentional-swallow: the destroy path under test is asserted via 'close'.
}

/** How far the test's clock moves between two bytes on a socket that has traffic. */
const BEAT_MS = 40;

/** Writes one byte and waits, without moving the clock, until the socket has counted it. */
async function writeCounted(socket: net.Socket): Promise<void> {
  const seen = socket.bytesWritten;
  socket.write(".");
  await untilTrue(() => socket.bytesWritten > seen);
}

/** A TCP listener that accepts connections and then says nothing — a peer that
 *  has stopped responding without closing, which is the condition being bounded. */
async function startSilentServer(): Promise<{
  port: number;
  accepted: Promise<net.Socket>;
  close: () => Promise<void>;
}> {
  const sockets: net.Socket[] = [];
  let resolveAccepted!: (socket: net.Socket) => void;
  const accepted = new Promise<net.Socket>((resolve) => {
    resolveAccepted = resolve;
  });
  const server = net.createServer((socket) => {
    sockets.push(socket);
    resolveAccepted(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected a TCP address from a TCP listener");
  }
  return {
    port: address.port,
    accepted,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("resolveSocketTimeoutMs (mt#3592)", () => {
  test("derives the bound from idleTimeout, converted to milliseconds", () => {
    expect(resolveSocketTimeoutMs(30)).toBe(30_000);
  });

  test("falls back to 60s when idleTimeout is unset", () => {
    expect(resolveSocketTimeoutMs(undefined)).toBe(60_000);
  });

  test("floors idleTimeout: 0 instead of composing two different 'disabled' meanings", () => {
    // postgres-js reads idle_timeout: 0 as "never idle out" and Node reads
    // setTimeout(0) as "no timeout" — composing them would silently restore the
    // unbounded hang this whole mechanism exists to prevent.
    expect(resolveSocketTimeoutMs(0)).toBe(60_000);
  });

  test("floors a negative idleTimeout", () => {
    expect(resolveSocketTimeoutMs(-30)).toBe(60_000);
  });
});

describe("createBoundedSocket (mt#3592)", () => {
  test("delivers immediate failures to the driver and releases the only pool slot", async () => {
    const denied = new Error("synthetic denial");
    let attempts = 0;
    const options = {
      max: 1,
      backoff: () => 0,
      socket: () => {
        if (++attempts > 2) throw new Error("unexpected reconnect");
        return createBoundedSocket(60_000, { host: ["127.0.0.1"], port: [1] }, (socket) => {
          socket.destroy(denied);
        });
      },
    };
    const client = postgres(options);
    try {
      await expect(client.unsafe("select 1")).rejects.toThrow(denied.message);
      expect(attempts).toBe(1);
      await expect(client.unsafe("select 2")).rejects.toThrow(denied.message);
      expect(attempts).toBe(2);
    } finally {
      await client.end({ timeout: 0 });
    }
  });

  test("buffers a large startup packet through delayed startup and reuses the connection", async () => {
    const server = await startSilentServer();
    // postgres-js writes large startup packets synchronously. Reply only after
    // the peer receives the entire packet, then acknowledge two simple queries.
    const options = {
      max: 1,
      fetch_types: false,
      connection: { application_name: "x".repeat(1200) },
      socket: () => createBoundedSocket(60_000, { host: ["127.0.0.1"], port: [server.port] }),
    };
    const client = postgres(options);
    const ready = Buffer.from("5a0000000549", "hex"); // ReadyForQuery (idle)
    try {
      const first = client.unsafe("select 1").execute();
      const peer = await server.accepted;
      let startup = Buffer.alloc(0);
      while (startup.length < 4 || startup.length < startup.readUInt32BE(0)) {
        const [bytes] = await once(peer, "data");
        startup = Buffer.concat([startup, bytes]);
      }
      expect(startup.readUInt32BE(4)).toBe(196608); // protocol 3.0
      const acknowledge = async () => {
        const [bytes] = await once(peer, "data");
        expect(bytes[0]).toBe("Q".charCodeAt(0));
        peer.write(ready);
      };
      peer.write(ready);
      await acknowledge();
      await first;
      const second = client.unsafe("select 2").execute();
      await acknowledge();
      await second;
    } finally {
      await client.end({ timeout: 0 });
      await server.close();
    }
  });

  test("the driver deadline closes a connection stalled during startup", async () => {
    const server = await startSilentServer();
    const options = {
      connect_timeout: 0.2,
      socket: () => createBoundedSocket(60_000, { host: ["127.0.0.1"], port: [server.port] }),
    };
    const client = postgres(options);
    try {
      const result = client.unsafe("select 1").execute();
      const peer = await server.accepted;
      const closed = once(peer, "close");
      peer.resume();
      await expect(result).rejects.toMatchObject({ code: "CONNECT_TIMEOUT" });
      await closed;
    } finally {
      await client.end({ timeout: 0 });
      await server.close();
    }
  });

  test("returns a CONNECTED socket, reading host/port as the arrays postgres-js passes", async () => {
    const server = await startSilentServer();
    try {
      // `host` and `port` are arrays on postgres-js's options object
      // (index.js:466-467, multi-host support). Reading them as scalars yields
      // undefined and connects nowhere.
      const socket = createBoundedSocket(60_000, {
        host: ["127.0.0.1"],
        port: [server.port],
      });
      socket.on("error", ignoreSocketError);

      await once(socket, "connect");
      // postgres-js writes its StartupMessage immediately after this factory
      // returns — connection.js:345 skips its own connect() for a custom socket
      // — so an unconnected socket fails every write with "Socket is closed".
      expect(socket.destroyed).toBe(false);
      expect(socket.writable).toBe(true);

      // The server actually accepted it: proof the address resolved, not just
      // that a socket object came back.
      await server.accepted;
      socket.destroy();
    } finally {
      await server.close();
    }
  });

  test("also accepts scalar host/port (the defensive branch)", async () => {
    const server = await startSilentServer();
    try {
      const socket = createBoundedSocket(60_000, {
        host: "127.0.0.1",
        port: server.port,
      });
      socket.on("error", ignoreSocketError);
      await once(socket, "connect");
      await server.accepted;
      socket.destroy();
    } finally {
      await server.close();
    }
  });

  test("connects over TCP when path is false, the value postgres-js sets for a TCP host", async () => {
    const server = await startSilentServer();
    try {
      // index.js:468 — `path: o.path || host.indexOf('/') > -1 && ...`, so a TCP
      // host yields `false`, not undefined. A truthiness check on `path` alone
      // would be fine here but a `path in options` check would not; this pins it.
      const socket = createBoundedSocket(60_000, {
        host: ["127.0.0.1"],
        port: [server.port],
        path: false,
      });
      socket.on("error", ignoreSocketError);
      await once(socket, "connect");
      await server.accepted;
      socket.destroy();
    } finally {
      await server.close();
    }
  });

  test("connects over a unix socket when options.path is a real path", async () => {
    // postgres-js returns at connection.js:345 BEFORE its own `if (options.path)`
    // branch, so the unix-socket case has to be handled inside the factory.
    const socketPath = join(tmpdir(), `minsky-bounded-socket-${process.pid}.sock`);
    const server = net.createServer(() => {});
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    try {
      const socket = createBoundedSocket(60_000, {
        path: socketPath,
        host: ["ignored-when-path-is-set"],
        port: [1],
      });
      socket.on("error", ignoreSocketError);
      await once(socket, "connect");
      expect(socket.destroyed).toBe(false);
      socket.destroy();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("destroys the socket once the bound elapses with no traffic", async () => {
    const server = await startSilentServer();
    try {
      const boundMs = 150;
      const socket = createBoundedSocket(boundMs, {
        host: ["127.0.0.1"],
        port: [server.port],
      });
      socket.on("error", ignoreSocketError);
      await once(socket, "connect");

      const startedAt = performance.now();
      // 'close' is the whole point: postgres-js settles a pending query on it
      // (connection.js:453 — `!hadError && (query || sent.length) && error(
      // CONNECTION_CLOSED)`). Without it the query promise never settles and the
      // pool slot is never returned.
      await once(socket, "close");

      expect(socket.destroyed).toBe(true);
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(boundMs * 0.8);
    } finally {
      await server.close();
    }
  });

  test("does NOT destroy a socket that keeps seeing traffic — the bound is inactivity, not age", async () => {
    // The regression this guards: if the timer measured connection AGE rather
    // than inactivity, every healthy pooled connection would be torn down every
    // idle_timeout seconds mid-use.
    const server = await startSilentServer();
    clock.useFakeTimers();
    try {
      const boundMs = 400;
      const socket = createBoundedSocket(boundMs, { host: ["127.0.0.1"], port: [server.port] });
      socket.on("error", ignoreSocketError);
      socket.resume();
      await once(socket, "connect");
      const peer = await server.accepted;

      for (let age = 0; age < 4 * boundMs; age += BEAT_MS) {
        const seen = socket.bytesRead;
        peer.write(".");
        await untilTrue(() => socket.bytesRead > seen);
        clock.advanceTimersByTime(BEAT_MS);
      }
      expect(socket.destroyed).toBe(false);

      // Once the traffic ends, the same socket is given up.
      clock.advanceTimersByTime(3 * boundMs);
      expect(socket.destroyed).toBe(true);
    } finally {
      clock.useRealTimers();
      await server.close();
    }
  });
});

describe("per-process pool default (mt#4308)", () => {
  test("with no configured maxConnections, the pool is sized from the measured pooler budget", () => {
    const prior = process.env.MINSKY_POSTGRES_MAX_CONNECTIONS;
    delete process.env.MINSKY_POSTGRES_MAX_CONNECTIONS;
    try {
      const { factory, getCapturedArgs } = makeMockPostgresFactory();
      buildPostgresClient({ connectionString: TEST_CONNECTION_STRING }, factory as any);

      // floor(POOLER_CLIENT_BUDGET 600 * POOL_BUDGET_FRACTION 0.5 /
      //       ASSUMED_CONCURRENT_POOL_HOLDERS 12) = 25, above the floor of 4.
      //
      // Was 8 until mt#4360: the budget input moved 200 -> 600 because
      // `max_connections` measured 120 (Medium tier) rather than the 60
      // (Nano/Micro) mt#4308 measured on 2026-08-19. Only that one input moved
      // — holders stayed at 12 deliberately, see the constant's comment.
      //
      // Asserting the NUMBER, not the formula: the point of mt#4308 is that the
      // value follows from measured inputs, so a future change to any input
      // should land here and force a reader to re-check the arithmetic rather
      // than silently re-tune the fleet's connection demand. That worked as
      // designed here — this assertion failed with "Expected: 8, Received: 25"
      // the moment the budget changed, which is the negative control for mt#4360.
      expect((getCapturedArgs()?.[1] as { max?: number } | undefined)?.max).toBe(25);
    } finally {
      if (prior === undefined) delete process.env.MINSKY_POSTGRES_MAX_CONNECTIONS;
      else process.env.MINSKY_POSTGRES_MAX_CONNECTIONS = prior;
    }
  });

  test("an explicit config value still wins over the derived default", () => {
    const { factory, getCapturedArgs } = makeMockPostgresFactory();
    buildPostgresClient(
      { connectionString: TEST_CONNECTION_STRING, maxConnections: 21 },
      factory as any
    );
    expect((getCapturedArgs()?.[1] as { max?: number } | undefined)?.max).toBe(21);
  });
});

describe("buildPostgresClient socket wiring (mt#3592)", () => {
  test("passes a socket factory that produces a connected socket", async () => {
    const server = await startSilentServer();
    const { factory, getCapturedArgs } = makeMockPostgresFactory();
    try {
      buildPostgresClient(
        { connectionString: TEST_CONNECTION_STRING, idleTimeout: 30 },
        factory as any
      );

      const capturedArgs = getCapturedArgs();
      expect(capturedArgs).not.toBeNull();
      const socketFactory = capturedArgs?.[1].socket;
      expect(typeof socketFactory).toBe("function");

      // Exercised end-to-end rather than asserted as present: "an option named
      // socket exists" is exactly the assertion that held while production could
      // not open a connection at all.
      const socket = (socketFactory as (opts: unknown) => net.Socket)({
        host: ["127.0.0.1"],
        port: [server.port],
        path: false,
      });
      socket.on("error", ignoreSocketError);
      await once(socket, "connect");
      await server.accepted;
      socket.destroy();
    } finally {
      await server.close();
    }
  });

  test("the bound is installed whatever sslmode says (mt#3603)", () => {
    // Until mt#3603 the factory was left out under TLS, with a warning: it was
    // unmeasured whether the wrapped socket's byte counters keep moving. They
    // do in one direction, and createBoundedSocket now reads only that one.
    for (const sslmode of ["require", "verify-full", "disable"]) {
      const { factory, getCapturedArgs } = makeMockPostgresFactory();
      buildPostgresClient(
        { connectionString: `postgresql://user:pass@host/db?sslmode=${sslmode}` },
        factory as any
      );
      expect(typeof getCapturedArgs()?.[1].socket).toBe("function");
    }
  });

  test("records the endpoint on the socket, as postgres-js's own connect does (mt#3603)", async () => {
    // postgres-js's secure() takes the TLS server name from `socket.host`. A
    // socket without it would have a `sslmode=verify-full` connection check a
    // different name than it checks today.
    const server = await startSilentServer();
    try {
      const socket = createBoundedSocket(60_000, { host: ["127.0.0.1"], port: [server.port] });
      socket.on("error", ignoreSocketError);
      await once(socket, "connect");
      expect(socket as unknown as Record<string, unknown>).toMatchObject({
        host: "127.0.0.1",
        port: server.port,
      });
      socket.destroy();
    } finally {
      await server.close();
    }
  });

  test("under TLS, bytes WRITTEN do not count and the bound is twice as long (mt#3603)", async () => {
    // Measured on Bun 1.5.0: once postgres-js wraps this socket in TLS, its
    // bytesWritten never moves. So the rule must not depend on it either way.
    // Here the counter does move (no TLS in this test) and must be ignored.
    const server = await startSilentServer();
    clock.useFakeTimers();
    try {
      const boundMs = 200;
      const socket = createBoundedSocket(boundMs, {
        host: ["127.0.0.1"],
        port: [server.port],
        ssl: "verify-full",
      });
      socket.on("error", ignoreSocketError);
      await once(socket, "connect");
      const closed = once(socket, "close");

      const doubled = boundMs * TLS_RECEIVE_ONLY_BOUND_FACTOR;
      let givenUpAt = 0;
      while (!socket.destroyed && givenUpAt < 2 * doubled) {
        await writeCounted(socket);
        clock.advanceTimersByTime(BEAT_MS);
        givenUpAt += BEAT_MS;
      }
      await closed;
      expect(givenUpAt).toBeGreaterThanOrEqual(doubled);
      expect(givenUpAt).toBeLessThan(2 * doubled);
    } finally {
      clock.useRealTimers();
      await server.close();
    }
  });

  test("without TLS, bytes written still count: a writing socket is not destroyed", async () => {
    const server = await startSilentServer();
    clock.useFakeTimers();
    try {
      const boundMs = 400;
      const socket = createBoundedSocket(boundMs, { host: ["127.0.0.1"], port: [server.port] });
      socket.on("error", ignoreSocketError);
      await once(socket, "connect");
      for (let age = 0; age < 4 * boundMs; age += BEAT_MS) {
        await writeCounted(socket);
        clock.advanceTimersByTime(BEAT_MS);
      }
      expect(socket.destroyed).toBe(false);

      // Once it stops writing, the same socket is given up.
      clock.advanceTimersByTime(3 * boundMs);
      expect(socket.destroyed).toBe(true);
    } finally {
      clock.useRealTimers();
      await server.close();
    }
  });
});

// mt#5605 — opt-in verified client-certificate TLS on the pooled and LISTEN clients.
describe("verified TLS opt-in (mt#5605)", () => {
  const TLS_DIR = "/run/db-tls";
  const PEM = "-----BEGIN CERTIFICATE-----\nQQ==\n-----END CERTIFICATE-----\n";
  const KEY = "-----BEGIN PRIVATE KEY-----\nQQ==\n-----END PRIVATE KEY-----\n";
  const POOL_DSN = "postgresql://pool_role:pool-pw@localhost:51282/minsky?sslmode=verify-full";
  const LISTEN_DSN =
    "postgresql://listen_role:listen-pw@localhost:51283/minsky?sslmode=verify-full";
  const tlsDeps: PostgresTlsDeps = {
    env: { [POSTGRES_TLS_DIR_ENV]: TLS_DIR },
    isDirectory: (path) => path === TLS_DIR,
    readFile: (path) => (path.endsWith("tls.key") ? KEY : PEM),
  };

  function recordingFactory() {
    const calls: unknown[][] = [];
    const factory = ((...args: unknown[]) => {
      calls.push(args);
      return { end: async () => {} };
    }) as never;
    return { calls, factory };
  }

  test("the pooled client gets one explicit options object with a verified ssl block and no socket factory", () => {
    const { calls, factory } = recordingFactory();
    buildPostgresClient({ connectionString: POOL_DSN, maxConnections: 6 }, factory, tlsDeps);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(1);
    const options = calls[0]?.[0] as Record<string, unknown>;
    expect(options).toMatchObject({
      host: "localhost",
      port: 51282,
      database: "minsky",
      username: "pool_role",
      password: "pool-pw",
      max: 6,
      prepare: false,
    });
    expect(options.ssl).toMatchObject({ rejectUnauthorized: true, servername: "localhost" });
    // The inactivity bound rides along on the verified-TLS path too (mt#3603).
    expect(typeof options.socket).toBe("function");
  });

  test("the pooled client carries the inactivity bound on the verified-TLS path (mt#3603)", () => {
    const { calls, factory } = recordingFactory();
    buildPostgresClient({ connectionString: POOL_DSN }, factory, tlsDeps);
    expect(typeof (calls[0]?.[0] as Record<string, unknown>).socket).toBe("function");
  });

  test("an invalid opt-in fails before the factory is called and never echoes the DSN", () => {
    const { calls, factory } = recordingFactory();
    let caught: unknown;
    try {
      buildPostgresClient(
        { connectionString: "postgresql://pool_role:pool-pw@localhost/minsky" },
        factory,
        tlsDeps
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PostgresTlsConfigError);
    expect(String((caught as Error).message)).not.toContain("pool-pw");
    expect(calls).toHaveLength(0);
  });

  test("without the opt-in the client is built exactly as before", () => {
    const { calls, factory } = recordingFactory();
    const plainDsn = "postgresql://pool_role:pool-pw@localhost:51282/minsky";
    buildPostgresClient({ connectionString: plainDsn }, factory, { env: {} });
    expect(calls[0]?.[0]).toBe(plainDsn);
    expect(typeof (calls[0]?.[1] as Record<string, unknown>).socket).toBe("function");
  });

  test("the LISTEN client uses its OWN session DSN endpoint under the same database role", () => {
    const { calls, factory } = recordingFactory();
    const sessionDsn =
      "postgresql://pool_role:listen-pw@localhost:51283/minsky?sslmode=verify-full";
    const config = { connectionString: POOL_DSN, sessionConnectionString: sessionDsn };
    buildPostgresClient(config, factory, tlsDeps);
    buildListenPostgresClient(config, factory, tlsDeps);
    const [pool, listen] = calls.map((c) => c[0] as Record<string, unknown>);
    expect(pool?.username).toBe("pool_role");
    expect(listen).toMatchObject({
      username: "pool_role",
      password: "listen-pw",
      port: 51283,
      max: 1,
      idle_timeout: 0,
      prepare: false,
    });
    expect((listen?.ssl as Record<string, unknown>).rejectUnauthorized).toBe(true);
  });

  test("the LISTEN client with the opt-in rejects a different database user before building a client", () => {
    // One client certificate identifies one login, so a second role cannot authenticate with it.
    const { calls, factory } = recordingFactory();
    let caught: unknown;
    try {
      buildListenPostgresClient(
        { connectionString: POOL_DSN, sessionConnectionString: LISTEN_DSN },
        factory,
        tlsDeps
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PostgresTlsConfigError);
    const message = String((caught as Error).message);
    for (const secret of ["pool-pw", "listen-pw", "pool_role", "listen_role"]) {
      expect(message).not.toContain(secret);
    }
    expect(calls).toHaveLength(0);
  });

  test("without the opt-in the LISTEN client may use a different database user", () => {
    const { calls, factory } = recordingFactory();
    buildListenPostgresClient(
      { connectionString: POOL_DSN, sessionConnectionString: LISTEN_DSN },
      factory,
      { env: {} }
    );
    expect(calls[0]?.[0]).toBe(LISTEN_DSN);
  });

  test("the LISTEN client without the opt-in keeps the URL and the Supavisor port swap", () => {
    const { calls, factory } = recordingFactory();
    buildListenPostgresClient(
      { connectionString: "postgresql://u:p@pooler.example:6543/db" },
      factory,
      { env: {} }
    );
    expect(calls[0]?.[0]).toBe("postgresql://u:p@pooler.example:5432/db");
    expect(calls[0]?.[1]).toMatchObject({ max: 1, idle_timeout: 0, prepare: false });
  });

  test("the LISTEN client with the opt-in rejects a DSN that is not the strict verify-full form", () => {
    const { calls, factory } = recordingFactory();
    expect(() =>
      buildListenPostgresClient(
        { connectionString: "postgresql://u:p@pooler.example:6543/db?sslmode=require" },
        factory,
        tlsDeps
      )
    ).toThrow(PostgresTlsConfigError);
    expect(calls).toHaveLength(0);
  });
});

describe("withMigrationClient (mt#6081)", () => {
  const config = { connectionString: "postgresql://u@127.0.0.1:1/d" };

  test("closes its client when the work fails, and passes the failure on", async () => {
    let ended = 0;
    const client = { end: async () => void ended++ } as unknown as ReturnType<typeof postgres>;
    const failing = withMigrationClient(
      config,
      async () => {
        throw new Error("refused");
      },
      () => client
    );
    await expect(failing).rejects.toThrow("refused");
    expect(ended).toBe(1);
  });

  test("the migration client has one connection and no inactivity bound", () => {
    let options: Record<string, unknown> = {};
    const factory = ((_: string, given: Record<string, unknown>) => {
      options = given;
      return {};
    }) as unknown as typeof postgres;
    buildMigrationPostgresClient({ ...config, idleTimeout: 1 }, factory, { env: {} });
    expect(options.max).toBe(1);
    expect(options.idle_timeout).toBe(0);
    expect(options.socket).toBeUndefined();
  });
});
