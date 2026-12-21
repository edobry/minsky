import { describe, expect, test } from "bun:test";
import {
  POSTGRES_REQUIRE_SYNC_COMMIT_ENV,
  PostgresSyncCommitConfigError,
  assertSyncCommitProfile,
  isSyncCommitRequired,
} from "./postgres-sync-commit";
import {
  POSTGRES_TLS_DIR_ENV,
  createPostgresClientWithOptionalTls,
  resolvePostgresTlsConnection,
  type PostgresTlsDeps,
} from "./postgres-tls";

const SYNC_OPTION = "-c synchronous_commit=on";
const TLS_DIR = "/run/db-tls";
const PEM = (n: string) => `-----BEGIN ${n}-----\nQQ==\n-----END ${n}-----\n`;
const DSN = "postgresql://app_user:pw-secret@localhost:51282/minsky?sslmode=verify-full";

function deps(env: Record<string, string | undefined>): PostgresTlsDeps {
  return {
    env,
    isDirectory: (p) => p === TLS_DIR,
    readFile: (p) => (p.endsWith("tls.key") ? PEM("PRIVATE KEY") : PEM("CERTIFICATE")),
  };
}

const MANAGED = {
  [POSTGRES_TLS_DIR_ENV]: TLS_DIR,
  [POSTGRES_REQUIRE_SYNC_COMMIT_ENV]: "true",
};

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PostgresSyncCommitConfigError);
    return (error as Error).message;
  }
  throw new Error("expected throw");
}

describe("isSyncCommitRequired", () => {
  test("unset and false do not participate", () => {
    expect(isSyncCommitRequired({})).toBe(false);
    expect(isSyncCommitRequired({ [POSTGRES_REQUIRE_SYNC_COMMIT_ENV]: "false" })).toBe(false);
  });
  test("true participates", () => {
    expect(isSyncCommitRequired(MANAGED)).toBe(true);
  });
  test.each(["1", "TRUE", "yes", "", " true"])("rejects invalid flag %p", (value) => {
    expect(() => isSyncCommitRequired({ [POSTGRES_REQUIRE_SYNC_COMMIT_ENV]: value })).toThrow(
      PostgresSyncCommitConfigError
    );
  });
});

describe("assertSyncCommitProfile", () => {
  test("is a no-op for nonparticipating installs, even with overrides present", () => {
    expect(() =>
      assertSyncCommitProfile({
        env: { PGOPTIONS: "-c synchronous_commit=off" },
        options: { connection: { synchronous_commit: "off" } },
      })
    ).not.toThrow();
  });
  test("rejects a missing TLS opt-in", () => {
    const msg = messageOf(() =>
      assertSyncCommitProfile({ env: { [POSTGRES_REQUIRE_SYNC_COMMIT_ENV]: "true" } })
    );
    expect(msg).toContain(POSTGRES_TLS_DIR_ENV);
  });
  test("accepts the managed profile", () => {
    expect(() => assertSyncCommitProfile({ env: MANAGED, options: { max: 2 } })).not.toThrow();
  });
  test.each([
    SYNC_OPTION,
    "-csynchronous_commit=on",
    "--synchronous_commit=on",
    "-c SYNCHRONOUS-COMMIT=on",
  ])("rejects PGOPTIONS %p", (value) => {
    expect(() => assertSyncCommitProfile({ env: { ...MANAGED, PGOPTIONS: value } })).toThrow(
      PostgresSyncCommitConfigError
    );
  });
  test("accepts unrelated PGOPTIONS", () => {
    expect(() =>
      assertSyncCommitProfile({
        env: { ...MANAGED, PGOPTIONS: "-c application_name=synchronous_commit_probe" },
      })
    ).not.toThrow();
    expect(() =>
      assertSyncCommitProfile({ env: { ...MANAGED, PGOPTIONS: "-c statement_timeout=5000" } })
    ).not.toThrow();
  });
  test("rejects a startup override even when it requests a safe value", () => {
    // A startup override would mask role-default drift the login guard must see.
    expect(() =>
      assertSyncCommitProfile({
        env: MANAGED,
        options: { connection: { synchronous_commit: "on" } },
      })
    ).toThrow(PostgresSyncCommitConfigError);
    expect(() =>
      assertSyncCommitProfile({
        env: MANAGED,
        options: { connection: { Synchronous_Commit: "remote_apply" } },
      })
    ).toThrow(PostgresSyncCommitConfigError);
  });
  test.each(["options", "user", "database", "role", "event_triggers"])(
    "rejects a connection override for %s",
    (key) => {
      expect(() =>
        assertSyncCommitProfile({
          env: MANAGED,
          options: { connection: { [key]: SYNC_OPTION } },
        })
      ).toThrow(PostgresSyncCommitConfigError);
    }
  );
  test("other startup parameters are allowed", () => {
    expect(() =>
      assertSyncCommitProfile({
        env: MANAGED,
        options: { connection: { statement_timeout: 30000 } },
      })
    ).not.toThrow();
  });
  test("diagnostics carry no DSN or secret", () => {
    const msg = messageOf(() =>
      assertSyncCommitProfile({
        env: { ...MANAGED, PGOPTIONS: "-c synchronous_commit=off pw-secret" },
      })
    );
    expect(msg).not.toContain("pw-secret");
    expect(msg).not.toContain("synchronous_commit=off");
  });
});

describe("shared client boundary", () => {
  test("resolve rejects the flag without the TLS opt-in", () => {
    const env = { [POSTGRES_REQUIRE_SYNC_COMMIT_ENV]: "true" };
    expect(() => resolvePostgresTlsConnection(DSN, deps(env))).toThrow(
      PostgresSyncCommitConfigError
    );
  });
  test("resolve rejects PGOPTIONS override under the managed profile", () => {
    const env = { ...MANAGED, PGOPTIONS: SYNC_OPTION };
    expect(() => resolvePostgresTlsConnection(DSN, deps(env))).toThrow(
      PostgresSyncCommitConfigError
    );
  });
  test("resolve rejects an invalid flag value", () => {
    const env = { ...MANAGED, [POSTGRES_REQUIRE_SYNC_COMMIT_ENV]: "maybe" };
    expect(() => resolvePostgresTlsConnection(DSN, deps(env))).toThrow(
      PostgresSyncCommitConfigError
    );
  });
  test("resolve behaves as before for nonparticipating installs", () => {
    expect(resolvePostgresTlsConnection(DSN, deps({}))).toBeNull();
    const tls = resolvePostgresTlsConnection(DSN, deps({ [POSTGRES_TLS_DIR_ENV]: TLS_DIR }));
    expect(tls?.host).toBe("localhost");
  });
  test("client creation refuses before the driver factory is called", () => {
    let called = 0;
    const factory = (() => {
      called += 1;
      return {};
    }) as never;
    expect(() =>
      createPostgresClientWithOptionalTls(
        factory,
        DSN,
        { connection: { synchronous_commit: "on" } },
        deps(MANAGED)
      )
    ).toThrow(PostgresSyncCommitConfigError);
    expect(called).toBe(0);
  });
  test("managed client passes the options through unchanged, adding no override", () => {
    const seen: Record<string, unknown>[] = [];
    const factory = ((opts: Record<string, unknown>) => {
      seen.push(opts);
      return {};
    }) as never;
    createPostgresClientWithOptionalTls(factory, DSN, { max: 3 }, deps(MANAGED));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.max).toBe(3);
    expect(seen[0]?.connection).toBeUndefined();
    expect(JSON.stringify(Object.keys(seen[0] ?? {}))).not.toContain("synchronous");
  });
});
