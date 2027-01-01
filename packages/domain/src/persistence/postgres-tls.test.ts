import { describe, expect, test } from "bun:test";
import {
  POSTGRES_TLS_DIR_ENV,
  PostgresTlsConfigError,
  assertSameDatabaseUser,
  createPostgresClientForTarget,
  createPostgresClientWithOptionalTls,
  registerSelectedPassword,
  resetSelectedPasswordsForTests,
  resolvePostgresTlsConnection,
  type PostgresTlsDeps,
} from "./postgres-tls";

const TLS_DIR = "/run/db-tls";
const PASSWORD = "s3cr3t-pw";
const CA_PEM = "-----BEGIN CERTIFICATE-----\nQ0E=\n-----END CERTIFICATE-----\n";
const CERT_PEM = "-----BEGIN CERTIFICATE-----\nQ0VSVA==\n-----END CERTIFICATE-----\n";
const KEY_PEM = "-----BEGIN PRIVATE KEY-----\nS0VZ\n-----END PRIVATE KEY-----\n";

type Files = Record<string, string | Error>;

function makeDeps(
  env: Record<string, string | undefined>,
  files: Files = {
    [`${TLS_DIR}/ca.crt`]: CA_PEM,
    [`${TLS_DIR}/tls.crt`]: CERT_PEM,
    [`${TLS_DIR}/tls.key`]: KEY_PEM,
  },
  directories: string[] = [TLS_DIR]
): PostgresTlsDeps {
  return {
    env,
    isDirectory: (path) => directories.includes(path),
    readFile: (path) => {
      const entry = files[path];
      if (entry === undefined) throw new Error(`ENOENT: no such file ${path}`);
      if (entry instanceof Error) throw entry;
      return entry;
    },
  };
}

const OPTED_IN = { [POSTGRES_TLS_DIR_ENV]: TLS_DIR };
const LOCAL_DSN = `postgresql://app_user:${PASSWORD}@localhost:51282/minsky?sslmode=verify-full`;
const CLUSTER_DSN = `postgresql://app_user:${PASSWORD}@postgres.local-minsky.svc.cluster.local:5432/minsky?sslmode=verify-full`;

function failureOf(dsn: string, deps: PostgresTlsDeps): PostgresTlsConfigError {
  try {
    resolvePostgresTlsConnection(dsn, deps);
  } catch (error) {
    expect(error).toBeInstanceOf(PostgresTlsConfigError);
    return error as PostgresTlsConfigError;
  }
  throw new Error("expected resolvePostgresTlsConnection to throw");
}

describe("selected passwordless URL (mt#5667)", () => {
  const BARE = "postgresql://minsky_cli@127.0.0.1:5433/minsky?sslmode=verify-full";
  test("the registered password is injected only for the exact passwordless URL", () => {
    resetSelectedPasswordsForTests();
    registerSelectedPassword(BARE, PASSWORD);
    try {
      const ok = resolvePostgresTlsConnection(BARE, makeDeps(OPTED_IN));
      expect(ok?.password).toBe(PASSWORD);
      for (const other of [
        BARE.replace("5433", "5434"),
        BARE.replace("minsky_cli", "other"),
        BARE.replace("/minsky?", "/elsewhere?"),
      ]) {
        expect(failureOf(other, makeDeps(OPTED_IN)).message).toContain("must supply a password");
      }
    } finally {
      resetSelectedPasswordsForTests();
    }
  });
  test("without a registration a passwordless URL is still rejected", () => {
    resetSelectedPasswordsForTests();
    expect(failureOf(BARE, makeDeps(OPTED_IN)).message).toContain("must supply a password");
  });
  test("the client factory receives the injected password, not a URL", () => {
    resetSelectedPasswordsForTests();
    registerSelectedPassword(BARE, PASSWORD);
    try {
      let seen: unknown[] = [];
      const factory = ((...args: unknown[]) => {
        seen = args;
        return {};
      }) as unknown as Parameters<typeof createPostgresClientWithOptionalTls>[0];
      createPostgresClientWithOptionalTls(factory, BARE, {}, makeDeps(OPTED_IN));
      expect(seen).toHaveLength(1);
      expect((seen[0] as { password: string }).password).toBe(PASSWORD);
    } finally {
      resetSelectedPasswordsForTests();
    }
  });
});

describe("resolvePostgresTlsConnection: opt-in absent", () => {
  test("returns null when the env var is not defined, whatever the DSN says", () => {
    expect(resolvePostgresTlsConnection(LOCAL_DSN, makeDeps({}))).toBeNull();
    expect(
      resolvePostgresTlsConnection("postgres://u:p@h/db?sslmode=require&x=1", makeDeps({}))
    ).toBeNull();
    expect(resolvePostgresTlsConnection("not a url", makeDeps({}))).toBeNull();
  });
});

describe("resolvePostgresTlsConnection: accepted DSNs", () => {
  test("maps the local port-forward DSN to an explicit verified connection", () => {
    const result = resolvePostgresTlsConnection(LOCAL_DSN, makeDeps(OPTED_IN));
    expect(result).toEqual({
      host: "localhost",
      port: 51282,
      database: "minsky",
      username: "app_user",
      password: PASSWORD,
      ssl: {
        ca: CA_PEM,
        cert: CERT_PEM,
        key: KEY_PEM,
        rejectUnauthorized: true,
        servername: "localhost",
      },
    });
  });

  test("accepts the in-cluster service name and keeps it as the verified server name", () => {
    const result = resolvePostgresTlsConnection(CLUSTER_DSN, makeDeps(OPTED_IN));
    expect(result?.host).toBe("postgres.local-minsky.svc.cluster.local");
    expect(result?.port).toBe(5432);
    expect(result?.ssl.servername).toBe("postgres.local-minsky.svc.cluster.local");
    expect(result?.ssl.rejectUnauthorized).toBe(true);
  });

  test("defaults the port to 5432 and percent-decodes credentials", () => {
    const result = resolvePostgresTlsConnection(
      "postgresql://we%40ird:p%2Fw%3A@db.internal/minsky?sslmode=verify-full",
      makeDeps(OPTED_IN)
    );
    expect(result?.port).toBe(5432);
    expect(result?.username).toBe("we@ird");
    expect(result?.password).toBe("p/w:");
  });

  test("the postgres:// scheme never falls back to PGPASSWORD", () => {
    const deps = makeDeps({ ...OPTED_IN, PGPASSWORD: "unrelated" });
    expect(
      failureOf("postgres://app_user@db.internal:5432/minsky?sslmode=verify-full", deps).message
    ).toContain("password");
    expect(
      resolvePostgresTlsConnection("postgres://u:p@db.internal/db?sslmode=verify-full", deps)
        ?.password
    ).toBe("p");
  });

  test("an IPv4 loopback address is verified against the localhost name", () => {
    const result = resolvePostgresTlsConnection(
      "postgresql://u:p@127.0.0.1:51282/minsky?sslmode=verify-full",
      makeDeps(OPTED_IN)
    );
    expect(result?.host).toBe("127.0.0.1");
    expect(result?.ssl.servername).toBe("localhost");
  });

  test("rejects non-loopback IPs without an explicit DNS identity", () => {
    expect(
      failureOf("postgresql://u:p@10.1.2.3:5432/minsky?sslmode=verify-full", makeDeps(OPTED_IN))
        .message
    ).toContain("DNS");
  });
});

describe("resolvePostgresTlsConnection: fail closed on the directory option", () => {
  const cases: Array<[string, string]> = [
    ["empty", ""],
    ["blank", "   "],
    ["relative", "run/db-tls"],
    ["dot-relative", "./db-tls"],
    ["NUL-containing", "/run/db-tls\0x"],
    ["not a directory", "/run/other"],
  ];
  for (const [label, value] of cases) {
    test(`${label} value is rejected`, () => {
      const error = failureOf(LOCAL_DSN, makeDeps({ [POSTGRES_TLS_DIR_ENV]: value }));
      expect(error.message).not.toContain(PASSWORD);
      expect(error.message).not.toContain("db-tls");
    });
  }

  test("each missing file is rejected, naming only the fixed file name", () => {
    for (const name of ["ca.crt", "tls.crt", "tls.key"]) {
      const files: Files = {
        [`${TLS_DIR}/ca.crt`]: CA_PEM,
        [`${TLS_DIR}/tls.crt`]: CERT_PEM,
        [`${TLS_DIR}/tls.key`]: KEY_PEM,
      };
      delete files[`${TLS_DIR}/${name}`];
      const error = failureOf(LOCAL_DSN, makeDeps(OPTED_IN, files));
      expect(error.message).toContain(name);
      expect(error.message).not.toContain(TLS_DIR);
    }
  });

  test("unreadable, empty and non-PEM files are rejected without echoing the read error", () => {
    const base: Files = {
      [`${TLS_DIR}/ca.crt`]: CA_PEM,
      [`${TLS_DIR}/tls.crt`]: CERT_PEM,
      [`${TLS_DIR}/tls.key`]: KEY_PEM,
    };
    for (const bad of [new Error(`EACCES ${TLS_DIR}/tls.key`), "", "   \n", "not a pem"]) {
      const error = failureOf(
        LOCAL_DSN,
        makeDeps(OPTED_IN, { ...base, [`${TLS_DIR}/tls.key`]: bad })
      );
      expect(error.message).not.toContain("EACCES");
      expect(error.message).not.toContain(TLS_DIR);
      expect(error.message).not.toContain("not a pem");
    }
  });
});

describe("CLI overlay versus user-config URL (mt#6879)", () => {
  const cliUrl = "postgresql://minsky_cli:s3cr3t-pw@127.0.0.1:5433/minsky?sslmode=verify-full";
  const userUrl = "postgresql://minsky_mcp:s3cr3t-pw@127.0.0.1:5433/minsky";
  const extraParamUrl =
    "postgresql://minsky_mcp:s3cr3t-pw@127.0.0.1:5433/minsky?sslmode=verify-full&application_name=x";

  test("the CLI sslmode form is accepted and a user URL with no query parameter is rejected", () => {
    expect(resolvePostgresTlsConnection(cliUrl, makeDeps(OPTED_IN))?.ssl.servername).toBe(
      "localhost"
    );
    const missing = failureOf(userUrl, makeDeps(OPTED_IN));
    expect(missing.message).toContain(
      "must carry exactly one query parameter, sslmode=verify-full"
    );
    expect(missing.message).not.toContain(userUrl);
    expect(missing.message).not.toContain(PASSWORD);
  });

  test("an extra query parameter is rejected without echoing the connection string", () => {
    const extra = failureOf(extraParamUrl, makeDeps(OPTED_IN));
    expect(extra.message).toContain("must carry exactly one query parameter, sslmode=verify-full");
    expect(extra.message).not.toContain(extraParamUrl);
    expect(extra.message).not.toContain("application_name");
  });

  test("a TLS failure names the connection-string source without printing the string", () => {
    const error = failureOf(userUrl, {
      ...makeDeps(OPTED_IN),
      connectionStringSource: "user",
    });
    expect(error.message).toContain("connection string source: user");
    expect(error.message).not.toContain(userUrl);
    expect(error.message).not.toContain(PASSWORD);
  });
});

describe("resolvePostgresTlsConnection: fail closed on the connection string", () => {
  const base = "postgresql://app_user:s3cr3t-pw@localhost:51282/minsky";
  const rejected: Array<[string, string]> = [
    ["unparseable", "not a url"],
    ["non-postgres scheme", `mysql://app_user:s3cr3t-pw@localhost/minsky?sslmode=verify-full`],
    ["no sslmode", base],
    ["sslmode=require", `${base}?sslmode=require`],
    ["sslmode=verify-ca", `${base}?sslmode=verify-ca`],
    ["sslmode=disable", `${base}?sslmode=disable`],
    ["sslmode=prefer", `${base}?sslmode=prefer`],
    ["repeated sslmode", `${base}?sslmode=verify-full&sslmode=disable`],
    ["sslrootcert", `${base}?sslmode=verify-full&sslrootcert=/etc/ca.pem`],
    ["sslcert", `${base}?sslmode=verify-full&sslcert=/etc/c.pem`],
    ["ssl option", `${base}?sslmode=verify-full&ssl=false`],
    ["host override", `${base}?sslmode=verify-full&host=evil.example`],
    ["application_name", `${base}?sslmode=verify-full&application_name=x`],
    ["fragment", `${base}?sslmode=verify-full#frag`],
    ["multi-host", "postgresql://u:p@a.internal:5432,b.internal:5432/minsky?sslmode=verify-full"],
    ["unix socket host", "postgresql://u:p@%2Fvar%2Frun%2Fpg/minsky?sslmode=verify-full"],
    ["IPv6 host", "postgresql://u:p@[::1]:5432/minsky?sslmode=verify-full"],
    ["no host", "postgresql://u:p@:5432/minsky?sslmode=verify-full"],
    ["port out of range", "postgresql://u:p@localhost:70000/minsky?sslmode=verify-full"],
    ["ambiguous slash", "postgresql://u:p@db.internal/a%2Fb?sslmode=verify-full"],
    ["nul in user", "postgresql://u%00a:p@db.internal/db?sslmode=verify-full"],
    ["raw whitespace", "postgresql://u:p@db.internal/db?sslmode=verify-full "],
    ["no user", "postgresql://localhost:5432/minsky?sslmode=verify-full"],
    ["no database", "postgresql://u:p@localhost:5432/?sslmode=verify-full"],
    ["nested database path", "postgresql://u:p@localhost:5432/a/b?sslmode=verify-full"],
  ];
  for (const [label, dsn] of rejected) {
    test(`${label} is rejected without echoing the connection string`, () => {
      const error = failureOf(dsn, makeDeps(OPTED_IN));
      expect(error.message).not.toContain(PASSWORD);
      expect(error.message).not.toContain("localhost");
      expect(error.message).not.toContain("evil.example");
      expect(error.message).not.toContain("/etc/");
      expect(error.message).not.toContain(CA_PEM.trim());
    });
  }
});

describe("createPostgresClientWithOptionalTls", () => {
  const baseOptions = { max: 3, prepare: false, connect_timeout: 7 };

  function recordingFactory() {
    const calls: unknown[][] = [];
    const factory = ((...args: unknown[]) => {
      calls.push(args);
      return { marker: "client" };
    }) as never;
    return { calls, factory };
  }

  test("without the opt-in, hands the URL and options to the factory unchanged", () => {
    const { calls, factory } = recordingFactory();
    createPostgresClientWithOptionalTls(factory, LOCAL_DSN, baseOptions, makeDeps({}));
    expect(calls).toEqual([[LOCAL_DSN, baseOptions]]);
  });

  test("with the opt-in, builds ONE explicit options object and never passes the URL on", () => {
    const { calls, factory } = recordingFactory();
    createPostgresClientWithOptionalTls(factory, LOCAL_DSN, baseOptions, makeDeps(OPTED_IN));
    expect(calls).toHaveLength(1);
    const [only, ...rest] = calls[0] as [Record<string, unknown>];
    expect(rest).toHaveLength(0);
    expect(only).toMatchObject({
      max: 3,
      prepare: false,
      connect_timeout: 7,
      host: "localhost",
      port: 51282,
      database: "minsky",
      username: "app_user",
      password: PASSWORD,
    });
    expect(only.ssl).toMatchObject({ rejectUnauthorized: true, servername: "localhost" });
    expect(JSON.stringify(Object.keys(only))).not.toContain("socket");
  });

  test("an invalid opt-in throws before the factory is called", () => {
    const { calls, factory } = recordingFactory();
    expect(() =>
      createPostgresClientWithOptionalTls(
        factory,
        "postgresql://u:p@localhost/minsky",
        baseOptions,
        makeDeps(OPTED_IN)
      )
    ).toThrow(PostgresTlsConfigError);
    expect(calls).toHaveLength(0);
  });
});

describe("createPostgresClientForTarget", () => {
  const baseOptions = { max: 3, prepare: false };
  const LEGACY_TARGET = "postgresql://target_user:target-pw@legacy.example:5432/other";
  const OTHER_VERIFIED = `postgresql://other_user:${PASSWORD}@other.example:5432/minsky?sslmode=verify-full`;

  function recordingFactory() {
    const calls: unknown[][] = [];
    const factory = ((...args: unknown[]) => {
      calls.push(args);
      return { marker: "client" };
    }) as never;
    return { calls, factory };
  }

  test("a target that is the configured source gets the verified-TLS connection", () => {
    const { calls, factory } = recordingFactory();
    createPostgresClientForTarget(factory, LOCAL_DSN, LOCAL_DSN, baseOptions, makeDeps(OPTED_IN));
    const [only, ...rest] = calls[0] as [Record<string, unknown>];
    expect(rest).toHaveLength(0);
    expect(only.ssl).toMatchObject({ rejectUnauthorized: true, cert: CERT_PEM, key: KEY_PEM });
  });

  test("an independent legacy target is never validated or given the source certificate", () => {
    const { calls, factory } = recordingFactory();
    createPostgresClientForTarget(
      factory,
      LEGACY_TARGET,
      LOCAL_DSN,
      baseOptions,
      makeDeps(OPTED_IN)
    );
    expect(calls).toEqual([[LEGACY_TARGET, baseOptions]]);
  });

  test("an independent verified-form target does not receive the source trust material", () => {
    const { calls, factory } = recordingFactory();
    createPostgresClientForTarget(
      factory,
      OTHER_VERIFIED,
      LOCAL_DSN,
      baseOptions,
      makeDeps(OPTED_IN)
    );
    expect(calls).toEqual([[OTHER_VERIFIED, baseOptions]]);
  });

  test("with no declared source the target is independent", () => {
    const { calls, factory } = recordingFactory();
    createPostgresClientForTarget(factory, LOCAL_DSN, undefined, baseOptions, makeDeps(OPTED_IN));
    expect(calls).toEqual([[LOCAL_DSN, baseOptions]]);
  });
});

describe("assertSameDatabaseUser", () => {
  const POOL = `postgresql://pool_role:${PASSWORD}@localhost:51282/minsky?sslmode=verify-full`;
  const SAME_ROLE = `postgresql://pool_role:other-pw@localhost:51283/minsky?sslmode=verify-full`;
  const OTHER_ROLE = `postgresql://listen_role:${PASSWORD}@localhost:51283/minsky?sslmode=verify-full`;

  test("accepts the same user on a different endpoint", () => {
    expect(() => assertSameDatabaseUser(POOL, SAME_ROLE, makeDeps(OPTED_IN))).not.toThrow();
  });

  test("rejects a different user without echoing either name or password", () => {
    let caught: unknown;
    try {
      assertSameDatabaseUser(POOL, OTHER_ROLE, makeDeps(OPTED_IN));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PostgresTlsConfigError);
    const message = (caught as Error).message;
    for (const text of ["pool_role", "listen_role", PASSWORD]) {
      expect(message).not.toContain(text);
    }
  });

  test("does nothing without the opt-in", () => {
    expect(() => assertSameDatabaseUser(POOL, OTHER_ROLE, makeDeps({}))).not.toThrow();
  });
});
