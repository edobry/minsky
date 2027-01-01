#!/usr/bin/env bun
/** Isolated process smoke test. Run with bun scripts/verify-local-cli-routing.ts. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { LOCAL_CLI_SELECTION_RELATIVE_PATH } from "../packages/domain/src/configuration/local-cli-selection";

const root = resolve(import.meta.dir, "..");
const home = mkdtempSync(join(realpathSync(tmpdir()), "cli-route-"));
const file = join(home, LOCAL_CLI_SELECTION_RELATIVE_PATH);
const host = "127.0.0.1";
const password = randomUUID();
const tlsDir = join(home, "tls");
const passwordFile = join(home, "pass");
const servers: ReturnType<typeof createServer>[] = [];
const reached = new Set<string>();
const taskArgs = ["tasks", "get", "mt#1", "--json"];
const displayFlag = "--show-secrets";
const configArgs = ["config", "get", "persistence.postgres.connectionString", displayFlag];
const provenanceArgs = ["config", "show", "--sources", displayFlag, "--json"];
const options = { mode: 0o600 };

async function listen(label: string) {
  const server = createServer((socket) => {
    reached.add(label);
    socket.destroy();
  });
  servers.push(server);
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, host, done);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No loopback port");
  return address.port;
}

function route(port: number) {
  return `postgres://service@${host}:${port}/minsky?sslmode=verify-full`;
}

async function probe(
  script: string,
  scenario: string,
  inherited: string,
  expected: string,
  args = taskArgs
) {
  reached.clear();
  const child = Bun.spawn([process.execPath, "--no-env-file", script, ...args], {
    cwd: home,
    env: {
      HOME: home,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      XDG_CONFIG_HOME: home,
      PATH: "/usr/bin:/bin",
      MINSKY_STATE_DIR: join(home, ".local/state/minsky"),
      MINSKY_PERSISTENCE_POSTGRES_CONNECT_TIMEOUT: "1",
      ...(inherited
        ? {
            MINSKY_PERSISTENCE_POSTGRES_URL: inherited,
            MINSKY_POSTGRES_SESSION_URL: inherited,
            MINSKY_POSTGRES_URL: inherited,
            MINSKY_SESSIONDB_POSTGRES_URL: inherited,
          }
        : {}),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 18000);
  try {
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const label = `${script.split("/").pop()} ${scenario}`;
    if ((out + err).includes(password)) throw Error(`${label} disclosed password`);
    if (child.signalCode || (args === taskArgs ? code === 0 : code !== 0))
      throw Error(`${label} unexpected exit ${code}`);
    if ([...reached].join(",") !== expected)
      throw Error(`${label} reached [${[...reached]}] expected [${expected}]`);
    console.log(`${label} verified`);
  } finally {
    clearTimeout(timeout);
  }
}

try {
  const entry = join(root, "src/cli.ts");
  const bundle = join(home, "bundle.js");
  const built = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    minify: true,
    external: ["tiktoken", "@pnpm/tabtab", "typescript", "vite"],
  });
  if (!built.success || built.outputs.length !== 1 || !built.outputs[0])
    throw Error("CLI build failed");
  await Bun.write(bundle, built.outputs[0]);
  const hook = join(home, "hook.ts");
  writeFileSync(
    hook,
    `
    import {ensureHookDomainBootstrap} from ${JSON.stringify(join(root, ".minsky/hooks/domain-bootstrap"))};
    import {resolvePersistenceProviderOrError} from ${JSON.stringify(join(root, "packages/domain/src/persistence/factory"))};
    if (!(await ensureHookDomainBootstrap()).ok) process.exit(2);
    process.exit((await resolvePersistenceProviderOrError()).ok ? 0 : 1);
  `,
    options
  );
  const old = route(await listen("old"));
  const parent = route(await listen("parent"));
  const selected = {
    version: 1,
    mode: "cli",
    port: await listen("cli"),
    database: "minsky",
    tlsDir,
    passwordFile,
  };
  // What a child of a Minsky service inherits, and a test address given on purpose.
  const service = route(selected.port);
  for (const dir of [tlsDir, join(home, "minsky"), resolve(file, "..")])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(home, "minsky/config.yaml"),
    JSON.stringify({
      persistence: {
        backend: "postgres",
        postgres: { connectionString: old, sessionConnectionString: old },
      },
    }),
    options
  );
  writeFileSync(passwordFile, password, options);
  for (const name of ["ca.crt", "tls.crt", "tls.key"])
    writeFileSync(
      join(tlsDir, name),
      "-----BEGIN CERTIFICATE-----\nWA==\n-----END CERTIFICATE-----\n",
      options
    );
  for (const script of [bundle, entry, hook]) {
    await probe(script, "absent", "", "old");
    writeFileSync(file, JSON.stringify(selected), options);
    await probe(script, "selected", "", "cli");
    await probe(script, "inherited login", service, "cli");
    await probe(script, "another address", parent, "parent");
    if (script !== hook) {
      await probe(script, "display", service, "cli", configArgs);
      await probe(script, "provenance", service, "cli", provenanceArgs);
    }
    writeFileSync(file, JSON.stringify({ version: 1, mode: "hold" }), options);
    await probe(script, "hold", parent, "");
    writeFileSync(file, "{", options);
    await probe(script, "malformed", parent, "");
    writeFileSync(file, JSON.stringify(selected), options);
    await probe(script, "restart", service, "cli");
    rmSync(file);
    await probe(script, "removed", parent, "parent");
  }
} finally {
  for (const server of servers) server.close();
  rmSync(home, { recursive: true, force: true });
}
