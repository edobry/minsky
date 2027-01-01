import {
  HOOK_ONLY_ENV_VARS,
  environmentMappings,
  loadEnvironmentConfiguration,
} from "./sources/environment";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  LocalCliMaintenanceHoldError,
  LocalCliSelectionError,
  applyLocalCliSelection,
  applyLocalCliSelectionForHook,
  applyLocalCliSelectionForProgram,
  declareDatabaseService,
  isNativeServiceInvocation,
  resetLocalCliSelectionStateForTests,
  resolveLocalMigrationLogin,
  type LocalCliSelectionDeps,
  type LocalFileStat,
} from "./local-cli-selection";
import {
  ALL_DATABASE_ADDRESS_VARIABLES,
  DatabaseAddressError,
  SESSION_ADDRESS_VARIABLES,
} from "./database-address";
import { shouldAutoMigrate } from "../persistence/providers/postgres-provider";
import { POSTGRES_TLS_DIR_ENV, resolvePostgresTlsConnection } from "../persistence/postgres-tls";

// Fully in-memory fixture: no filesystem, no sockets, no real credentials.
// What a command inherits from a Minsky service: another login on the selected database.
const SERVICE_URL = "postgresql://minsky_mcp:x@127.0.0.1:5433/minsky?sslmode=verify-full";
const SERVICE_LOCALHOST_URL = SERVICE_URL.replace("127.0.0.1", "localhost");
// An address that somebody gave on purpose, such as a test database.
const TEST_URL = "postgresql://tester:x@127.0.0.1:60000/test";
const HOME = "/home/u";
const SEL = `${HOME}/.local/state/minsky/local-cli.json`;
const TLS = "/home/u/tls";
const PW = "/home/u/pw";
const PEM = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";
const SECRET = "synthetic-secret-value";

const file = (mode = 0o600, uid = 1000): LocalFileStat => ({
  uid,
  mode,
  isFile: true,
  isDirectory: false,
  isSymlink: false,
});
const dir = (mode = 0o700, uid = 1000): LocalFileStat => ({
  uid,
  mode,
  isFile: false,
  isDirectory: true,
  isSymlink: false,
});

const goodSelection = {
  version: 1,
  mode: "cli",
  port: 5433,
  database: "minsky",
  tlsDir: TLS,
  passwordFile: PW,
};

type Over = Partial<{
  stats: Record<string, LocalFileStat | undefined>;
  files: Record<string, string>;
  env: Record<string, string | undefined>;
  argv: string[];
  initialized: boolean;
  statThrows: Record<string, string>;
}>;

function fixture(selection: unknown | undefined, over: Over = {}): LocalCliSelectionDeps {
  const stats: Record<string, LocalFileStat | undefined> = {
    ...(selection === undefined ? {} : { [SEL]: file() }),
    [TLS]: dir(),
    [`${TLS}/ca.crt`]: file(),
    [`${TLS}/tls.crt`]: file(),
    [`${TLS}/tls.key`]: file(),
    [PW]: file(),
    ...over.stats,
  };
  const files: Record<string, string> = {
    ...(selection === undefined ? {} : { [SEL]: JSON.stringify(selection) }),
    [PW]: `${SECRET}\n`,
    [`${TLS}/ca.crt`]: PEM,
    [`${TLS}/tls.crt`]: PEM,
    [`${TLS}/tls.key`]: PEM,
    ...over.files,
  };
  return {
    env: {
      HOME,
      MINSKY_POSTGRES_URL: SERVICE_URL,
      MINSKY_POSTGRES_SESSION_URL: SERVICE_URL,
      MINSKY_PERSISTENCE_POSTGRES_URL: SERVICE_URL,
      MINSKY_PERSISTENCE_POSTGRES_SESSIONCONNECTIONSTRING: SERVICE_LOCALHOST_URL,
      MINSKY_PERSISTENCE_POSTGRES_CONNECTIONSTRING: SERVICE_LOCALHOST_URL,
      MINSKY_SESSIONDB_POSTGRES_URL: SERVICE_URL,
      MINSKY_PERSISTENCE_BACKEND: "other",
      MINSKY_PERSISTENCE_POSTGRES_CONNECT_TIMEOUT: "2",
      MINSKY_PERSISTENCE_POSTGRES_MAXCONNECTIONS: "7",
      DATABASE_URL: "postgresql://app:x@db.example.com/an-unrelated-app",
      MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: "/svc/tls",
      MINSKY_AUTO_MIGRATE: "true",
      ...over.env,
    },
    argv: over.argv ?? ["tasks", "list"],
    uid: 1000,
    configurationInitialized: over.initialized ?? false,
    stat: (p) => {
      const boom = over.statThrows?.[p];
      if (boom !== undefined) throw Object.assign(new Error(`${boom} ${p}`), { code: boom });
      if (p in stats) return stats[p] ?? null;
      // Unlisted ancestors: private under HOME, root-owned and not writable elsewhere.
      const prefix = p === "/" ? "/" : `${p}/`;
      if (!Object.entries(stats).some(([k, v]) => v && k.startsWith(prefix))) return null;
      return p === HOME || p.startsWith(`${HOME}/`) ? dir(0o700, 1000) : dir(0o755, 0);
    },
    readFile: (p) => {
      const c = files[p];
      if (c === undefined) throw new Error(`ENOENT ${p}`);
      return c;
    },
  };
}

beforeEach(() => resetLocalCliSelectionStateForTests());

describe("local CLI selection (mt#5667)", () => {
  test("the highest valid port reaches the selected connection", () => {
    const port = 65535;
    const deps = { ...fixture({ ...goodSelection, port }), env: { HOME } };

    expect(applyLocalCliSelection(deps)).toEqual({ status: "applied" });
    const config = loadEnvironmentConfiguration(deps.env);
    expect(config.persistence?.postgres?.connectionString).toContain(`:${port}/`);
  });

  test("no selection file preserves the environment exactly", () => {
    const deps = fixture(undefined);
    const before = { ...deps.env };
    expect(applyLocalCliSelection(deps)).toEqual({ status: "absent" });
    expect(deps.env).toEqual(before);
  });

  test("selected: routes to minsky_cli loopback and clears every competing route", () => {
    const deps = fixture(goodSelection);
    expect(applyLocalCliSelection(deps)).toEqual({ status: "applied" });
    const url = "postgresql://minsky_cli@127.0.0.1:5433/minsky?sslmode=verify-full";
    const config = loadEnvironmentConfiguration(deps.env);
    expect(config.persistence?.postgres?.connectionString).toBe(url);
    expect(config.persistence?.postgres?.sessionConnectionString).toBe(url);
    expect(JSON.stringify(config)).not.toContain(SECRET);
    expect(JSON.stringify(config)).not.toContain(encodeURIComponent(SECRET));
    // The credential is still used: the client boundary injects it for that exact URL.
    for (const dsn of [
      config.persistence?.postgres?.connectionString,
      config.persistence?.postgres?.sessionConnectionString,
    ]) {
      const conn = resolvePostgresTlsConnection(dsn ?? "", {
        env: { MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: TLS },
        isDirectory: () => true,
        readFile: () => PEM,
      });
      expect(conn?.username).toBe("minsky_cli");
      expect(conn?.password).toBe(SECRET);
    }
    expect(deps.env.MINSKY_PERSISTENCE_POSTGRES_URL).toBeUndefined();
    expect(Object.values(deps.env).some((value) => value?.includes(SECRET))).toBe(false);
    expect(deps.env.MINSKY_POSTGRES_SESSION_URL).toBeUndefined();
    expect(deps.env.MINSKY_PERSISTENCE_POSTGRES_TLS_DIR).toBe(TLS);
    expect(deps.env.MINSKY_PERSISTENCE_BACKEND).toBe("postgres");
    expect(deps.env.MINSKY_POSTGRES_URL).toBeUndefined();
    expect(deps.env.MINSKY_PERSISTENCE_POSTGRES_SESSIONCONNECTIONSTRING).toBeUndefined();
    expect(deps.env.MINSKY_PERSISTENCE_POSTGRES_CONNECTIONSTRING).toBeUndefined();
    expect(deps.env.MINSKY_SESSIONDB_POSTGRES_URL).toBeUndefined();
    expect(deps.env.DATABASE_URL).toBeUndefined();
  });

  test("unrelated persistence tuning survives", () => {
    const deps = fixture(goodSelection);
    applyLocalCliSelection(deps);
    expect(deps.env.MINSKY_PERSISTENCE_POSTGRES_CONNECT_TIMEOUT).toBe("2");
    expect(deps.env.MINSKY_PERSISTENCE_POSTGRES_MAXCONNECTIONS).toBe("7");
  });

  test("auto-migration is off under the repository's own opt-in reader", () => {
    const deps = fixture(goodSelection);
    expect(shouldAutoMigrate(undefined, { MINSKY_AUTO_MIGRATE: "true" })).toBe(true);
    applyLocalCliSelection(deps);
    expect(shouldAutoMigrate(undefined, deps.env as NodeJS.ProcessEnv)).toBe(false);
  });

  test("applying twice is idempotent", () => {
    const deps = fixture(goodSelection);
    applyLocalCliSelection(deps);
    const once = { ...deps.env };
    applyLocalCliSelection(deps);
    expect(deps.env).toEqual(once);
  });

  test("maintenance hold refuses and leaves the environment untouched", () => {
    const deps = fixture({ version: 1, mode: "hold" });
    const before = { ...deps.env };
    expect(() => applyLocalCliSelection(deps)).toThrow(LocalCliMaintenanceHoldError);
    expect(deps.env).toEqual(before);
  });

  const rejects: Array<[string, unknown, Over?]> = [
    ["wrong role", { ...goodSelection, role: "minsky_service" }],
    ["non-loopback host", { ...goodSelection, host: "10.0.0.5" }],
    ["bad port", { ...goodSelection, port: 70000 }],
    ["transaction-pooler port", { ...goodSelection, port: 6543 }],
    ["bad database name", { ...goodSelection, database: "a/b" }],
    ["unknown mode", { version: 1, mode: "other" }],
    ["unsupported version", { ...goodSelection, version: 2 }],
    ["traversal in tlsDir", { ...goodSelection, tlsDir: "/home/u/x/../tls" }],
    ["relative passwordFile", { ...goodSelection, passwordFile: "pw" }],
    ["unnormalized tlsDir", { ...goodSelection, tlsDir: "/home/u//tls" }],
    ["missing key material", goodSelection, { files: { [`${TLS}/tls.key`]: "" } }],
    ["missing ca.crt", goodSelection, { stats: { [`${TLS}/ca.crt`]: undefined } }],
    ["missing password file", goodSelection, { stats: { [PW]: undefined } }],
    ["group-readable key", goodSelection, { stats: { [`${TLS}/tls.key`]: file(0o640) } }],
    ["group-readable ca.crt", goodSelection, { stats: { [`${TLS}/ca.crt`]: file(0o640) } }],
    ["world-readable tls.crt", goodSelection, { stats: { [`${TLS}/tls.crt`]: file(0o604) } }],
    ["group-readable tls dir", goodSelection, { stats: { [TLS]: dir(0o750) } }],
    ["other-owned password file", goodSelection, { stats: { [PW]: file(0o600, 0) } }],
    ["empty password", goodSelection, { files: { [PW]: "\n" } }],
    ["CRLF password", goodSelection, { files: { [PW]: "secret\r\n" } }],
    ["multi-line password", goodSelection, { files: { [PW]: "a\nb\n" } }],
    ["double-newline password", goodSelection, { files: { [PW]: "secret\n\n" } }],
    ["uninspectable password file", goodSelection, { statThrows: { [PW]: "EACCES" } }],
    ["uninspectable selection file", goodSelection, { statThrows: { [SEL]: "EACCES" } }],
    ["not-a-directory selection parent", goodSelection, { statThrows: { [SEL]: "ENOTDIR" } }],
    ["corrupt JSON", "{not json" as unknown],
  ];
  for (const [name, selection, over] of rejects) {
    test(`rejects ${name} and leaves env untouched`, () => {
      const deps =
        typeof selection === "string"
          ? fixture(undefined, { ...over, stats: { [SEL]: file() }, files: { [SEL]: selection } })
          : fixture(selection, over);
      const before = { ...deps.env };
      let caught: unknown;
      try {
        applyLocalCliSelection(deps);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(LocalCliSelectionError);
      expect(deps.env).toEqual(before);
      const msg = (caught as Error).message;
      expect(msg).not.toContain(SECRET);
      expect(msg).not.toContain("/home/u");
      expect(msg).not.toContain("EACCES");
    });
  }

  test("only ENOENT means no selection", () => {
    const deps = fixture(undefined, { statThrows: { [SEL]: "ENOENT" } });
    // A thrown ENOENT is an error from the stat seam; the default seam converts it to null.
    expect(() => applyLocalCliSelection(deps)).toThrow(LocalCliSelectionError);
    expect(applyLocalCliSelection(fixture(undefined))).toEqual({ status: "absent" });
  });

  test("untrusted selection file (group-writable) is rejected", () => {
    const deps = fixture(goodSelection, { stats: { [SEL]: file(0o664) } });
    expect(() => applyLocalCliSelection(deps)).toThrow(LocalCliSelectionError);
  });

  test("symbolic-link selection file is rejected", () => {
    const deps = fixture(goodSelection, {
      stats: { [SEL]: { ...file(), isFile: false, isSymlink: true } },
    });
    expect(() => applyLocalCliSelection(deps)).toThrow(LocalCliSelectionError);
  });

  describe("native service paths", () => {
    const services = [
      ["mcp", "start", "--local-daemon"],
      ["ops", "start", "--local-daemon"],
      ["mcp", "start", "--http"],
      ["mcp", "start"],
      ["--non-interactive", "cockpit", "start"],
    ];
    for (const argv of services) {
      test(`bypasses for ${argv.join(" ")}`, () => {
        const deps = fixture(goodSelection, { argv });
        const before = { ...deps.env };
        expect(applyLocalCliSelection(deps)).toEqual({ status: "bypassed" });
        expect(deps.env).toEqual(before);
      });
    }
    test("bypass applies even during a hold", () => {
      const deps = fixture({ version: 1, mode: "hold" }, { argv: ["mcp", "start"] });
      expect(applyLocalCliSelection(deps)).toEqual({ status: "bypassed" });
    });
    const ordinary = [
      ["tasks", "list", "--local-daemon"],
      ["--local-daemon"],
      ["tasks", "start"],
      ["mcp", "shim"],
      ["mcp", "proxy"],
      ["--output", "mcp", "start"],
      ["tasks", "mcp", "start"],
      [],
    ];
    for (const argv of ordinary) {
      test(`does not treat "${argv.join(" ")}" as a native service`, () => {
        expect(isNativeServiceInvocation(argv)).toBe(false);
      });
    }
    test("an ordinary command with --local-daemon is still routed or held", () => {
      const held = fixture(
        { version: 1, mode: "hold" },
        { argv: ["tasks", "list", "--local-daemon"] }
      );
      expect(() => applyLocalCliSelection(held)).toThrow(LocalCliMaintenanceHoldError);
    });
    test("a marked stdio process consumes the selection before another service inherits it", () => {
      const argv = ["mcp", "start", "--repo", "/work/checkout"];
      const deps = fixture(goodSelection, { argv });
      deps.env.MINSKY_HONOR_LOCAL_CLI_SELECTION = "1";
      expect(applyLocalCliSelection(deps)).toEqual({ status: "applied" });
      expect(deps.env.MINSKY_HONOR_LOCAL_CLI_SELECTION).toBeUndefined();
      const child = fixture(goodSelection, { argv: ["mcp", "start"], env: deps.env });
      expect(applyLocalCliSelection(child)).toEqual({ status: "bypassed" });
    });

    for (const argv of [
      ["ops", "start"],
      ["--non-interactive", "cockpit", "start"],
      ["mcp", "start", "--http", "--local-daemon"],
      ["mcp", "start", "--repo", "/work", "--http"],
      ["mcp", "start", "--repo", "--http"],
      ["mcp", "start", "--repo"],
    ]) {
      test(`ignores and clears a stray mark for ${argv.join(" ")}`, () => {
        for (const apply of [applyLocalCliSelection, applyLocalCliSelectionForProgram]) {
          const deps = fixture(goodSelection, { argv });
          const original = { ...deps.env };
          deps.env.MINSKY_HONOR_LOCAL_CLI_SELECTION = "1";
          expect(apply(deps)).toEqual({ status: "bypassed" });
          expect(deps.env).toEqual(original);
        }
      });
    }

    test("the program entry consumes the mark even with no selection or a hold", () => {
      const marked = { argv: ["mcp", "start"], env: { MINSKY_HONOR_LOCAL_CLI_SELECTION: "1" } };
      const absent = fixture(undefined, marked);
      expect(applyLocalCliSelectionForProgram(absent)).toEqual({ status: "absent" });
      expect(absent.env.MINSKY_HONOR_LOCAL_CLI_SELECTION).toBeUndefined();

      const held = fixture({ version: 1, mode: "hold" }, marked);
      expect(() => applyLocalCliSelection(held)).toThrow(LocalCliMaintenanceHoldError);
      expect(held.env.MINSKY_HONOR_LOCAL_CLI_SELECTION).toBeUndefined();
    });

    test("a one-shot mcp start child honors local CLI selection when marked", () => {
      const deps = fixture(goodSelection, { argv: ["mcp", "start"] });
      deps.env.MINSKY_HONOR_LOCAL_CLI_SELECTION = "1";
      expect(applyLocalCliSelection(deps)).toEqual({ status: "applied" });
      expect(deps.env[POSTGRES_TLS_DIR_ENV]).toBe(TLS);
    });
    test("applyLocalCliSelectionForProgram honors the one-shot mcp start mark", () => {
      const deps = fixture(goodSelection, { argv: ["mcp", "start"] });
      deps.env.MINSKY_HONOR_LOCAL_CLI_SELECTION = "1";
      // A one-shot child does not inherit a complete service login; otherwise ForProgram
      // would keep that login even after the native-service bypass is lifted.
      for (const name of ALL_DATABASE_ADDRESS_VARIABLES) delete deps.env[name];
      delete deps.env.MINSKY_PERSISTENCE_POSTGRES_TLS_DIR;
      expect(applyLocalCliSelectionForProgram(deps)).toEqual({ status: "applied" });
    });
    test("an unmarked mcp start still bypasses even when the honor flag is unset", () => {
      const deps = fixture(goodSelection, { argv: ["mcp", "start"] });
      expect(applyLocalCliSelection(deps)).toEqual({ status: "bypassed" });
      expect(applyLocalCliSelectionForProgram(deps)).toEqual({ status: "bypassed" });
    });
  });

  describe("native start classified before any stat failure", () => {
    for (const code of ["EACCES", "ENOTDIR", "ELOOP"]) {
      test(`mcp start still bypasses when the selection cannot be inspected (${code})`, () => {
        const deps = fixture(goodSelection, {
          argv: ["mcp", "start"],
          statThrows: { [SEL]: code },
        });
        const before = { ...deps.env };
        expect(applyLocalCliSelection(deps)).toEqual({ status: "bypassed" });
        expect(deps.env).toEqual(before);
      });
    }
    test("service starts do not inspect any local selection paths", () => {
      const deps = fixture(goodSelection, { argv: ["ops", "start"] });
      let attempts = 0;
      deps.stat = () => {
        attempts++;
        return null;
      };
      expect(applyLocalCliSelection(deps)).toEqual({ status: "bypassed" });
      expect(attempts).toBe(0);
    });
    test("an ordinary command still fails on an uninspectable selection", () => {
      const deps = fixture(goodSelection, { statThrows: { [SEL]: "EACCES" } });
      expect(() => applyLocalCliSelection(deps)).toThrow(LocalCliSelectionError);
    });
  });

  describe("ancestor redirection", () => {
    const link = (uid: number): LocalFileStat => ({
      ...dir(0o755, uid),
      isDirectory: false,
      isSymlink: true,
    });
    const targets: Array<[string, string]> = [
      ["selection file", SEL],
      ["TLS directory file", `${TLS}/tls.key`],
      ["password file", PW],
    ];
    const brokenAncestor: Array<[string, LocalFileStat]> = [
      ["user-owned symlink", link(1000)],
      ["root-owned symlink", link(0)],
      ["foreign-owned directory", dir(0o755, 2000)],
      ["group-writable directory", dir(0o770, 1000)],
      ["world-writable non-sticky directory", dir(0o777, 0)],
      [
        "world-writable sticky directory owned by another user",
        { ...dir(0o777, 2000), sticky: true },
      ],
    ];
    const ancestorFor: Record<string, string> = {
      [SEL]: `${HOME}/.local/state`,
      [`${TLS}/tls.key`]: TLS,
      [PW]: HOME,
    };
    for (const [label, path] of targets) {
      for (const [what, st] of brokenAncestor) {
        test(`rejects ${what} above the ${label}`, () => {
          const parent = ancestorFor[path] ?? HOME;
          const deps = fixture(goodSelection, { stats: { [parent]: st } });
          const before = { ...deps.env };
          expect(() => applyLocalCliSelection(deps)).toThrow(LocalCliSelectionError);
          expect(deps.env).toEqual(before);
        });
      }
    }
    test("accepts root-owned sticky world-writable /tmp and /private/tmp ancestors", () => {
      const tmp = "/private/tmp/minsky-fixture";
      const stats: Record<string, LocalFileStat> = {
        "/tmp": link(0),
        "/private/tmp": { ...dir(0o777, 0), sticky: true },
        [tmp]: dir(0o700, 1000),
        [`${tmp}/pw`]: file(),
        [`${tmp}/tls`]: dir(),
        [`${tmp}/tls/ca.crt`]: file(),
        [`${tmp}/tls/tls.crt`]: file(),
        [`${tmp}/tls/tls.key`]: file(),
      };
      const sel = { ...goodSelection, tlsDir: `${tmp}/tls`, passwordFile: `${tmp}/pw` };
      const deps = fixture(sel, {
        stats,
        files: {
          [`${tmp}/pw`]: `${SECRET}\n`,
          [`${tmp}/tls/ca.crt`]: PEM,
          [`${tmp}/tls/tls.crt`]: PEM,
          [`${tmp}/tls/tls.key`]: PEM,
        },
      });
      expect(applyLocalCliSelection(deps)).toEqual({ status: "applied" });
    });
    test("a symlinked ancestor error never names the path", () => {
      const deps = fixture(goodSelection, { stats: { [HOME]: link(1000) } });
      expect(() => applyLocalCliSelection(deps)).toThrow(/symbolic link/);
      try {
        applyLocalCliSelection(deps);
      } catch (e) {
        expect((e as Error).message).not.toContain("/home/u");
      }
    });
  });

  describe("hook entry", () => {
    const hookDeps = (selection: unknown, over: Over = {}) => {
      const deps = fixture(selection, over);
      return {
        deps,
        run: (initialized: boolean) =>
          applyLocalCliSelectionForHook(initialized, {
            env: deps.env,
            uid: deps.uid,
            stat: deps.stat,
            readFile: deps.readFile,
          }),
      };
    };

    test("applies the selection with uninitialized configuration", () => {
      const { deps, run } = hookDeps(goodSelection);
      expect(run(false)).toEqual({ status: "applied" });
      expect(
        loadEnvironmentConfiguration(deps.env).persistence?.postgres?.connectionString
      ).toContain("minsky_cli");
    });

    test("a hold fails even though process argv looks like a service start", () => {
      const { run } = hookDeps({ version: 1, mode: "hold" });
      const saved = process.argv;
      process.argv = [saved[0] ?? "bun", "hook.ts", "mcp", "start", "--local-daemon"];
      try {
        expect(() => run(false)).toThrow(LocalCliMaintenanceHoldError);
      } finally {
        process.argv = saved;
      }
    });

    test("already-initialized configuration with a selection fails closed, env untouched", () => {
      const { deps, run } = hookDeps(goodSelection);
      const before = { ...deps.env };
      expect(() => run(true)).toThrow(LocalCliSelectionError);
      expect(deps.env).toEqual(before);
    });

    test("a second hook call after this process applied the selection is allowed", () => {
      const { run } = hookDeps(goodSelection);
      expect(run(false)).toEqual({ status: "applied" });
      expect(run(true)).toEqual({ status: "applied" });
    });

    test("already-initialized configuration with no selection is untouched", () => {
      const { deps, run } = hookDeps(undefined);
      const before = { ...deps.env };
      expect(run(true)).toEqual({ status: "absent" });
      expect(deps.env).toEqual(before);
    });
  });

  describe("HOME", () => {
    for (const home of [undefined, "", "relative/home", "C:\\Users\\u", "/home/u\0x"]) {
      test(`non-POSIX or unusable HOME ${JSON.stringify(home)} means no selection`, () => {
        const deps = fixture(goodSelection, { env: { HOME: home } });
        expect(applyLocalCliSelection(deps)).toEqual({ status: "absent" });
      });
    }
    test("a trailing slash on HOME still finds the selection", () => {
      const deps = fixture({ version: 1, mode: "hold" }, { env: { HOME: `${HOME}/` } });
      expect(() => applyLocalCliSelection(deps)).toThrow(LocalCliMaintenanceHoldError);
    });
  });

  test("removal restores legacy behavior (file gone => untouched)", () => {
    const deps = fixture(goodSelection);
    applyLocalCliSelection(deps);
    const removed = fixture(undefined);
    const before = { ...removed.env };
    expect(applyLocalCliSelection(removed)).toEqual({ status: "absent" });
    expect(removed.env).toEqual(before);
  });
});

describe("an address given in the environment (mt#6014)", () => {
  const PRIMARY = [
    "MINSKY_PERSISTENCE_POSTGRES_URL",
    "MINSKY_PERSISTENCE_POSTGRES_CONNECTION_STRING",
    "MINSKY_POSTGRES_URL",
  ];

  for (const name of PRIMARY) {
    test(`${name} with another database is used, not replaced`, () => {
      const deps = fixture(goodSelection, { env: { [name]: TEST_URL } });
      expect(applyLocalCliSelection(deps)).toEqual({ status: "environment" });
      const { postgres } = loadEnvironmentConfiguration(deps.env).persistence ?? {};
      expect(postgres?.connectionString).toBe(TEST_URL);
      // Set here, so that a LISTEN address in the config file cannot point elsewhere.
      expect(postgres?.sessionConnectionString).toBe(TEST_URL);
      // Nothing that was inherited for the selected database may be left beside it.
      expect(JSON.stringify(deps.env)).not.toContain(":5433");
      expect(deps.env.MINSKY_PERSISTENCE_POSTGRES_TLS_DIR).toBeUndefined();
    });
  }

  test("only the address counts: nothing else in the environment changes", () => {
    const env: Record<string, string> = {
      HOME,
      MINSKY_PERSISTENCE_POSTGRES_URL: TEST_URL,
      OTHER: "kept",
    };
    const deps = { ...fixture(goodSelection), env: { ...env } };
    expect(applyLocalCliSelection(deps)).toEqual({ status: "environment" });
    expect(deps.env).toEqual({ ...env, MINSKY_POSTGRES_SESSION_URL: TEST_URL });
  });

  test("its own LISTEN address is kept, and a transaction pooler gets none", () => {
    const session = TEST_URL.replace(":60000", ":60001");
    const both = { MINSKY_POSTGRES_URL: TEST_URL, MINSKY_POSTGRES_SESSION_URL: session };
    const own = { ...fixture(goodSelection), env: { HOME, ...both } };
    applyLocalCliSelection(own);
    expect(own.env).toEqual({ HOME, ...both });

    const pooler = { HOME, MINSKY_POSTGRES_URL: TEST_URL.replace(":60000", ":6543") };
    const pooled = { ...fixture(goodSelection), env: { ...pooler } };
    applyLocalCliSelection(pooled);
    expect(pooled.env).toEqual(pooler);
  });

  test("its own certificate directory stays with a verify-full address", () => {
    const url = `${TEST_URL}?sslmode=verify-full`;
    const deps = fixture(goodSelection, { env: { MINSKY_PERSISTENCE_POSTGRES_URL: url } });
    applyLocalCliSelection(deps);
    expect(deps.env.MINSKY_PERSISTENCE_POSTGRES_TLS_DIR).toBe("/svc/tls");
  });

  test("a hook uses it too", () => {
    const deps = fixture(goodSelection, { env: { MINSKY_POSTGRES_URL: TEST_URL } });
    expect(applyLocalCliSelectionForHook(false, deps)).toEqual({ status: "environment" });
  });

  test("a hold still refuses it", () => {
    const env = { MINSKY_PERSISTENCE_POSTGRES_URL: TEST_URL };
    const deps = fixture({ version: 1, mode: "hold" }, { env });
    expect(() => applyLocalCliSelection(deps)).toThrow(LocalCliMaintenanceHoldError);
  });

  test("two different addresses are refused, and the environment is untouched", () => {
    const env = {
      MINSKY_PERSISTENCE_POSTGRES_URL: TEST_URL,
      MINSKY_POSTGRES_URL: TEST_URL.replace(":60000", ":60001"),
    };
    const deps = fixture(goodSelection, { env });
    const before = { ...deps.env };
    expect(() => applyLocalCliSelection(deps)).toThrow(/two different databases/);
    expect(deps.env).toEqual(before);
  });

  for (const name of [
    "MINSKY_POSTGRES_SESSION_URL",
    "MINSKY_PERSISTENCE_POSTGRES_SESSION_CONNECTION_STRING",
  ]) {
    test(`${name} alone with another database is refused, not replaced`, () => {
      const deps = fixture(goodSelection, { env: { [name]: TEST_URL } });
      const before = { ...deps.env };
      expect(() => applyLocalCliSelection(deps)).toThrow(LocalCliSelectionError);
      expect(deps.env).toEqual(before);
    });
  }

  for (const [what, url] of [
    ["not an address", `nonsense ${SECRET}`],
    ["two hosts", `postgres://u:${SECRET}@127.0.0.1:5434,127.0.0.1:5435/test`],
    ["an unescaped password", `postgres://u:${SECRET}#1@127.0.0.1:5434/test`],
  ] as const) {
    test(`an unreadable address is refused, not dropped, and not printed: ${what}`, () => {
      const deps = fixture(goodSelection, { env: { MINSKY_POSTGRES_URL: url } });
      const before = { ...deps.env };
      let message = "";
      try {
        applyLocalCliSelection(deps);
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain(
        "MINSKY_POSTGRES_URL in the environment is not a complete database address"
      );
      expect(message).not.toContain(SECRET);
      expect(deps.env).toEqual(before);
    });
  }

  test("names that the command line does not read never select a database", () => {
    const env = { MINSKY_SESSIONDB_POSTGRES_URL: TEST_URL, DATABASE_URL: TEST_URL };
    const deps = fixture(goodSelection, { env });
    expect(applyLocalCliSelection(deps)).toEqual({ status: "applied" });
    expect(JSON.stringify(deps.env)).not.toContain(":60000");
  });

  test("a loaded configuration is accepted only when it can hold no other address", () => {
    const only = { HOME, MINSKY_PERSISTENCE_POSTGRES_URL: TEST_URL };
    const deps = { ...fixture(goodSelection, { initialized: true }), env: { ...only } };
    expect(applyLocalCliSelection(deps)).toEqual({ status: "environment" });

    // MINSKY_POSTGRES_URL wins over MINSKY_PERSISTENCE_POSTGRES_URL, so the loaded
    // configuration is on the selected database although a test address was given.
    const mixed = fixture(goodSelection, {
      initialized: true,
      env: { MINSKY_PERSISTENCE_POSTGRES_URL: TEST_URL },
    });
    expect(() => applyLocalCliSelection(mixed)).toThrow(LocalCliSelectionError);
  });
});

describe("workspace scripts and other programs (mt#6014)", () => {
  const plain = (selection: unknown, env: Record<string, string> = {}): LocalCliSelectionDeps => ({
    ...fixture(selection),
    argv: ["--execute"],
    env: { HOME, ...env },
  });

  test("a script uses the selected database", () => {
    const deps = plain(goodSelection);
    expect(applyLocalCliSelectionForProgram(deps)).toEqual({ status: "applied" });
    const { postgres } = loadEnvironmentConfiguration(deps.env).persistence ?? {};
    expect(postgres?.connectionString).toContain("minsky_cli@127.0.0.1:5433/");
  });

  test("a hold refuses a script, also one that inherited a service's login", () => {
    const hold = { version: 1, mode: "hold" };
    expect(() => applyLocalCliSelectionForProgram(plain(hold))).toThrow(
      LocalCliMaintenanceHoldError
    );
    const child = fixture(hold);
    expect(() => applyLocalCliSelectionForProgram(child)).toThrow(LocalCliMaintenanceHoldError);
  });

  test("a complete login that came from a service stays as it is", () => {
    const deps = fixture(goodSelection);
    const before = { ...deps.env };
    expect(applyLocalCliSelectionForProgram(deps)).toEqual({ status: "bypassed" });
    expect(deps.env).toEqual(before);
  });

  test("a test address is used", () => {
    const deps = plain(goodSelection, { MINSKY_POSTGRES_URL: TEST_URL });
    expect(applyLocalCliSelectionForProgram(deps)).toEqual({ status: "environment" });
    expect(deps.env.MINSKY_POSTGRES_URL).toBe(TEST_URL);
  });

  test("a declared service and a native service start are never held", () => {
    const hold = { version: 1, mode: "hold" };
    const native = { ...plain(hold), argv: ["mcp", "start"] };
    expect(applyLocalCliSelectionForProgram(native)).toEqual({ status: "bypassed" });
    declareDatabaseService();
    expect(applyLocalCliSelectionForProgram(plain(hold))).toEqual({ status: "bypassed" });
  });

  test("no selection file changes nothing", () => {
    const deps = plain(undefined);
    expect(applyLocalCliSelectionForProgram(deps)).toEqual({ status: "absent" });
    expect(deps.env).toEqual({ HOME });
  });
});

describe("migration login (mt#5992)", () => {
  const MIGRATE_TLS = "/home/u/migrate";
  const MIGRATE_PW = "/home/u/migrate-pw";
  const MIGRATE_SECRET = "synthetic-migration-value";
  const SELECTED = "postgresql://minsky_mcp:x@127.0.0.1:5433/minsky?sslmode=verify-full";
  const migrate = { tlsDir: MIGRATE_TLS, passwordFile: MIGRATE_PW };
  const login = (selection: unknown, over: Over = {}) =>
    fixture(selection, {
      ...over,
      stats: {
        [MIGRATE_TLS]: dir(),
        [`${MIGRATE_TLS}/ca.crt`]: file(),
        [`${MIGRATE_TLS}/tls.crt`]: file(),
        [`${MIGRATE_TLS}/tls.key`]: file(),
        [MIGRATE_PW]: file(),
        ...over.stats,
      },
      files: {
        [`${MIGRATE_TLS}/ca.crt`]: PEM,
        [`${MIGRATE_TLS}/tls.crt`]: PEM,
        [`${MIGRATE_TLS}/tls.key`]: PEM,
        [MIGRATE_PW]: MIGRATE_SECRET,
        ...over.files,
      },
    });

  test("a service on the selected database gets it, without a password in the URL", () => {
    const deps = login({ ...goodSelection, migrate }, { argv: ["mcp", "start"] });
    const before = { ...deps.env };
    const found = resolveLocalMigrationLogin(SELECTED, deps);
    expect(found).toEqual({
      url: "postgresql://minsky_migrate@127.0.0.1:5433/minsky?sslmode=verify-full",
      tlsDir: MIGRATE_TLS,
    });
    expect(deps.env).toEqual(before);
    const connection = resolvePostgresTlsConnection(found?.url ?? "", {
      env: { MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: MIGRATE_TLS },
      isDirectory: () => true,
      readFile: () => PEM,
    });
    expect(connection?.password).toBe(MIGRATE_SECRET);
  });

  test("localhost and the loopback address are the same target", () => {
    const deps = login({ ...goodSelection, migrate });
    const target = "postgres://minsky_mcp:x@localhost:5433/minsky";
    expect(resolveLocalMigrationLogin(target, deps)?.tlsDir).toBe(MIGRATE_TLS);
  });

  // Every variable that any part of Minsky reads or knows, from the lists that the code and
  // the lint rule for unregistered names use, so that a new one is tried as well.
  const knownVariables = new Set<string>([
    ...Object.keys(environmentMappings),
    ...HOOK_ONLY_ENV_VARS,
    ...ALL_DATABASE_ADDRESS_VARIABLES,
    ...SESSION_ADDRESS_VARIABLES,
    "DATABASE_URL",
    // Names that no list and no pattern holds.
    "PG_URL",
    "SOME_OTHER_PROGRAM_DB",
  ]);
  const migrationLogin = (target: string | undefined, env: Record<string, string>) => {
    const deps = { ...login({ ...goodSelection, migrate }), env: { HOME, ...env } };
    try {
      return resolveLocalMigrationLogin(target, deps) === null ? "own login" : "minsky_migrate";
    } catch (error) {
      if (!(error instanceof LocalCliSelectionError)) throw error;
      expect(String(error)).not.toContain("tester");
      return "refused";
    }
  };

  test("without a target, no variable with another database leads to the selected one", () => {
    expect(knownVariables.size).toBeGreaterThan(200);
    const named: ReadonlySet<string> = new Set(ALL_DATABASE_ADDRESS_VARIABLES);
    for (const name of knownVariables) {
      const expected = named.has(name) ? "own login" : "refused";
      expect(`${name}: ${migrationLogin(undefined, { [name]: TEST_URL })}`).toBe(
        `${name}: ${expected}`
      );
    }
  });

  // None of these says clearly which database it names, but somebody meant one.
  for (const value of [
    "postgres://tester@127.0.0.1:60000",
    "postgres:///test?host=/tmp",
    "postgres://tester@one,two/test",
    "postgres://tester@127.0.0.1:5433/minsky?database=test",
    "postgres:tester:x@127.0.0.1:60000/test",
    "postgres: //tester@127.0.0.1:60000/test",
    "postgres:tester:x:127.0.0.1:60000",
    "postgresql:test",
    "postgres:5432",
    '"postgres://tester@127.0.0.1:60000/test"',
    '{"connectionString":"postgresql://tester@127.0.0.1:60000/test"}',
    "host=127.0.0.1 port=60000 dbname=test user=tester",
  ]) {
    test(`without a target, no variable with an unclear address is passed over: ${value}`, () => {
      const named: ReadonlySet<string> = new Set(ALL_DATABASE_ADDRESS_VARIABLES);
      for (const name of knownVariables) {
        const attempt = () => `${name}: ${migrationLogin(undefined, { [name]: value })}`;
        if (named.has(name)) expect(attempt).toThrow(DatabaseAddressError);
        else expect(attempt()).toBe(`${name}: refused`);
      }
    });
  }

  test("without a target, a variable that is named like an address must hold one", () => {
    for (const name of [
      "DATABASE_URL",
      "DATABASE_URI",
      "POSTGRES_DSN",
      "MINSKY_POSTGRES_SESSION_URL",
    ]) {
      const env = { [name]: "tester:x@127.0.0.1:60000/test" };
      expect(`${name}: ${migrationLogin(undefined, env)}`).toBe(`${name}: refused`);
    }
  });

  test("a variable that says nothing about another database changes nothing", () => {
    const env = {
      DATABASE_URL: "",
      PATH: "/usr/bin",
      MINSKY_POSTGRES_SESSION_URL: SERVICE_URL,
    };
    expect(migrationLogin(undefined, env)).toBe("minsky_migrate");
  });

  for (const tag of ["17", "17.2", "17-alpine", "latest", `17-alpine@sha256:${"0a".repeat(32)}`]) {
    test(`a container image is no address: postgres:${tag}`, () => {
      expect(migrationLogin(undefined, { POSTGRES_IMAGE: `postgres:${tag}` })).toBe(
        "minsky_migrate"
      );
    });
  }

  test("a named target counts more than unread variables, but not than those that are read", () => {
    expect(migrationLogin(SERVICE_URL, { DATABASE_URL: TEST_URL })).toBe("minsky_migrate");
    for (const name of [...ALL_DATABASE_ADDRESS_VARIABLES, ...SESSION_ADDRESS_VARIABLES]) {
      expect(`${name}: ${migrationLogin(SERVICE_URL, { [name]: TEST_URL })}`).toBe(
        `${name}: refused`
      );
      expect(migrationLogin(TEST_URL, { [name]: SERVICE_URL })).toBe("own login");
    }
  });

  test("without a target, two different databases in the environment are refused", () => {
    const env = {
      HOME,
      MINSKY_POSTGRES_URL: SERVICE_URL,
      MINSKY_PERSISTENCE_POSTGRES_URL: TEST_URL,
    };
    const deps = { ...login({ ...goodSelection, migrate }), env };
    expect(() => resolveLocalMigrationLogin(undefined, deps)).toThrow(DatabaseAddressError);
  });

  test("without a target it serves the selected database", () => {
    const deps = login({ ...goodSelection, migrate });
    expect(resolveLocalMigrationLogin(undefined, deps)?.tlsDir).toBe(MIGRATE_TLS);
  });

  for (const target of [
    "postgres://u:x@127.0.0.1:5434/minsky",
    "postgres://u:x@127.0.0.1:5433/other",
    "postgres://u:x@db.example.com:5433/minsky",
    "not a url",
  ]) {
    test(`another target keeps its own connection: ${target}`, () => {
      const deps = login({ ...goodSelection, migrate });
      expect(resolveLocalMigrationLogin(target, deps)).toBeNull();
    });
  }

  test("no selection file means no migration login", () => {
    expect(resolveLocalMigrationLogin(SELECTED, login(undefined))).toBeNull();
  });

  test("a selection without the entry says which login is missing", () => {
    const deps = login(goodSelection);
    expect(() => resolveLocalMigrationLogin(SELECTED, deps)).toThrow(/"migrate".*minsky_migrate/);
  });

  test("a hold refuses migrations too", () => {
    const deps = login({ version: 1, mode: "hold" });
    expect(() => resolveLocalMigrationLogin(SELECTED, deps)).toThrow(LocalCliMaintenanceHoldError);
  });

  test("a password file that others can read is refused", () => {
    const deps = login({ ...goodSelection, migrate }, { stats: { [MIGRATE_PW]: file(0o644) } });
    expect(() => resolveLocalMigrationLogin(SELECTED, deps)).toThrow(LocalCliSelectionError);
  });

  test("a test address in the environment is never migrated with this login", () => {
    const env = { MINSKY_PERSISTENCE_POSTGRES_URL: TEST_URL };
    const deps = login({ ...goodSelection, migrate }, { env });
    applyLocalCliSelection(deps);
    expect(resolveLocalMigrationLogin(TEST_URL, deps)).toBeNull();
  });

  test("an inherited service login on the same database still gets it", () => {
    const deps = login({ ...goodSelection, migrate });
    applyLocalCliSelection(deps);
    expect(resolveLocalMigrationLogin(SELECTED, deps)?.tlsDir).toBe(MIGRATE_TLS);
  });
});
