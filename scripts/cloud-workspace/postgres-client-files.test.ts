/* eslint-disable custom/no-real-fs-in-tests -- disposable private test homes are required by mt#7020 AT1-AT4 to verify real POSIX modes, ownership, symlinks, atomic rename and real local-cli-selection disk reads */
import { BasicConstraintsExtension, PemConverter, X509CertificateGenerator } from "@peculiar/x509";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyLocalCliSelection,
  applyLocalCliSelectionForHook,
  LOCAL_CLI_ROLE,
  LOCAL_CLI_SELECTION_RELATIVE_PATH,
  LocalCliSelectionError,
  resetLocalCliSelectionStateForTests,
  resolveLocalMigrationLogin,
} from "../../packages/domain/src/configuration/local-cli-selection";
import { loadEnvironmentConfiguration } from "../../packages/domain/src/configuration/sources/environment";
import {
  createPostgresClientWithOptionalTls,
  resolvePostgresTlsConnection,
  POSTGRES_TLS_DIR_ENV,
  type PostgresTlsConnection,
} from "../../packages/domain/src/persistence/postgres-tls";
import {
  createExchangeId,
  createHandoverKeyPair,
  fingerprint,
  openSecret,
  sealSecret,
} from "../../packages/domain/src/session/cloud/key-handover";
import {
  CLOUD_PROVIDERS,
  type CloudProvider,
  type PostgresClientBinding,
  type PostgresClientPayload,
  sealPostgresClientPackage,
  serializePostgresClientPackage,
} from "../../packages/domain/src/session/cloud/postgres-client-handover";
import {
  ensurePostgresClientFiles,
  inspectInstalledPostgresClient,
  installPostgresClientFiles,
  POSTGRES_CLIENT_DIR_NAME,
  POSTGRES_CLIENT_METADATA_FILE,
  POSTGRES_CLIENT_STATE_DIR_RELATIVE,
  realPostgresClientFs,
  runPostgresClientFilesCli,
  withPostgresClientFiles,
} from "./postgres-client-files";

const INVENTED_PASSWORD = "InventedWorkerCliPasswordMarker424242";
const INVENTED_PASSWORD_2 = "InventedReplacementCliPasswordMarker999999";
const INVENTED_TAILNET_KEY = "tskey-auth-kMadeUpCNTRL-IndependentEnrollment0000";
const FIXED_NOW_MS = Date.parse("2026-12-30T14:00:00.000Z");
const FIRST_WORKER_ROUTE = {
  MINSKY_POSTGRES_URL: "postgresql://minsky_mcp@127.0.0.1:51282/minsky",
};
const FIXED_CREATED_AT = new Date(FIXED_NOW_MS).toISOString();
const EC_ALGO = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;
const VALIDITY = {
  notBefore: new Date("2026-01-01T00:00:00Z"),
  notAfter: new Date("2028-01-01T00:00:00Z"),
};

const tempHomes: string[] = [];
const machineA = createHandoverKeyPair();
const machineB = createHandoverKeyPair();

let basePayload: PostgresClientPayload;
let replacementPayload: PostgresClientPayload;
let secretMarkers: string[];

async function buildSyntheticMaterial(
  password: string,
  port: number
): Promise<PostgresClientPayload> {
  const caKeys = await crypto.subtle.generateKey(EC_ALGO, true, ["sign", "verify"]);
  const caName = "CN=minsky-synthetic-worker-ca";
  const caCert = await X509CertificateGenerator.createSelfSigned({
    keys: caKeys,
    name: caName,
    ...VALIDITY,
    signingAlgorithm: EC_ALGO,
    extensions: [new BasicConstraintsExtension(true, undefined, true)],
  });
  const cliKeys = await crypto.subtle.generateKey(EC_ALGO, true, ["sign", "verify"]);
  const cliCert = await X509CertificateGenerator.create({
    publicKey: cliKeys.publicKey,
    signingKey: caKeys.privateKey,
    subject: `CN=${LOCAL_CLI_ROLE}`,
    issuer: caName,
    ...VALIDITY,
    signingAlgorithm: EC_ALGO,
    extensions: [new BasicConstraintsExtension(false, undefined, true)],
  });
  const cliKeyPem = PemConverter.encode(
    await crypto.subtle.exportKey("pkcs8", cliKeys.privateKey),
    "PRIVATE KEY"
  );
  return {
    role: LOCAL_CLI_ROLE,
    port,
    database: "minsky",
    files: {
      caCert: `${caCert.toString("pem")}\n`,
      clientCert: `${cliCert.toString("pem")}\n`,
      clientKey: `${cliKeyPem}\n`,
      password,
    },
  };
}

beforeAll(async () => {
  basePayload = await buildSyntheticMaterial(INVENTED_PASSWORD, 51282);
  replacementPayload = await buildSyntheticMaterial(INVENTED_PASSWORD_2, 51283);
  secretMarkers = [
    INVENTED_PASSWORD,
    INVENTED_PASSWORD_2,
    basePayload.files.clientKey.split("\n")[1] ?? "",
    replacementPayload.files.clientKey.split("\n")[1] ?? "",
    machineA.privateKey.split("\n")[1] ?? "",
    machineB.privateKey.split("\n")[1] ?? "",
  ];
});

afterEach(() => {
  resetLocalCliSelectionStateForTests();
  while (tempHomes.length > 0) {
    const dir = tempHomes.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createDisposableHome(): { homeDir: string; checkoutDir: string } {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "minsky-pg-client-test-"));
  tempHomes.push(root);
  chmodSync(root, 0o700);
  const homeDir = join(root, "home");
  const checkoutDir = join(root, "checkout");
  mkdirSync(homeDir, { mode: 0o700 });
  chmodSync(homeDir, 0o700);
  mkdirSync(checkoutDir, { mode: 0o700 });
  return { homeDir, checkoutDir };
}

function assertNoSecretLeaked(text: string): void {
  for (const marker of secretMarkers) {
    expect(text).not.toContain(marker);
  }
}

async function sealForMachine(
  provider: CloudProvider,
  pair: { publicKey: string; privateKey: string },
  payload: PostgresClientPayload,
  overrides: Partial<PostgresClientBinding> = {}
) {
  const binding: PostgresClientBinding = {
    provider,
    workspaceId: "ws-synthetic-worker-1",
    conversationId: "conv-synthetic-worker-1",
    exchangeId: createExchangeId(),
    recipientFingerprint: fingerprint(pair.publicKey),
    ...overrides,
  };
  const pkg = await sealPostgresClientPackage(
    {
      binding,
      recipientPublicKey: pair.publicKey,
      payload,
      createdAt: FIXED_CREATED_AT,
    },
    { nowMs: FIXED_NOW_MS }
  );
  return { binding, sealed: serializePostgresClientPackage(pkg) };
}

function initialRequest(
  homeDir: string,
  checkoutDir: string,
  expectedBinding: PostgresClientBinding,
  sealedPackage: string
) {
  return {
    homeDir,
    checkoutDir,
    expectedBinding,
    expectedEndpoint: { database: "minsky", port: 51282 },
    sealedPackage,
    privateKey: machineA.privateKey,
  };
}

async function freshRequest(provider: CloudProvider) {
  const { binding, sealed } = await sealForMachine(provider, machineA, basePayload);
  const assignment = { ...binding, database: basePayload.database, port: basePayload.port };
  const privateKey = machineA.privateKey;
  const delivery = { expectedBinding: binding, sealedPackage: sealed, privateKey };
  return { ...createDisposableHome(), assignment, requestFreshDelivery: async () => delivery };
}

describe("assignment and delivery", () => {
  const deps = { nowMs: FIXED_NOW_MS };
  test.each([{ port: 54001 }, { database: "another" }, { workspaceId: "another" }])(
    "rejects a fresh package outside the assignment (%o) before selecting it",
    async (change) => {
      const request = await freshRequest("codex-cloud");
      const assignment = { ...request.assignment, ...change };
      const result = await ensurePostgresClientFiles({ ...request, assignment }, deps);
      expect(result.status).toBe("failed");
      expect(existsSync(join(request.homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH))).toBe(false);
    }
  );

  const phases = ["stage", "launch", "inspection", "reuse"];
  const files = ["password", "ca.crt", "tls.crt", "tls.key"];
  test.each(phases.flatMap((phase) => files.map((file) => ({ phase, file }))))(
    "rejects a substitution visible only to the CLI reader (%o)",
    async ({ phase, file }) => {
      const request = await freshRequest("claude-cloud");
      const reuse = phase === "inspection" || phase === "reuse";
      if (reuse) {
        expect((await ensurePostgresClientFiles(request, deps)).status).toBe("installed");
      }
      const real = realPostgresClientFs();
      // For reuse the first read supplies the digest. For new files the payload supplies it.
      const at = phase === "stage" ? 1 : phase === "reuse" ? 3 : 2;
      let reads = 0;
      let injected = false;
      let started = false;
      const readFile = (path: string) => {
        if (path.endsWith(`/${file}`) && ++reads === at) {
          injected = true;
          if (file === "ca.crt") return replacementPayload.files.caCert;
          if (file === "tls.crt") return replacementPayload.files.clientCert;
          if (file === "tls.key") return replacementPayload.files.clientKey;
          return `${INVENTED_PASSWORD_2}\n`;
        }
        return real.readFile(path);
      };
      const start = async () => {
        started = true;
      };
      const requestFreshDelivery = async () => {
        if (reuse) throw new Error("no new delivery");
        return request.requestFreshDelivery();
      };
      const result = await withPostgresClientFiles(
        { ...request, requestFreshDelivery },
        {},
        start,
        { ...deps, fs: { ...real, readFile } }
      );
      expect(injected).toBe(true);
      expect(started).toBe(false);
      expect(result.status).toBe("failed");
      assertNoSecretLeaked(JSON.stringify(result));
      expect(existsSync(join(request.homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH))).toBe(reuse);
    }
  );

  test.each([{ port: 54001 }, { database: "another" }, { passwordFile: "alternate" }])(
    "refuses a changed selection at launch even with the assigned TLS directory (%o)",
    async (change) => {
      const request = await freshRequest("claude-cloud");
      const selection = join(request.homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH);
      const fs = realPostgresClientFs();
      const redirect = { passwordFile: join(request.homeDir, "alternate") };
      fs.writePrivate(redirect.passwordFile, INVENTED_PASSWORD_2);
      const edit = "passwordFile" in change ? redirect : change;
      // Staging reads its own private file. Change only the published selection at launch.
      const readFile = (path: string) => {
        const raw = fs.readFile(path);
        return path === selection ? JSON.stringify({ ...JSON.parse(raw), ...edit }) : raw;
      };
      let started = false;
      const start = async () => {
        started = true;
      };
      const depsWithReader = { ...deps, fs: { ...fs, readFile } };
      const result = await withPostgresClientFiles(request, {}, start, depsWithReader);
      expect(started).toBe(false);
      expect(result).toMatchObject({ status: "failed", failedStep: "validate" });
    }
  );
});

test("an inherited controller route cannot start a worker after failed or successful delivery", async () => {
  const delivery = await freshRequest("claude-cloud");
  const deps = { nowMs: FIXED_NOW_MS };
  const controller = {
    HOME: delivery.homeDir,
    MINSKY_POSTGRES_URL: "postgresql://controller.example.invalid:5432/other",
  };
  const launched: string[] = [];
  const start = async (env: Record<string, string | undefined>) => {
    launched.push(env[POSTGRES_TLS_DIR_ENV] ?? "missing");
  };
  const options = {
    ...delivery,
    requestFreshDelivery: async (): Promise<never> => {
      throw new Error("no delivery");
    },
  };
  const failed = await withPostgresClientFiles(options, controller, start, deps);
  expect(failed.status).toBe("failed");
  expect(launched).toEqual([]);
  // This is why an ordinary launcher must stop. The local reader deliberately leaves
  // the existing route intact when delivery fails before creating a selection.
  const env = { ...controller };
  expect(applyLocalCliSelectionForHook(false, { env })).toEqual({ status: "absent" });
  expect(env.MINSKY_POSTGRES_URL).toBe(controller.MINSKY_POSTGRES_URL);

  const conflict = await withPostgresClientFiles(delivery, controller, start, deps);
  expect(conflict.status).toBe("failed");
  expect(launched).toEqual([]);
  // A refused launch must no longer install files. Install explicitly for the reuse checks.
  expect(existsSync(join(delivery.homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH))).toBe(false);
  const selected = await withPostgresClientFiles(delivery, FIRST_WORKER_ROUTE, start, deps);
  expect(selected.status).toBe("installed");
  if (selected.status === "installed") expect(launched).toEqual([selected.tlsDir]);
  launched.length = 0;
  const against = await withPostgresClientFiles(options, controller, start, deps);
  expect(against.status).toBe("failed");
  expect(launched).toEqual([]);
  const clean = await withPostgresClientFiles(options, { HOME: delivery.homeDir }, start, deps);
  expect(clean.status).toBe("reused");
  if (clean.status === "reused") expect(launched).toEqual([clean.tlsDir]);
});

test("child exit releases the lock and rolls back an unvalidated replacement", async () => {
  const first = await freshRequest("codex-cloud");
  const { homeDir, checkoutDir } = first;
  const deps = { nowMs: FIXED_NOW_MS };
  const { binding, sealed } = await sealForMachine("codex-cloud", machineB, replacementPayload);
  const assignment = { ...binding, database: "minsky", port: 51283 };
  // Only this synthetic request crosses stdin. An abrupt exit skips catch and finally.
  const interrupt = (before: boolean) => {
    const request = {
      homeDir,
      checkoutDir,
      expectedBinding: binding,
      expectedEndpoint: assignment,
      privateKey: machineB.privateKey,
      sealedPackage: sealed,
    };
    return Bun.spawn(
      [
        process.execPath,
        "-e",
        `
        import { installPostgresClientFiles, realPostgresClientFs } from "./postgres-client-files";
        const fs = realPostgresClientFs();
        const { request, before, nowMs } = await Bun.stdin.json();
        await installPostgresClientFiles(request, {
          nowMs,
          fs: {
            ...fs,
            lstat(path) {
              if (before && path.endsWith("/local-cli.json")) process.exit(37);
              return fs.lstat(path);
            },
            rename(from, to) {
              fs.rename(from, to);
              if (to.endsWith("/local-cli.json")) process.exit(38);
            },
          },
        });
      `,
      ],
      {
        cwd: import.meta.dir,
        env: { HOME: homeDir },
        timeout: 8000,
        stdin: Buffer.from(JSON.stringify({ request, before, ...deps })),
        stderr: "pipe",
      }
    ).exited;
  };
  expect(await interrupt(true)).toBe(37);
  const initial = await ensurePostgresClientFiles(first, deps);
  expect(initial.status).toBe("installed");
  if (initial.status !== "installed") return;
  const before = readFileSync(initial.selectionPath);
  expect(await interrupt(false)).toBe(38);
  const pending = readFileSync(initial.selectionPath);
  expect(pending.equals(before)).toBe(false);
  const preview = inspectInstalledPostgresClient(assignment, first, deps);
  expect(readFileSync(initial.selectionPath).equals(pending)).toBe(true);
  const recovered = await ensurePostgresClientFiles(first, deps);
  expect(recovered.status).toBe("reused");
  expect(preview.status).not.toBe("reusable");
  expect(readFileSync(initial.selectionPath).equals(before)).toBe(true);
  const root = join(homeDir, POSTGRES_CLIENT_STATE_DIR_RELATIVE, POSTGRES_CLIENT_DIR_NAME);
  expect(readdirSync(root)).toEqual([`install-${initial.binding.exchangeId}`]);
  expectWorkerCli(homeDir, initial, basePayload);
});

test.each([
  { workspaceId: "ws-other" },
  { conversationId: "conv-other" },
  { provider: "claude-cloud" as const },
])("a second assignment cannot take over a shared home (%o)", async (change) => {
  const paths = createDisposableHome();
  const original = await sealForMachine("codex-cloud", machineA, basePayload);
  const deps = { nowMs: FIXED_NOW_MS };
  const install = (packageForWorker: typeof original) =>
    installPostgresClientFiles(
      {
        ...paths,
        expectedEndpoint: basePayload,
        expectedBinding: packageForWorker.binding,
        sealedPackage: packageForWorker.sealed,
        privateKey: machineA.privateKey,
      },
      deps
    );
  expect((await install(original)).status).toBe("installed");
  const path = join(paths.homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH);
  const bytes = readFileSync(path);
  const other = await sealForMachine("codex-cloud", machineA, basePayload, change);
  const inspect = (binding: PostgresClientBinding) =>
    inspectInstalledPostgresClient(
      { ...binding, database: basePayload.database, port: basePayload.port },
      paths,
      deps
    );
  const inspection = inspect(other.binding);
  const result = await install(other);
  expect(result.status).toBe("failed");
  expect(inspection.status).toBe("incompatible");
  expect(readFileSync(path).equals(bytes)).toBe(true);
  expect(inspect(original.binding).status).toBe("reusable");
});

test("a wrong replacement endpoint leaves the earlier selection and client files intact", async () => {
  const { homeDir, checkoutDir } = createDisposableHome();
  const first = await sealForMachine("codex-cloud", machineA, basePayload);
  const initial = await installPostgresClientFiles(
    initialRequest(homeDir, checkoutDir, first.binding, first.sealed),
    { nowMs: FIXED_NOW_MS }
  );
  expect(initial.status).toBe("installed");
  if (initial.status !== "installed") return;
  const before = readFileSync(initial.selectionPath, "utf8");
  const second = await sealForMachine("codex-cloud", machineB, replacementPayload);
  const replacement = {
    homeDir,
    checkoutDir,
    assignment: { ...second.binding, database: "minsky", port: replacementPayload.port },
    requestFreshDelivery: async () => ({
      expectedBinding: second.binding,
      sealedPackage: second.sealed,
      privateKey: machineB.privateKey,
    }),
  };
  const deps = { nowMs: FIXED_NOW_MS };
  const result = await ensurePostgresClientFiles(
    { ...replacement, assignment: { ...replacement.assignment, port: 51282 } },
    deps
  );
  expect(result.status).toBe("failed");
  expect(readFileSync(initial.selectionPath, "utf8")).toBe(before);
  expect(existsSync(initial.passwordFile)).toBe(true);

  // The package is valid this time, but the launch still points at the old endpoint.
  let launched = false;
  const conflict = await withPostgresClientFiles(
    replacement,
    FIRST_WORKER_ROUTE,
    async () => {
      launched = true;
    },
    deps
  );
  expect(launched).toBe(false);
  expect(conflict).toMatchObject({
    status: "failed",
    failedStep: "validate",
    preservedPrevious: true,
  });
  expect(readFileSync(initial.selectionPath, "utf8")).toBe(before);
  expectWorkerCli(homeDir, initial, basePayload);
});

describe("checkout separation", () => {
  test.each(["home-sibling", "alias", "absent", "root", "overlap", "unreported"] as const)(
    "checks the actual checkout against the state destination (%s)",
    async (scenario) => {
      const { homeDir, checkoutDir } = createDisposableHome();
      const nested = join(homeDir, "work");
      mkdirSync(nested);
      const alias = join(checkoutDir, "link");
      symlinkSync(homeDir, alias);
      const cases = {
        "home-sibling": nested,
        alias,
        absent: join(homeDir, "absent"),
        root: "/",
        overlap: homeDir,
        unreported: "",
      };
      const { binding, sealed } = await sealForMachine("codex-cloud", machineA, basePayload);
      const request = {
        expectedEndpoint: { database: "minsky", port: 51282 },
        homeDir,
        checkoutDir: cases[scenario],
        expectedBinding: binding,
        sealedPackage: sealed,
        privateKey: machineA.privateKey,
      };
      if (scenario === "unreported") Reflect.deleteProperty(request, "checkoutDir");
      const result = await installPostgresClientFiles(request, { nowMs: FIXED_NOW_MS });
      const ok = scenario === "home-sibling";
      expect(result.status).toBe(ok ? "installed" : "failed");
      expect(existsSync(join(homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH))).toBe(ok);
      expect(readdirSync(nested)).toEqual([]);
    }
  );
});

describe("exclusive client publication", () => {
  test("a maintenance hold and a replacement cannot publish over each other", async () => {
    const { homeDir, checkoutDir } = createDisposableHome();
    const state = join(homeDir, POSTGRES_CLIENT_STATE_DIR_RELATIVE);
    const selector = join(homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH);
    const before = join(state, "local-database-before");
    const hold = (...args: string[]) =>
      Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "..", "select-local-database.ts"),
          "hold",
          ...args,
        ],
        { cwd: homeDir, env: { HOME: homeDir, MINSKY_STATE_DIR: state }, timeout: 8000 }
      ).exitCode;

    expect(hold()).toBe(0);
    expect(existsSync(state)).toBe(false);
    const request = async (pair: typeof machineA) => {
      const { binding, sealed } = await sealForMachine("codex-cloud", pair, basePayload);
      return {
        homeDir,
        checkoutDir,
        expectedEndpoint: basePayload,
        expectedBinding: binding,
        sealedPackage: sealed,
        privateKey: pair.privateKey,
      };
    };
    const first = await installPostgresClientFiles(await request(machineA), {
      nowMs: FIXED_NOW_MS,
    });
    expect(first.status).toBe("installed");
    const real = realPostgresClientFs();
    const during: number[] = [];
    const replacement = await installPostgresClientFiles(await request(machineB), {
      nowMs: FIXED_NOW_MS,
      fs: {
        ...real,
        rename(from, to) {
          // The installer has checked the old selection and is about to replace it.
          if (to === selector) during.push(hold("--execute"));
          real.rename(from, to);
        },
      },
    });
    expect(during).toEqual([1]);
    expect(existsSync(before)).toBe(false);
    expect(replacement.status).toBe("installed");
    expect(hold("--execute")).toBe(0);
    const blocked = await installPostgresClientFiles(await request(machineA), {
      nowMs: FIXED_NOW_MS,
    });
    expect(blocked).toMatchObject({ status: "failed", failedStep: "existing-selection" });
    expect(JSON.parse(readFileSync(selector, "utf8"))).toEqual({ version: 1, mode: "hold" });
  });

  test("only one overlapping installation publishes, leaving the winning selection usable", async () => {
    const { homeDir, checkoutDir } = createDisposableHome();
    const packages = await Promise.all(
      [machineA, machineB].map(async (pair) => ({
        pair,
        ...(await sealForMachine("codex-cloud", pair, basePayload)),
      }))
    );
    const results = await Promise.all(
      packages.map(({ binding, pair, sealed }) =>
        installPostgresClientFiles(
          {
            homeDir,
            checkoutDir,
            expectedEndpoint: { database: "minsky", port: 51282 },
            expectedBinding: binding,
            sealedPackage: sealed,
            privateKey: pair.privateKey,
          },
          { nowMs: FIXED_NOW_MS }
        )
      )
    );
    expect(results.filter((x) => x.status === "installed")).toHaveLength(1);
    expect(results.filter((x) => x.status === "failed")).toHaveLength(1);
    const winner = results.find((x) => x.status === "installed");
    if (winner?.status !== "installed") throw new Error("missing successful installation");
    expect(
      inspectInstalledPostgresClient(
        { ...winner.binding, database: "minsky", port: 51282 },
        { homeDir, checkoutDir },
        { nowMs: FIXED_NOW_MS }
      ).status
    ).toBe("reusable");
  });

  test.each(["pending", "staging", "selection"] as const)(
    "preserves pre-existing entries belonging to another install (%s)",
    async (scenario) => {
      const { homeDir, checkoutDir } = createDisposableHome();
      const { binding, sealed } = await sealForMachine("codex-cloud", machineA, basePayload);
      const stateDir = join(homeDir, POSTGRES_CLIENT_STATE_DIR_RELATIVE);
      const clientRoot = join(stateDir, POSTGRES_CLIENT_DIR_NAME);
      mkdirSync(clientRoot, { recursive: true, mode: 0o700 });
      const nonce = "0011223344556677";
      const path = {
        pending: join(clientRoot, `install-${createExchangeId()}`),
        staging: join(clientRoot, `.staging-${binding.exchangeId}-${nonce}`),
        selection: join(stateDir, `.local-cli.json.tmp-${binding.exchangeId}-${nonce}`),
      }[scenario];
      if (scenario === "selection") writeFileSync(path, "reserved", { mode: 0o600 });
      else mkdirSync(path, { mode: 0o700 });
      const result = await installPostgresClientFiles(
        {
          homeDir,
          checkoutDir,
          expectedEndpoint: { database: "minsky", port: 51282 },
          expectedBinding: binding,
          sealedPackage: sealed,
          privateKey: machineA.privateKey,
        },
        { nowMs: FIXED_NOW_MS, randomHex: () => nonce }
      );
      expect(result.status).toBe(scenario === "pending" ? "installed" : "failed");
      expect(existsSync(path)).toBe(true);
      if (scenario === "selection") expect(readFileSync(path, "utf8")).toBe("reserved");
    }
  );
});

test("publication rechecks the selection after staging and preserves a concurrent hold", async () => {
  const { homeDir, checkoutDir } = createDisposableHome();
  const { binding, sealed } = await sealForMachine("codex-cloud", machineA, basePayload);
  const real = realPostgresClientFs();
  const selector = join(homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH);
  const hold = JSON.stringify({ hold: true });
  const result = await installPostgresClientFiles(
    initialRequest(homeDir, checkoutDir, binding, sealed),
    {
      nowMs: FIXED_NOW_MS,
      fs: {
        ...real,
        rename(from, to) {
          real.rename(from, to);
          if (to.endsWith(`/install-${binding.exchangeId}`)) real.writePrivate(selector, hold);
        },
      },
    }
  );
  expect(result.status).toBe("failed");
  expect(readFileSync(selector, "utf8")).toBe(hold);
  expect(
    readdirSync(join(homeDir, POSTGRES_CLIENT_STATE_DIR_RELATIVE, POSTGRES_CLIENT_DIR_NAME))
  ).toEqual([]);
});

test("a hold created after the final absent read wins the first publication", async () => {
  const { homeDir, checkoutDir } = createDisposableHome();
  const { binding, sealed } = await sealForMachine("codex-cloud", machineA, basePayload);
  const real = realPostgresClientFs();
  const selector = join(homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH);
  const hold = JSON.stringify({ hold: true });
  let staged = false;
  let intervened = false;
  const result = await installPostgresClientFiles(
    initialRequest(homeDir, checkoutDir, binding, sealed),
    {
      nowMs: FIXED_NOW_MS,
      fs: {
        ...real,
        rename(from, to) {
          real.rename(from, to);
          if (to.endsWith(`/install-${binding.exchangeId}`)) staged = true;
        },
        lstat(path) {
          const seen = real.lstat(path);
          if (staged && path === selector && !seen && !intervened) {
            intervened = true;
            real.writePrivate(selector, hold);
          }
          return seen;
        },
      },
    }
  );
  expect(intervened).toBe(true);
  expect(readFileSync(selector, "utf8")).toBe(hold);
  expect(result).toMatchObject({
    status: "failed",
    failedStep: "publish",
    preservedPrevious: true,
  });
  const state = join(homeDir, POSTGRES_CLIENT_STATE_DIR_RELATIVE);
  expect(readdirSync(join(state, POSTGRES_CLIENT_DIR_NAME))).toEqual([]);
  expect(readdirSync(state).filter((name) => name.startsWith(".local-cli.json.tmp-"))).toEqual([]);
});

test("inspection rejects a redirected client file before reading any redirected material", async () => {
  const { homeDir, checkoutDir } = createDisposableHome();
  const { binding, sealed } = await sealForMachine("codex-cloud", machineA, basePayload);
  const expectedEndpoint = { database: "minsky", port: 51282 };
  const installed = await installPostgresClientFiles(
    {
      expectedEndpoint,
      homeDir,
      checkoutDir,
      expectedBinding: binding,
      sealedPackage: sealed,
      privateKey: machineA.privateKey,
    },
    { nowMs: FIXED_NOW_MS }
  );
  expect(installed.status).toBe("installed");
  if (installed.status !== "installed") return;
  const client = join(installed.tlsDir, "tls.crt");
  const real = realPostgresClientFs();
  const redirected = join(homeDir, "synthetic-client");
  real.rename(client, redirected);
  symlinkSync(redirected, client);
  const reads: string[] = [];
  const checked = inspectInstalledPostgresClient(
    { ...binding, ...expectedEndpoint },
    { homeDir, checkoutDir },
    {
      nowMs: FIXED_NOW_MS,
      fs: {
        ...real,
        readFile(path) {
          reads.push(path);
          return real.readFile(path);
        },
      },
    }
  );
  expect(reads).not.toContain(client);
  expect(checked.status).toBe("incompatible");
});

function expectWorkerCli(
  homeDir: string,
  installed: { tlsDir: string; passwordFile: string },
  payload: PostgresClientPayload
) {
  // Model a fresh CLI process for every delivery, without opening a database connection.
  resetLocalCliSelectionStateForTests();
  const stat = realPostgresClientFs().lstat;
  const myUid = typeof process.getuid === "function" ? process.getuid() : null;
  // The service URL must name this machine's endpoint. An old machine's port is a
  // different database to the CLI and takes precedence over the local selection.
  const cliEnv: Record<string, string | undefined> = {
    HOME: homeDir,
    MINSKY_POSTGRES_URL: `postgresql://minsky_mcp:x@127.0.0.1:${payload.port}/${payload.database}?sslmode=verify-full`,
    DATABASE_URL: "postgresql://unrelated:x@db.example.com/other",
    MINSKY_AUTO_MIGRATE: "true",
  };
  const cliResult = applyLocalCliSelection({
    env: cliEnv,
    argv: ["tasks", "list"],
    uid: myUid,
    stat,
    readFile: (path) => readFileSync(path, "utf8"),
    configurationInitialized: false,
  });
  expect(cliResult).toEqual({ status: "applied" });
  expect(cliEnv[POSTGRES_TLS_DIR_ENV]).toBe(installed.tlsDir);
  expect(installed.passwordFile).toBe(join(installed.tlsDir, "..", "password"));
  expect(cliEnv.MINSKY_AUTO_MIGRATE).toBe("false");
  expect(cliEnv.MINSKY_POSTGRES_URL).toBeUndefined();
  expect(cliEnv.DATABASE_URL).toBeUndefined();

  const loadedConfig = loadEnvironmentConfiguration(cliEnv);
  const expectedDsn = `postgresql://minsky_cli@127.0.0.1:${payload.port}/${payload.database}?sslmode=verify-full`;
  expect(loadedConfig.persistence?.postgres?.connectionString).toBe(expectedDsn);
  expect(loadedConfig.persistence?.postgres?.sessionConnectionString).toBe(expectedDsn);
  assertNoSecretLeaked(JSON.stringify(loadedConfig));

  // Construct a synthetic postgres-js client through the real TLS boundary.
  let capturedOptions: PostgresTlsConnection | undefined;
  const fakePostgresFactory = ((opts: unknown) => {
    capturedOptions = opts as PostgresTlsConnection;
    return {};
  }) as unknown as Parameters<typeof createPostgresClientWithOptionalTls>[0];
  createPostgresClientWithOptionalTls(fakePostgresFactory, expectedDsn, {}, { env: cliEnv });
  expect(capturedOptions).toEqual({
    host: "127.0.0.1",
    port: payload.port,
    database: payload.database,
    username: LOCAL_CLI_ROLE,
    password: payload.files.password,
    ssl: {
      ca: payload.files.caCert,
      cert: payload.files.clientCert,
      key: payload.files.clientKey,
      rejectUnauthorized: true,
      servername: "localhost",
    },
  });

  // CLI-only login isolation: schema migration login is refused.
  expect(() =>
    resolveLocalMigrationLogin(expectedDsn, {
      env: { HOME: homeDir },
      argv: ["persistence", "migrate"],
      uid: myUid,
      stat,
      readFile: (path) => readFileSync(path, "utf8"),
      configurationInitialized: false,
    })
  ).toThrow(LocalCliSelectionError);

  // Real hook selection resolves the same installed files.
  const hookEnv: Record<string, string | undefined> = { HOME: homeDir };
  expect(applyLocalCliSelectionForHook(false, { env: hookEnv })).toEqual({ status: "applied" });
  expect(hookEnv[POSTGRES_TLS_DIR_ENV]).toBe(installed.tlsDir);
  expect(loadEnvironmentConfiguration(hookEnv).persistence?.postgres?.connectionString).toBe(
    expectedDsn
  );
}

describe("AT1: real disposable test home installation and CLI/hook client resolution", () => {
  test("installs owner-only client files outside checkout and resolves exact CLI & hook connections", async () => {
    const { homeDir, checkoutDir } = createDisposableHome();
    const { binding, sealed } = await sealForMachine("codex-cloud", machineA, basePayload);

    const installed = await installPostgresClientFiles(
      initialRequest(homeDir, checkoutDir, binding, sealed),
      { nowMs: FIXED_NOW_MS }
    );

    expect(installed.status).toBe("installed");
    if (installed.status !== "installed") return;
    assertNoSecretLeaked(JSON.stringify(installed));

    const expectedSelectionPath = join(homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH);
    expect(installed.selectionPath).toBe(expectedSelectionPath);
    expect(installed.database).toBe("minsky");
    expect(installed.port).toBe(51282);
    expect(installed.role).toBe(LOCAL_CLI_ROLE);
    expect(installed.replacedPrevious).toBe(false);

    // Checkout remains untouched.
    expect(readdirSync(checkoutDir)).toEqual([]);

    // Verify ownership and owner-only permissions on directories and files.
    const myUid = typeof process.getuid === "function" ? process.getuid() : null;
    const stateDir = join(homeDir, POSTGRES_CLIENT_STATE_DIR_RELATIVE);
    const clientRoot = join(stateDir, POSTGRES_CLIENT_DIR_NAME);
    const installDir = join(clientRoot, `install-${binding.exchangeId}`);
    for (const dirPath of [stateDir, clientRoot, installDir, installed.tlsDir]) {
      const stat = lstatSync(dirPath);
      expect(stat.isDirectory()).toBe(true);
      expect(stat.mode & 0o777).toBe(0o700);
      if (myUid !== null) expect(stat.uid).toBe(myUid);
    }
    for (const filePath of [
      expectedSelectionPath,
      join(installed.tlsDir, "ca.crt"),
      join(installed.tlsDir, "tls.crt"),
      join(installed.tlsDir, "tls.key"),
      installed.passwordFile,
      join(installDir, POSTGRES_CLIENT_METADATA_FILE),
    ]) {
      const stat = lstatSync(filePath);
      expect(stat.isFile()).toBe(true);
      expect(stat.mode & 0o777).toBe(0o600);
      if (myUid !== null) expect(stat.uid).toBe(myUid);
    }

    // Selection file carries references only (no password, no migrate block).
    const selectionJson = readFileSync(expectedSelectionPath, "utf8");
    assertNoSecretLeaked(selectionJson);
    const parsedSelection = JSON.parse(selectionJson) as Record<string, unknown>;
    expect(parsedSelection).toEqual({
      version: 1,
      mode: "cli",
      port: 51282,
      database: "minsky",
      tlsDir: installed.tlsDir,
      passwordFile: installed.passwordFile,
    });
    expect("migrate" in parsedSelection).toBe(false);

    // Metadata file carries no secrets.
    assertNoSecretLeaked(readFileSync(join(installDir, POSTGRES_CLIENT_METADATA_FILE), "utf8"));

    expectWorkerCli(homeDir, installed, basePayload);
  });
});

describe("AT2: interrupted installs, incompatible paths, preservation and no fallback", () => {
  test("interrupted fresh install cleans up staging and leaves no partial selection or controller fallback", async () => {
    const { homeDir, checkoutDir } = createDisposableHome();
    const { binding, sealed } = await sealForMachine("claude-cloud", machineA, basePayload);
    const realFs = realPostgresClientFs();
    let writes = 0;

    const result = await installPostgresClientFiles(
      initialRequest(homeDir, checkoutDir, binding, sealed),
      {
        nowMs: FIXED_NOW_MS,
        fs: {
          ...realFs,
          writePrivate(path, content) {
            writes += 1;
            if (writes === 3) throw new Error(`simulated write interruption ${INVENTED_PASSWORD}`);
            realFs.writePrivate(path, content);
          },
        },
      }
    );

    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.failedStep).toBe("stage");
    expect(result.preservedPrevious).toBe(false);
    assertNoSecretLeaked(JSON.stringify(result));

    const selectionPath = join(homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH);
    expect(existsSync(selectionPath)).toBe(false);
    const clientRoot = join(homeDir, POSTGRES_CLIENT_STATE_DIR_RELATIVE, POSTGRES_CLIENT_DIR_NAME);
    if (existsSync(clientRoot)) {
      expect(readdirSync(clientRoot)).toEqual([]);
    }

    // No fallback to controller settings: CLI selection reports absent without adopting controller DSN.
    const env: Record<string, string | undefined> = { HOME: homeDir };
    expect(applyLocalCliSelectionForHook(false, { env })).toEqual({ status: "absent" });
    expect(env[POSTGRES_TLS_DIR_ENV]).toBeUndefined();
  });

  const faults = ["rename", "ca.crt", "tls.crt", "tls.key", "password", "read", "hold", "success"];
  test.each([...faults, "rotate-rename", "rotate-read", "rotate-success"])(
    "protects the previous login through replacement and final validation (%s)",
    async (scenario) => {
      const rotate = scenario.startsWith("rotate-");
      const fault = scenario.replace(/^rotate-/, "");
      const first = await freshRequest("codex-cloud");
      const { homeDir, checkoutDir } = first;
      const deps = { nowMs: FIXED_NOW_MS };
      const initial = await ensurePostgresClientFiles(first, deps);
      expect(initial.status).toBe("installed");
      if (initial.status !== "installed") return;
      const selection = initial.selectionPath;
      const before = readFileSync(selection, "utf8");
      const root = join(homeDir, POSTGRES_CLIENT_STATE_DIR_RELATIVE, POSTGRES_CLIENT_DIR_NAME);
      const real = realPostgresClientFs();
      const hold = JSON.stringify({ version: 1, mode: "hold" });
      const port = rotate ? basePayload.port : replacementPayload.port;
      const { binding, sealed } = await sealForMachine("codex-cloud", machineB, {
        ...replacementPayload,
        port,
      });
      const passwordMatches = (dir: string, password: string) => {
        const url = `postgresql://minsky_cli@127.0.0.1:${port}/minsky?sslmode=verify-full`;
        const env = { [POSTGRES_TLS_DIR_ENV]: dir };
        return resolvePostgresTlsConnection(url, { env })?.password === password;
      };
      if (rotate) expect(passwordMatches(initial.tlsDir, INVENTED_PASSWORD)).toBe(true);
      const request = {
        homeDir,
        checkoutDir,
        assignment: { ...binding, database: "minsky", port },
        requestFreshDelivery: async () => ({
          expectedBinding: binding,
          sealedPackage: sealed,
          privateKey: machineB.privateKey,
        }),
      };
      const original: Record<string, string> = {
        "ca.crt": basePayload.files.caCert,
        "tls.crt": basePayload.files.clientCert,
        "tls.key": basePayload.files.clientKey,
        password: `${basePayload.files.password}\n`,
      };
      let published = false;
      let injected = false;
      let held = false;
      let lockedAtCheck = false;
      const launches: (string | undefined)[] = [];
      const start = async (env: Record<string, string | undefined>) => {
        launches.push(env[POSTGRES_TLS_DIR_ENV]);
      };
      const result = await withPostgresClientFiles(request, {}, start, {
        ...deps,
        fs: {
          ...real,
          lockDirectory(path) {
            const unlock = real.lockDirectory(path);
            held = true;
            return () => {
              held = false;
              unlock();
            };
          },
          writePrivate(path, value) {
            // A successful write can still leave well-formed material from a different machine.
            const substitute = original[fault];
            if (substitute && path.endsWith(`/${fault}`)) {
              injected = true;
              real.writePrivate(path, substitute);
            } else real.writePrivate(path, value);
          },
          rename(from, to) {
            if (to === selection && fault === "rename") {
              injected = true;
              throw new Error(`simulated rename crash ${INVENTED_PASSWORD_2}`);
            }
            real.rename(from, to);
            if (to === selection) published = true;
          },
          readFile(path) {
            if (path === selection && published && !injected) {
              lockedAtCheck = held;
              if (fault === "hold" || fault === "read") {
                injected = true;
                if (fault === "hold") {
                  real.writePrivate(`${selection}.hold`, hold);
                  real.rename(`${selection}.hold`, selection);
                }
                throw new Error(`final read failed ${INVENTED_PASSWORD_2}`);
              }
            }
            return real.readFile(path);
          },
        },
      });
      assertNoSecretLeaked(JSON.stringify(result));
      // Check the live process before any helper resets or reapplies the selection.
      if (rotate && result.status === "failed") {
        expect(passwordMatches(initial.tlsDir, INVENTED_PASSWORD)).toBe(true);
      }
      if (fault === "success") {
        expect(result.status).toBe("installed");
        if (rotate && result.status === "installed") {
          expect(passwordMatches(result.tlsDir, INVENTED_PASSWORD_2)).toBe(true);
        }
        expect(lockedAtCheck).toBe(true);
        if (result.status === "installed") expect(launches).toEqual([result.tlsDir]);
        expect(readdirSync(root)).toEqual([`install-${binding.exchangeId}`]);
        return;
      }
      expect(injected).toBe(true);
      expect(launches).toEqual([]);
      expect(result).toMatchObject({
        status: "failed",
        failedStep: fault === "rename" ? "publish" : "validate",
        preservedPrevious: true,
      });
      expect(published).toBe(fault === "read" || fault === "hold");
      if (published) expect(lockedAtCheck).toBe(true);
      expect(existsSync(initial.passwordFile)).toBe(true);
      if (fault === "hold") {
        expect(readFileSync(selection, "utf8")).toBe(hold);
        return;
      }
      expect(readFileSync(selection, "utf8")).toBe(before);
      expect(readdirSync(root)).toEqual([`install-${initial.binding.exchangeId}`]);
      // Checks both hook and CLI selection against the original endpoint and all four files.
      expectWorkerCli(homeDir, initial, basePayload);
    }
  );

  test("refuses checkout destination, symlinks, unsafe permissions, operator Mac config, hold and migrate selection", async () => {
    const { binding, sealed } = await sealForMachine("codex-cloud", machineA, basePayload);

    const install = (homeDir: string, checkoutDir: string) =>
      installPostgresClientFiles(
        {
          expectedEndpoint: { database: "minsky", port: 51282 },
          expectedBinding: binding,
          sealedPackage: sealed,
          privateKey: machineA.privateKey,
          homeDir,
          checkoutDir,
        },
        { nowMs: FIXED_NOW_MS }
      );

    // 1. Destination overlapping checkout is refused.
    {
      const { checkoutDir } = createDisposableHome();
      const nestedHome = join(checkoutDir, "nested-home");
      mkdirSync(nestedHome, { mode: 0o700 });
      const res = await install(nestedHome, checkoutDir);
      expect(res.status).toBe("failed");
      expect(existsSync(join(nestedHome, LOCAL_CLI_SELECTION_RELATIVE_PATH))).toBe(false);
    }

    // 2. Symlink at local-cli.json is refused without overwriting target.
    {
      const { homeDir, checkoutDir } = createDisposableHome();
      const stateDir = join(homeDir, POSTGRES_CLIENT_STATE_DIR_RELATIVE);
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const decoy = join(homeDir, "decoy.json");
      writeFileSync(decoy, '{"keep":true}', { mode: 0o600 });
      symlinkSync(decoy, join(homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH));
      const res = await install(homeDir, checkoutDir);
      expect(res.status).toBe("failed");
      expect(readFileSync(decoy, "utf8")).toBe('{"keep":true}');
    }

    // 3. Operator's existing Mac configuration outside managed postgres-client/ is preserved untouched.
    {
      const { homeDir, checkoutDir } = createDisposableHome();
      const stateDir = join(homeDir, POSTGRES_CLIENT_STATE_DIR_RELATIVE);
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const selectionPath = join(homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH);
      const operatorConfig = JSON.stringify({
        version: 1,
        mode: "cli",
        port: 5433,
        database: "minsky",
        tlsDir: join(homeDir, "operator-mac-tls"),
        passwordFile: join(homeDir, "operator-mac-pw"),
      });
      writeFileSync(selectionPath, operatorConfig, { mode: 0o600 });

      const inspected = inspectInstalledPostgresClient(
        {
          provider: binding.provider,
          workspaceId: binding.workspaceId,
          conversationId: binding.conversationId,
          recipientFingerprint: binding.recipientFingerprint,
          database: "minsky",
          port: 51282,
        },
        { homeDir, checkoutDir },
        { nowMs: FIXED_NOW_MS }
      );
      expect(inspected.status).toBe("incompatible");

      const res = await install(homeDir, checkoutDir);
      expect(res.status).toBe("failed");
      expect(readFileSync(selectionPath, "utf8")).toBe(operatorConfig);
    }

    // 4. Existing maintenance hold is preserved untouched.
    {
      const { homeDir, checkoutDir } = createDisposableHome();
      const stateDir = join(homeDir, POSTGRES_CLIENT_STATE_DIR_RELATIVE);
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const selectionPath = join(homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH);
      const holdConfig = JSON.stringify({ version: 1, mode: "hold" });
      writeFileSync(selectionPath, holdConfig, { mode: 0o600 });

      const res = await install(homeDir, checkoutDir);
      expect(res.status).toBe("failed");
      expect(readFileSync(selectionPath, "utf8")).toBe(holdConfig);
    }

    // 5. Group/other-accessible state dir (0o755) is refused.
    {
      const { homeDir, checkoutDir } = createDisposableHome();
      const stateDir = join(homeDir, POSTGRES_CLIENT_STATE_DIR_RELATIVE);
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      chmodSync(stateDir, 0o755);

      const res = await install(homeDir, checkoutDir);
      expect(res.status).toBe("failed");
    }

    // 6. Existing selection with a migration login block is refused and preserved untouched.
    {
      const { homeDir, checkoutDir } = createDisposableHome();
      const stateDir = join(homeDir, POSTGRES_CLIENT_STATE_DIR_RELATIVE);
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const selectionPath = join(homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH);
      const migrateConfig = JSON.stringify({
        version: 1,
        mode: "cli",
        port: 5433,
        database: "minsky",
        tlsDir: join(stateDir, POSTGRES_CLIENT_DIR_NAME, `install-${binding.exchangeId}`, "tls"),
        passwordFile: join(
          stateDir,
          POSTGRES_CLIENT_DIR_NAME,
          `install-${binding.exchangeId}`,
          "password"
        ),
        migrate: {
          tlsDir: join(homeDir, "migrate-tls"),
          passwordFile: join(homeDir, "migrate-pw"),
        },
      });
      writeFileSync(selectionPath, migrateConfig, { mode: 0o600 });

      const res = await install(homeDir, checkoutDir);
      expect(res.status).toBe("failed");
      expect(readFileSync(selectionPath, "utf8")).toBe(migrateConfig);
    }

    // 7. Corrupted package over a working installation fails cleanly and preserves prior selection.
    {
      const { homeDir, checkoutDir } = createDisposableHome();
      const first = await sealForMachine("claude-cloud", machineA, basePayload);
      const initial = await installPostgresClientFiles(
        initialRequest(homeDir, checkoutDir, first.binding, first.sealed),
        { nowMs: FIXED_NOW_MS }
      );
      expect(initial.status).toBe("installed");
      if (initial.status !== "installed") return;
      const before = readFileSync(initial.selectionPath, "utf8");

      const corrupted = await installPostgresClientFiles(
        {
          expectedEndpoint: { database: "minsky", port: 51282 },
          expectedBinding: first.binding,
          sealedPackage: '{"version":1,"kind":"postgres-client-package"}',
          privateKey: machineA.privateKey,
          homeDir,
          checkoutDir,
        },
        { nowMs: FIXED_NOW_MS }
      );
      expect(corrupted.status).toBe("failed");
      if (corrupted.status === "failed") {
        expect(corrupted.failedStep).toBe("open");
        expect(corrupted.preservedPrevious).toBe(true);
      }
      expect(readFileSync(initial.selectionPath, "utf8")).toBe(before);
    }
  });
});

describe("AT3: both providers, safe reuse, replacement machine and independent enrollment", () => {
  const SHARED_WORKSPACE_ID = "ws-shared-boundary";
  const SHARED_CONVERSATION_ID = "conv-shared-boundary";

  test.each([...CLOUD_PROVIDERS])(
    "reuses a valid setup for provider %s without reissuing, and requires fresh delivery on a replacement machine",
    async (provider) => {
      const dirs = createDisposableHome();
      const { homeDir, checkoutDir } = dirs;
      const deps = { nowMs: FIXED_NOW_MS };
      const owner = {
        workspaceId: SHARED_WORKSPACE_ID,
        conversationId: SHARED_CONVERSATION_ID,
      };
      const assignment = (pair: typeof machineA, port: number) => ({
        ...owner,
        provider,
        recipientFingerprint: fingerprint(pair.publicKey),
        database: "minsky",
        port,
      });
      let deliveries = 0;
      const deliver = async (pair: typeof machineA, payload: PostgresClientPayload) => {
        deliveries += 1;
        const { binding, sealed } = await sealForMachine(provider, pair, payload, owner);
        return { expectedBinding: binding, sealedPackage: sealed, privateKey: pair.privateKey };
      };

      // 1. Fresh machine A installs via ensurePostgresClientFiles.
      const firstResult = await ensurePostgresClientFiles(
        {
          ...dirs,
          assignment: assignment(machineA, 51282),
          requestFreshDelivery: () => deliver(machineA, basePayload),
        },
        deps
      );
      expect(firstResult.status).toBe("installed");
      if (firstResult.status !== "installed") return;
      expectWorkerCli(homeDir, firstResult, basePayload);
      expect(deliveries).toBe(1);

      // 2. Same machine + assignment reuses the valid setup without reissuing credentials.
      const reuseResult = await ensurePostgresClientFiles(
        {
          ...dirs,
          assignment: assignment(machineA, 51282),
          requestFreshDelivery: async () => {
            deliveries += 1;
            throw new Error("should not reissue credentials for valid existing installation");
          },
        },
        { nowMs: FIXED_NOW_MS }
      );
      expect(reuseResult.status).toBe("reused");
      if (reuseResult.status !== "reused") return;
      expectWorkerCli(homeDir, reuseResult, basePayload);
      expect(deliveries).toBe(1);

      // 3. Replacement machine B cannot reuse machine A's installation (needs fresh delivery).
      const replacementInspection = inspectInstalledPostgresClient(
        assignment(machineB, 51282),
        dirs,
        deps
      );
      expect(replacementInspection.status).toBe("needs-fresh-delivery");

      // Stale package sealed for machine A is refused by machine B.
      const stale = await sealForMachine(provider, machineA, basePayload, owner);
      const staleAttempt = await installPostgresClientFiles(
        {
          expectedEndpoint: { database: "minsky", port: 51282 },
          expectedBinding: {
            ...stale.binding,
            recipientFingerprint: fingerprint(machineB.publicKey),
          },
          sealedPackage: stale.sealed,
          privateKey: machineB.privateKey,
          homeDir,
          checkoutDir,
        },
        { nowMs: FIXED_NOW_MS }
      );
      expect(staleAttempt.status).toBe("failed");

      // Fresh exchange for replacement machine B succeeds and replaces machine A's install cleanly.
      const replaced = await ensurePostgresClientFiles(
        {
          ...dirs,
          assignment: assignment(machineB, 51283),
          requestFreshDelivery: () => deliver(machineB, replacementPayload),
        },
        deps
      );
      expect(replaced.status).toBe("installed");
      if (replaced.status !== "installed") return;
      expect(replaced.replacedPrevious).toBe(true);
      expect(replaced.port).toBe(51283);
      expectWorkerCli(homeDir, replaced, replacementPayload);
      let launched = false;
      const staleRoute = await withPostgresClientFiles(
        {
          homeDir,
          checkoutDir,
          assignment: {
            ...replaced.binding,
            port: replacementPayload.port,
            database: replacementPayload.database,
          },
          requestFreshDelivery: async () => {
            throw new Error("a valid replacement requires no new delivery");
          },
        },
        FIRST_WORKER_ROUTE,
        async () => {
          launched = true;
        },
        { nowMs: FIXED_NOW_MS }
      );
      expect(staleRoute).toMatchObject({
        status: "failed",
        failedStep: "validate",
        preservedPrevious: true,
      });
      expect(launched).toBe(false);
      expect(deliveries).toBe(2);

      // Superseded install directory from machine A was pruned after atomic publish.
      const clientRoot = join(
        homeDir,
        POSTGRES_CLIENT_STATE_DIR_RELATIVE,
        POSTGRES_CLIENT_DIR_NAME
      );
      expect(readdirSync(clientRoot)).toEqual([`install-${replaced.binding.exchangeId}`]);
    }
  );

  test("Tailnet enrollment handover remains completely independent of Postgres file delivery", () => {
    const { homeDir } = createDisposableHome();
    // No Postgres files installed in this home, yet short Tailnet key handover completes cleanly.
    const exchangeId = createExchangeId();
    const sealed = sealSecret(INVENTED_TAILNET_KEY, machineA.publicKey, exchangeId);
    expect(openSecret(sealed, machineA.privateKey, exchangeId)).toBe(INVENTED_TAILNET_KEY);
    expect(existsSync(join(homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH))).toBe(false);
  });
});

describe("AT4: CLI dry-run default, --execute and non-disclosure", () => {
  test("dry-run previews without writing, --execute installs, and secrets never appear in stdout/stderr/errors", async () => {
    const { homeDir, checkoutDir } = createDisposableHome();
    const { binding, sealed } = await sealForMachine("claude-cloud", machineA, basePayload);
    const keyFile = join(homeDir, "receiver.pem");
    writeFileSync(keyFile, machineA.privateKey, { mode: 0o600 });

    const out: string[] = [];
    const err: string[] = [];
    const run = (args: string[], stdin = "") =>
      runPostgresClientFilesCli(args, {
        readStdin: async () => stdin,
        print: (line) => out.push(line),
        printError: (line) => err.push(line),
        nowMs: FIXED_NOW_MS,
      });

    const commonArgs = [
      "install",
      "--provider",
      binding.provider,
      "--workspace",
      binding.workspaceId,
      "--conversation",
      binding.conversationId,
      "--exchange",
      binding.exchangeId,
      "--recipient-fingerprint",
      binding.recipientFingerprint,
      "--private-key-file",
      keyFile,
      "--home",
      homeDir,
      "--database",
      "minsky",
      "--port",
      "51282",
      "--checkout",
      checkoutDir,
    ];

    const wrongPort = commonArgs.map((arg) => (arg === "51282" ? "51284" : arg));
    expect(await run(wrongPort, sealed)).toBe(1);
    expect(await run([...wrongPort, "--execute"], sealed)).toBe(1);
    expect(existsSync(join(homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH))).toBe(false);
    err.length = 0;
    // Dry-run by default: validates and previews without writing local-cli.json.
    expect(await run(commonArgs, sealed)).toBe(0);
    expect(existsSync(join(homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH))).toBe(false);
    const dryRunOutput = JSON.parse(out.at(-1) ?? "{}") as Record<string, unknown>;
    expect(dryRunOutput.status).toBe("dry-run");
    expect(String(dryRunOutput.nextCommand ?? "")).toContain("--execute");

    // --execute performs the real installation.
    expect(await run([...commonArgs, "--execute"], sealed)).toBe(0);
    expect(existsSync(join(homeDir, LOCAL_CLI_SELECTION_RELATIVE_PATH))).toBe(true);
    const installOutput = JSON.parse(out.at(-1) ?? "{}") as Record<string, unknown>;
    expect(installOutput.status).toBe("installed");

    // inspect confirms reusable.
    expect(
      await run([
        "inspect",
        "--provider",
        binding.provider,
        "--workspace",
        binding.workspaceId,
        "--conversation",
        binding.conversationId,
        "--recipient-fingerprint",
        binding.recipientFingerprint,
        "--home",
        homeDir,
        "--database",
        "minsky",
        "--port",
        "51282",
        "--checkout",
        checkoutDir,
      ])
    ).toBe(0);
    const inspectOutput = JSON.parse(out.at(-1) ?? "{}") as Record<string, unknown>;
    expect(inspectOutput.status).toBe("reusable");

    // Secret passed by mistake as a CLI argument is refused and never echoed.
    expect(await run(["install", `--password=${INVENTED_PASSWORD}`], "")).toBe(1);

    assertNoSecretLeaked([...out, ...err].join("\n"));
  });
});
