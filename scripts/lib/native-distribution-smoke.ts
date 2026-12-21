/**
 * Process-level smoke checks for a relocated AOT distribution. All writes
 * go to the disposable smoke home/project supplied by build-aot.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync } from "fs";
import { join } from "path";
import postgres from "postgres";
import {
  assertDatabaseTrulyEmpty,
  isMigrationLedgerEmpty,
  loadBootstrapSnapshot,
} from "../../packages/domain/src/persistence/postgres-bootstrap";
import { assetDirectoryForExecutable } from "@minsky/shared/native-distribution";
import { BASELINE_INSTALL_FILES } from "../../packages/domain/src/setup/hook-provisioning";

const PROBE_TIMEOUT_MS = 60_000;
const RESPONSE_DEADLINE_MS = 20_000;

export function runNativeProbe(
  cmd: string[],
  env: Record<string, string>,
  cwd: string,
  timeout = PROBE_TIMEOUT_MS
) {
  const proc = Bun.spawnSync(cmd, { env, cwd, timeout, stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

export function reserveNativeProbePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

export async function verifyNativeShim(
  exe: string,
  cwd: string,
  env: Record<string, string>,
  port: number
): Promise<void> {
  const shim = Bun.spawn([exe, "mcp", "shim", "--url", `http://127.0.0.1:${port}/mcp`], {
    cwd,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  try {
    const reader = shim.stdout.getReader();
    const initialize = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "native-smoke", version: "1" },
      },
    });
    shim.stdin.write(`${initialize}\n`);
    shim.stdin.flush();
    let line = "";
    const decoder = new TextDecoder();
    const timeout = Bun.sleep(RESPONSE_DEADLINE_MS).then(() => {
      throw new Error("native shim response timed out");
    });
    while (!line.includes("\n")) {
      const chunk = await Promise.race([reader.read(), timeout]);
      if (chunk.done) throw new Error("native shim closed before an initialize response");
      line += decoder.decode(chunk.value, { stream: true });
    }
    const response = JSON.parse(line.split("\n")[0] ?? "");
    if (response.id !== 1 || !response.result?.serverInfo?.name) {
      throw new Error("native shim did not forward a successful MCP initialize response");
    }
    console.log(`Native shim initialize: ${response.result.serverInfo.name}`);
  } finally {
    shim.kill();
    await shim.exited;
  }
}

export async function verifyNativeAssets(
  exe: string,
  cwd: string,
  env: Record<string, string>,
  databaseUrl?: string,
  freshDatabaseUrl?: string
): Promise<void> {
  const assets = assetDirectoryForExecutable(exe);
  const stateHome = env.XDG_STATE_HOME;
  if (!stateHome) throw new Error("native verification needs an isolated XDG_STATE_HOME");
  const project = join(cwd, "project");
  mkdirSync(project);
  const initializedGit = runNativeProbe(["git", "init", "--quiet"], env, project);
  if (initializedGit.exitCode !== 0) throw new Error("could not initialize the smoke project");
  const init = runNativeProbe(
    [exe, "init", "--repo", project, "--backend", "minsky", "--client", "cursor"],
    env,
    cwd
  );
  if (init.exitCode !== 0) throw new Error(`native init failed: ${init.stderr || init.stdout}`);
  const rules = readdirSync(join(assets, "rules", "corpus")).filter((name) =>
    name.endsWith(".mdc")
  );
  for (const name of rules) {
    const installed = join(project, ".minsky", "rules", name);
    if (
      !existsSync(installed) ||
      !readFileSync(installed).equals(readFileSync(join(assets, "rules", "corpus", name)))
    ) {
      throw new Error(`native init did not install packaged rule ${name}`);
    }
  }
  for (const name of BASELINE_INSTALL_FILES) {
    const installed = join(stateHome, "minsky", "hooks", name);
    if (
      !existsSync(installed) ||
      !readFileSync(installed).equals(readFileSync(join(assets, "hooks", name)))
    ) {
      throw new Error(`native init did not install packaged hook ${name}`);
    }
  }
  console.log(
    `Native init: ${rules.length} corpus rules and ${BASELINE_INSTALL_FILES.length} baseline hook files match the relocated assets`
  );

  const cockpitIndex = join(assets, "cockpit-web", "index.html");
  const port = reserveNativeProbePort();
  const cockpitArgs = [
    exe,
    "cockpit",
    "start",
    "--host=127.0.0.1",
    `--port=${port}`,
    "--no-dev-chromium",
  ];
  const server = Bun.spawn(cockpitArgs, { cwd, env, stdout: "ignore", stderr: "ignore" });
  try {
    const expected = readFileSync(cockpitIndex, "utf8");
    const deadline = Date.now() + RESPONSE_DEADLINE_MS;
    let matches = false;
    while (!matches && Date.now() < deadline && server.exitCode === null) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/`, {
          signal: AbortSignal.timeout(1000),
        });
        matches = response.ok && (await response.text()) === expected;
      } catch {
        // intentional-swallow: the local smoke daemon may not be listening yet
      }
      if (!matches) await Bun.sleep(200);
    }
    if (!matches) throw new Error("native Cockpit did not serve the relocated index.html");
    console.log("Native Cockpit GET /: packaged index.html matched exactly");
  } finally {
    server.kill();
    await server.exited;
  }

  const missingIndex = `${cockpitIndex}.removed`;
  renameSync(cockpitIndex, missingIndex);
  try {
    const missing = runNativeProbe(cockpitArgs, env, cwd);
    if (missing.exitCode === 0 || !missing.stderr.includes("Native Cockpit assets missing")) {
      throw new Error("missing native Cockpit index was not reported");
    }
    console.log("Missing native Cockpit asset: actionable non-zero exit");
  } finally {
    renameSync(missingIndex, cockpitIndex);
  }
  const dev = runNativeProbe([...cockpitArgs, "--dev"], env, cwd);
  if (dev.exitCode === 0 || !dev.stderr.includes("Native Minsky does not support Cockpit --dev")) {
    throw new Error("native Cockpit --dev did not report the unsupported prerequisite");
  }
  console.log("Native Cockpit --dev: actionable non-zero exit");

  const migrationDir = realpathSync(join(assets, "storage", "migrations", "pg"));
  if (!loadBootstrapSnapshot(migrationDir)) {
    throw new Error("relocated native migration bootstrap SQL or metadata is missing");
  }
  console.log("Native Postgres bootstrap snapshot: SQL and metadata present");

  if (databaseUrl) {
    const migrationArgs = [exe, "persistence", "migrate", "--dry-run"];
    const migrationEnv = {
      ...env,
      MINSKY_PERSISTENCE_BACKEND: "postgres",
      MINSKY_PERSISTENCE_POSTGRES_URL: databaseUrl,
    };
    const sqlCount = readdirSync(migrationDir).filter((name) => name.endsWith(".sql")).length;
    const migration = runNativeProbe(migrationArgs, migrationEnv, cwd);
    if (
      migration.exitCode !== 0 ||
      !migration.stdout.includes(`Migrations: ${migrationDir}`) ||
      !migration.stdout.includes(`Plan: ${sqlCount} file(s)`) ||
      sqlCount === 0
    ) {
      throw new Error(
        "native Postgres migration dry-run did not resolve the relocated migration files"
      );
    }
    console.log(
      `Native Postgres migration dry-run: ${sqlCount} SQL files from the relocated directory`
    );

    const journal = join(migrationDir, "meta", "_journal.json");
    const missingJournal = `${journal}.removed`;
    renameSync(journal, missingJournal);
    try {
      const missing = runNativeProbe(migrationArgs, migrationEnv, cwd);
      if (
        missing.exitCode === 0 ||
        !(missing.stdout + missing.stderr).includes("Native Minsky runtime asset missing")
      ) {
        throw new Error("missing native migration journal was not reported");
      }
      console.log("Missing native migration journal: actionable non-zero exit");
    } finally {
      renameSync(missingJournal, journal);
    }
  } else {
    console.log(
      "Native Postgres migration dry-run: skipped (set MINSKY_NATIVE_VERIFY_POSTGRES_URL to a disposable test database)"
    );
  }
  if (freshDatabaseUrl) await verifyFreshNativeMigrations(exe, cwd, env, freshDatabaseUrl);
}

/** Keep the optional mutating smoke restricted to an explicitly supplied, empty local database. */
async function verifyFreshNativeMigrations(
  exe: string,
  cwd: string,
  env: Record<string, string>,
  databaseUrl: string
): Promise<void> {
  const host = new URL(databaseUrl).hostname;
  if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) {
    throw new Error(
      "native fresh bootstrap smoke requires a disposable loopback Postgres database"
    );
  }
  const sql = postgres(databaseUrl, { max: 1, connect_timeout: 5 });
  try {
    if (!(await isMigrationLedgerEmpty(sql))) {
      throw new Error("native fresh bootstrap smoke requires an empty migration ledger");
    }
    await assertDatabaseTrulyEmpty(sql);
    const migrationEnv = {
      ...env,
      MINSKY_PERSISTENCE_BACKEND: "postgres",
      MINSKY_PERSISTENCE_POSTGRES_URL: databaseUrl,
    };
    const apply = runNativeProbe([exe, "persistence", "migrate", "--execute"], migrationEnv, cwd);
    if (
      apply.exitCode !== 0 ||
      !(apply.stdout + apply.stderr).includes("bootstrapping from snapshot")
    ) {
      throw new Error("relocated native fresh database bootstrap failed");
    }
    await sql`SELECT COUNT(*) FROM tasks`;
    const plan = runNativeProbe([exe, "persistence", "migrate", "--dry-run"], migrationEnv, cwd);
    if (plan.exitCode !== 0 || !plan.stdout.includes("0 pending")) {
      throw new Error("relocated native bootstrap left pending migrations");
    }
    console.log(
      "Native Postgres fresh bootstrap: snapshot applied, tasks table accessible, 0 pending migrations"
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}
