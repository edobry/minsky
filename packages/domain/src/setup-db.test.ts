/**
 * Tests for the `minsky setup db` onboarding orchestration (mt#2429).
 *
 * Execution evidence: `bun test packages/domain/src/setup-db.test.ts`
 * exercises the pure helpers (string validation, masking, Docker one-liner)
 * and `runSetupDbConfigure` across its success path and every failure branch
 * (validate / connectivity / config-write / migrate / verify) using injected
 * deps — no live database required.
 */

import { describe, test, expect } from "bun:test";
import {
  validatePostgresConnectionString,
  maskConnectionString,
  buildDockerPostgresOneLiner,
  dockerLocalConnectionString,
  runSetupDbConfigure,
  resolveExistingPostgresConnection,
  PERSISTENCE_BACKEND_KEY,
  PERSISTENCE_CONNECTION_STRING_KEY,
  type SetupDbDeps,
  type ResolveExistingConnectionDeps,
} from "./setup-db";
import { PGVECTOR_DOCKER_IMAGE, PLAIN_POSTGRES_IMAGE } from "./persistence/pgvector-preflight";

const GOOD = "postgresql://postgres:secret@localhost:5432/postgres";
const CONFIG_PATH = "/tmp/config.yaml";

/** Build deps that record config writes and let each step be overridden. */
function makeDeps(overrides: Partial<SetupDbDeps> = {}): {
  deps: SetupDbDeps;
  writes: Array<{ key: string; value: unknown }>;
} {
  const writes: Array<{ key: string; value: unknown }> = [];
  const deps: SetupDbDeps = {
    configWriter: {
      async setConfigValue(key: string, value: unknown) {
        writes.push({ key, value });
        return { success: true, filePath: CONFIG_PATH };
      },
    },
    verifyConnectivity: async () => ({ ok: true }),
    runMigrations: async () => ({ success: true }),
    getStatus: async () => ({ pendingCount: 0, appliedCount: 3 }),
    // Default: no-op stub. Real `provisionProjectRow` touches git + a live DB
    // connection; tests that aren't specifically exercising mt#2934's
    // provisioning call must not trigger that chain.
    provisionProjectRow: async () => ({ provisioned: false }),
    ...overrides,
  };
  return { deps, writes };
}

describe("validatePostgresConnectionString", () => {
  test("accepts postgres:// and postgresql:// URLs", () => {
    expect(validatePostgresConnectionString(GOOD).ok).toBe(true);
    expect(validatePostgresConnectionString("postgres://u:p@db.example.com:5432/x").ok).toBe(true);
  });

  test("rejects empty / whitespace", () => {
    expect(validatePostgresConnectionString("").ok).toBe(false);
    expect(validatePostgresConnectionString("   ").ok).toBe(false);
  });

  test("rejects a non-URL", () => {
    expect(validatePostgresConnectionString("not a url").ok).toBe(false);
  });

  test("rejects a non-postgres scheme", () => {
    const r = validatePostgresConnectionString("http://localhost:5432/x");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("scheme");
  });

  test("rejects a URL without a host", () => {
    // postgres:///dbname has no host
    expect(validatePostgresConnectionString("postgres:///dbname").ok).toBe(false);
  });
});

describe("maskConnectionString", () => {
  test("masks user and password", () => {
    expect(maskConnectionString(GOOD)).toBe("postgresql://***:***@localhost:5432/postgres");
  });

  test("masks when the username is empty (PR #1666)", () => {
    expect(maskConnectionString("postgresql://:secret@host:5432/db")).toBe(
      "postgresql://***:***@host:5432/db"
    );
  });

  test("masks when the password is empty", () => {
    expect(maskConnectionString("postgresql://user:@host/db")).toBe("postgresql://***:***@host/db");
  });

  test("leaves a credential-less URI unchanged", () => {
    expect(maskConnectionString("postgresql://host:5432/db")).toBe("postgresql://host:5432/db");
  });

  test("masks an embedded connection string inside a longer error message", () => {
    const msg = 'connection refused for "postgresql://admin:hunter2@db:5432/x" — retry';
    expect(maskConnectionString(msg)).toBe(
      'connection refused for "postgresql://***:***@db:5432/x" — retry'
    );
  });

  // mt#4910. The `g` flag is the one property ALL SIX inline copies dropped, and
  // the case above cannot catch it — a single embedded string is masked by a
  // non-global regex too. A driver error can name more than one connection
  // (a failover retry, a pool reporting several members), and the second one
  // survived every hand-rolled copy.
  test("masks EVERY occurrence, not just the first", () => {
    const msg =
      'failed for "postgresql://a:secret1@h1/db1"; retrying "postgresql://b:secret2@h2/db2"';
    expect(maskConnectionString(msg)).toBe(
      'failed for "postgresql://***:***@h1/db1"; retrying "postgresql://***:***@h2/db2"'
    );
  });
});

describe("buildDockerPostgresOneLiner / dockerLocalConnectionString", () => {
  test("one-liner embeds the password and pins the pgvector image", () => {
    const line = buildDockerPostgresOneLiner("hunter2");
    // Quote the value so a shell preserves the supplied password as one argument.
    expect(line).toContain("POSTGRES_PASSWORD='hunter2'");
    expect(line).toContain(PGVECTOR_DOCKER_IMAGE);
    expect(line).toContain("minsky-pgdata");
  });

  test("publishes only one port on IPv4 loopback", () => {
    const line = buildDockerPostgresOneLiner("synthetic");
    // The old unqualified mapping relied on the Docker daemon's default bind address.
    const args = line.split(/\s+/);
    expect(args.filter((arg) => /^(-[pP]|--publish)/.test(arg))).toEqual(["-p"]);
    expect(args[args.indexOf("-p") + 1]).toBe("127.0.0.1:5432:5432");
  });

  // mt#5016. The assertion that matters is the NEGATIVE one: a plain
  // `postgres:NN` image does not ship pgvector, so the wizard printing it hands
  // a new user a container that cannot run the migrations the wizard itself is
  // about to run. Derived from PLAIN_POSTGRES_IMAGE rather than written out, so
  // a version bump moves the assertion with the constant (PR #3678 R1) — and it
  // still discriminates, because `pgvector/pgvector:pgNN` never contains the
  // substring `postgres:NN`.
  test("does NOT print a plain postgres image, which cannot run the migrations", () => {
    expect(buildDockerPostgresOneLiner("hunter2")).not.toContain(PLAIN_POSTGRES_IMAGE);
  });

  test("local connection string matches the one-liner password", () => {
    // Use the published IPv4 address because localhost can resolve to IPv6.
    expect(dockerLocalConnectionString("hunter2")).toBe(
      "postgresql://postgres:hunter2@127.0.0.1:5432/postgres"
    );
  });

  const punctuation = "a'b%# @:/?";

  test("quotes punctuation as part of the same shell argument", () => {
    const line = buildDockerPostgresOneLiner(punctuation);

    expect(line.includes("POSTGRES_PASSWORD='a'\\''b%# @:/?' ")).toBe(true);
  });

  test("connects to the published port and preserves reserved URL characters", () => {
    const connection = dockerLocalConnectionString(punctuation);
    expect(connection.includes(punctuation)).toBe(false);
    const url = new URL(connection);
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.port).toBe("5432");
    expect(decodeURIComponent(url.password) === punctuation).toBe(true);
    const line = buildDockerPostgresOneLiner(punctuation);
    expect(line.includes(`-p ${url.host}:${url.port} `)).toBe(true);
  });
});

describe("runSetupDbConfigure", () => {
  test("success path: validate → connectivity → write → migrate → verify", async () => {
    const { deps, writes } = makeDeps();
    const result = await runSetupDbConfigure(GOOD, deps);

    expect(result.success).toBe(true);
    expect(result.appliedCount).toBe(3);
    expect(result.pendingCount).toBe(0);
    expect(result.configPath).toBe(CONFIG_PATH);
    // backend is written FIRST (schema requires it), then the connection string.
    expect(writes.map((w) => w.key)).toEqual([
      PERSISTENCE_BACKEND_KEY,
      PERSISTENCE_CONNECTION_STRING_KEY,
    ]);
    expect(writes[0]?.value).toBe("postgres");
    expect(writes[1]?.value).toBe(GOOD);
  });

  test("invalid string fails at validate with no config writes", async () => {
    const { deps, writes } = makeDeps();
    const result = await runSetupDbConfigure("nope", deps);
    expect(result.success).toBe(false);
    expect(result.failedStep).toBe("validate");
    expect(writes).toHaveLength(0);
  });

  test("connectivity failure stops before any config write", async () => {
    const { deps, writes } = makeDeps({
      verifyConnectivity: async () => ({ ok: false, error: "ECONNREFUSED" }),
    });
    const result = await runSetupDbConfigure(GOOD, deps);
    expect(result.success).toBe(false);
    expect(result.failedStep).toBe("connectivity");
    expect(result.message).toContain("ECONNREFUSED");
    expect(writes).toHaveLength(0);
  });

  test("config-write failure surfaces failedStep config-write", async () => {
    const { deps } = makeDeps({
      configWriter: {
        async setConfigValue() {
          return { success: false, filePath: CONFIG_PATH, error: "Validation failed" };
        },
      },
    });
    const result = await runSetupDbConfigure(GOOD, deps);
    expect(result.success).toBe(false);
    expect(result.failedStep).toBe("config-write");
  });

  test("migration failure surfaces failedStep migrate (config already written)", async () => {
    const { deps, writes } = makeDeps({
      runMigrations: async () => {
        throw new Error("relation already exists");
      },
    });
    const result = await runSetupDbConfigure(GOOD, deps);
    expect(result.success).toBe(false);
    expect(result.failedStep).toBe("migrate");
    expect(result.message).toContain("relation already exists");
    // Config was written before the migrate attempt.
    expect(writes).toHaveLength(2);
  });

  test("pending migrations after migrate surface failedStep verify", async () => {
    const { deps } = makeDeps({
      getStatus: async () => ({ pendingCount: 2, appliedCount: 1 }),
    });
    const result = await runSetupDbConfigure(GOOD, deps);
    expect(result.success).toBe(false);
    expect(result.failedStep).toBe("verify");
    expect(result.pendingCount).toBe(2);
  });

  describe("project-row provisioning wiring (mt#2934)", () => {
    test("success path calls provisionProjectRow with the connection string", async () => {
      const calls: string[] = [];
      const { deps } = makeDeps({
        provisionProjectRow: async (cs) => {
          calls.push(cs);
          return { provisioned: true, slug: "owner/repo" };
        },
      });
      const result = await runSetupDbConfigure(GOOD, deps);

      expect(result.success).toBe(true);
      expect(calls).toEqual([GOOD]);
    });

    test("provisioning is NOT attempted when the connectivity step fails", async () => {
      const calls: string[] = [];
      const { deps } = makeDeps({
        verifyConnectivity: async () => ({ ok: false, error: "ECONNREFUSED" }),
        provisionProjectRow: async (cs) => {
          calls.push(cs);
          return { provisioned: true };
        },
      });
      await runSetupDbConfigure(GOOD, deps);

      expect(calls).toHaveLength(0);
    });

    test("provisioning is NOT attempted when migrations fail", async () => {
      const calls: string[] = [];
      const { deps } = makeDeps({
        runMigrations: async () => {
          throw new Error("migration runner unavailable");
        },
        provisionProjectRow: async (cs) => {
          calls.push(cs);
          return { provisioned: true };
        },
      });
      await runSetupDbConfigure(GOOD, deps);

      expect(calls).toHaveLength(0);
    });

    test("provisioning is NOT attempted when pending migrations remain after migrate", async () => {
      const calls: string[] = [];
      const { deps } = makeDeps({
        getStatus: async () => ({ pendingCount: 1, appliedCount: 2 }),
        provisionProjectRow: async (cs) => {
          calls.push(cs);
          return { provisioned: true };
        },
      });
      await runSetupDbConfigure(GOOD, deps);

      expect(calls).toHaveLength(0);
    });

    test("a provisioning failure does not fail the overall setup db run", async () => {
      const { deps } = makeDeps({
        provisionProjectRow: async () => {
          throw new Error("boom");
        },
      });

      // provisionProjectRow never throws in production (it catches
      // internally and returns { provisioned: false }); this test proves the
      // defense-in-depth try/catch at the call site ALSO holds even if a dep
      // override throws — an already-successful `setup db` run must not be
      // reported as failed just because opportunistic provisioning errored.
      const result = await runSetupDbConfigure(GOOD, deps);
      expect(result.success).toBe(true);
    });
  });
});

describe("resolveExistingPostgresConnection (mt#2502)", () => {
  function makeResolveDeps(
    overrides: Partial<ResolveExistingConnectionDeps> = {}
  ): ResolveExistingConnectionDeps {
    return {
      loadConfig: async () => ({ effectiveValues: {} }),
      verifyConnectivity: async () => ({ ok: true }),
      ...overrides,
    };
  }

  test("nothing resolves: returns found: false and never probes connectivity", async () => {
    let connectivityCalls = 0;
    const deps = makeResolveDeps({
      verifyConnectivity: async () => {
        connectivityCalls += 1;
        return { ok: true };
      },
    });

    const result = await resolveExistingPostgresConnection(deps);

    expect(result).toEqual({ found: false });
    expect(connectivityCalls).toBe(0);
  });

  test("resolves from user config: reports source label and connectivity ok", async () => {
    const deps = makeResolveDeps({
      loadConfig: async () => ({
        effectiveValues: {
          [PERSISTENCE_CONNECTION_STRING_KEY]: {
            value: GOOD,
            source: "user",
            path: PERSISTENCE_CONNECTION_STRING_KEY,
          },
        },
      }),
    });

    const result = await resolveExistingPostgresConnection(deps);

    expect(result.found).toBe(true);
    expect(result.connectionString).toBe(GOOD);
    expect(result.sourceName).toBe("user");
    expect(result.source).toContain("user config");
    expect(result.connectivity).toEqual({ ok: true });
  });

  test("'user' source label respects an overridden XDG_CONFIG_HOME, not a hardcoded ~/.config path (PR #2084 R2)", async () => {
    const original = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = "/tmp/mt2502-xdg-test";
    try {
      const deps = makeResolveDeps({
        loadConfig: async () => ({
          effectiveValues: {
            [PERSISTENCE_CONNECTION_STRING_KEY]: {
              value: GOOD,
              source: "user",
              path: PERSISTENCE_CONNECTION_STRING_KEY,
            },
          },
        }),
      });

      const result = await resolveExistingPostgresConnection(deps);

      // Reflects the OVERRIDDEN XDG_CONFIG_HOME, proving the label is resolved dynamically
      // via getUserConfigDir() rather than a hardcoded literal that would ignore this env var.
      expect(result.source).toBe("user config (/tmp/mt2502-xdg-test/minsky/config.yaml)");
      expect(result.source).not.toContain("~/.config/minsky/config.yaml");
    } finally {
      if (original === undefined) {
        delete process.env.XDG_CONFIG_HOME;
      } else {
        process.env.XDG_CONFIG_HOME = original;
      }
    }
  });

  test("resolves from repo (project) config: source label reflects repo config", async () => {
    const deps = makeResolveDeps({
      loadConfig: async () => ({
        effectiveValues: {
          [PERSISTENCE_CONNECTION_STRING_KEY]: {
            value: GOOD,
            source: "project",
            path: PERSISTENCE_CONNECTION_STRING_KEY,
          },
        },
      }),
    });

    const result = await resolveExistingPostgresConnection(deps);

    expect(result.found).toBe(true);
    expect(result.sourceName).toBe("project");
    expect(result.source).toContain("repo config");
  });

  test("resolves from environment: source label reflects environment variable", async () => {
    const deps = makeResolveDeps({
      loadConfig: async () => ({
        effectiveValues: {
          [PERSISTENCE_CONNECTION_STRING_KEY]: {
            value: GOOD,
            source: "environment",
            path: PERSISTENCE_CONNECTION_STRING_KEY,
          },
        },
      }),
    });

    const result = await resolveExistingPostgresConnection(deps);

    expect(result.found).toBe(true);
    expect(result.sourceName).toBe("environment");
    expect(result.source).toBe("environment variable");
  });

  test("resolves but connectivity check fails: found stays true, connectivity carries the error", async () => {
    const deps = makeResolveDeps({
      loadConfig: async () => ({
        effectiveValues: {
          [PERSISTENCE_CONNECTION_STRING_KEY]: {
            value: GOOD,
            source: "user",
            path: PERSISTENCE_CONNECTION_STRING_KEY,
          },
        },
      }),
      verifyConnectivity: async () => ({ ok: false, error: "ECONNREFUSED" }),
    });

    const result = await resolveExistingPostgresConnection(deps);

    expect(result.found).toBe(true);
    expect(result.connectivity).toEqual({ ok: false, error: "ECONNREFUSED" });
  });

  test("empty/whitespace-only resolved value is treated as not found", async () => {
    const deps = makeResolveDeps({
      loadConfig: async () => ({
        effectiveValues: {
          [PERSISTENCE_CONNECTION_STRING_KEY]: {
            value: "   ",
            source: "user",
            path: PERSISTENCE_CONNECTION_STRING_KEY,
          },
        },
      }),
    });

    const result = await resolveExistingPostgresConnection(deps);

    expect(result).toEqual({ found: false });
  });
});
