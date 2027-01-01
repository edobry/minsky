/**
 * Process-level smoke checks for a relocated AOT distribution. All writes
 * go to the disposable smoke home/project supplied by build-aot.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "fs";
import { join, resolve } from "path";
import postgres from "postgres";
import {
  assertDatabaseTrulyEmpty,
  isMigrationLedgerEmpty,
  loadBootstrapSnapshot,
} from "../../packages/domain/src/persistence/postgres-bootstrap";
import { embeddedAssetRoot } from "@minsky/shared/native-distribution";
import { migrationAssetDigest } from "@minsky/shared/native-asset-digest";
import { skillInstallMismatches } from "./native-skill-check";
import { BASELINE_INSTALL_FILES } from "../../packages/domain/src/setup/hook-provisioning";
import { loadSkillCorpus } from "../../packages/domain/src/skills/corpus";
import { claudeSkillsTarget } from "../../packages/domain/src/compile/targets/claude-skills";
import { ensureGenerated, targetOutputs } from "./ensure-generated";
import { shippedSkillNames } from "../../packages/domain/src/skills/shipped-skills";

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

/** Read the first complete reply under a single deadline, even if it arrives in pieces. */
export async function readShimLine(
  reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read">
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    let line = "";
    const decoder = new TextDecoder();
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("native shim response timed out")),
        RESPONSE_DEADLINE_MS
      );
    });
    while (!line.includes("\n")) {
      const chunk = await Promise.race([reader.read(), timeout]);
      if (chunk.done) throw new Error("native shim closed before an initialize response");
      line += decoder.decode(chunk.value, { stream: true });
    }
    return line.split("\n")[0] ?? "";
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyNativeShim(
  exe: string | readonly string[],
  cwd: string,
  env: Record<string, string>,
  port: number
): Promise<void> {
  const command = typeof exe === "string" ? [exe] : exe;
  const shim = Bun.spawn([...command, "mcp", "shim", "--url", `http://127.0.0.1:${port}/mcp`], {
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
    const response = JSON.parse(await readShimLine(reader));
    if (response.id !== 1 || !response.result?.serverInfo?.name) {
      throw new Error("native shim did not forward a successful MCP initialize response");
    }
    console.log(`Native shim initialize: ${response.result.serverInfo.name}`);
  } finally {
    shim.kill();
    await shim.exited;
  }
}

const REPO_ROOT = resolve(import.meta.dir, "../..");
const DOMAIN_ROOT = join(REPO_ROOT, "packages/domain/src");

/** Embedded files cannot be renamed away. Omit them at compile time to test the same failures. */
function compileWithoutAssets(cwd: string, env: Record<string, string>): string {
  const outfile = join(cwd, process.platform === "win32" ? "incomplete.exe" : "incomplete");
  const result = runNativeProbe(
    [
      process.execPath,
      "build",
      "--compile",
      "--env=disable",
      "--external",
      "vite",
      "--define",
      'MINSKY_NATIVE_BUILD_COMMIT:"smoke"',
      `--outfile=${outfile}`,
      "src/native-cli.ts",
    ],
    env,
    REPO_ROOT
  );
  if (result.exitCode !== 0)
    throw new Error(`Failed to compile negative control: ${result.stderr}`);
  return outfile;
}

export async function verifyNativeAssets(
  exe: string,
  cwd: string,
  env: Record<string, string>,
  databaseUrl?: string,
  freshDatabaseUrl?: string
): Promise<void> {
  // The installed hooks and skills are compared with these generated files. With no generated
  // skill to compare with, the comparison below would pass on the vendored ones alone.
  ensureGenerated(REPO_ROOT, [
    ...BASELINE_INSTALL_FILES.map((name) => `.claude/hooks/${name}`),
    ...(await targetOutputs(REPO_ROOT, claudeSkillsTarget)),
  ]);
  // Compare the relocated binary with the inputs, independently of the staging filter.
  const corpus = join(DOMAIN_ROOT, "rules/corpus");
  const web = join(REPO_ROOT, "src/cockpit/web/dist");
  const incomplete = compileWithoutAssets(cwd, env);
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
  const rules = readdirSync(corpus).filter((name) => name.endsWith(".mdc"));
  if (!rules.length) throw new Error("Empty reference rule corpus");
  for (const name of rules) {
    const installed = join(project, ".minsky", "rules", name);
    if (
      !existsSync(installed) ||
      !readFileSync(installed).equals(readFileSync(join(corpus, name)))
    ) {
      throw new Error(`native init did not install packaged rule ${name}`);
    }
  }
  for (const name of BASELINE_INSTALL_FILES) {
    const installed = join(stateHome, "minsky", "hooks", name);
    if (
      !existsSync(installed) ||
      (process.platform !== "win32" && (statSync(installed).mode & 0o111) !== 0o111) ||
      !readFileSync(installed).equals(readFileSync(join(REPO_ROOT, ".claude/hooks", name)))
    ) {
      throw new Error(`native init did not install packaged hook ${name}`);
    }
  }
  // The rules just installed name these skills; an executable without the
  // embedded skill corpus would install rules that point at nothing.
  // Every file, by content: the expected files are read from this checkout's
  // compiled skills with the loader the executable uses, so a reference file
  // the embedded copy lost, an empty file and a banner that was not taken off
  // all fail here.
  const skills = await loadSkillCorpus(join(REPO_ROOT, ".claude/skills"));
  const mismatches = skillInstallMismatches(
    skills,
    (skill, file) => {
      const installed = join(project, ".minsky", "skills", skill, ...file.split("/"));
      return existsSync(installed) ? readFileSync(installed, "utf8") : undefined;
    },
    shippedSkillNames()
  );
  if (mismatches.length) {
    throw new Error(`native init did not install the packaged skills: ${mismatches.join("; ")}`);
  }
  const skillFiles = skills.reduce((count, skill) => count + skill.files.length, 0);
  console.log(
    `Native init: ${rules.length} corpus rules, ${BASELINE_INSTALL_FILES.length} baseline hook files and ${skillFiles} files of ${skills.length} skills match their source files`
  );

  const cockpitIndex = join(web, "index.html");
  const port = reserveNativeProbePort();
  // eslint-disable-next-line custom/require-isolated-service-start -- the callers pass an environment from `isolatedSmokeEnv`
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
    const script = expected.match(/src="(\/assets\/[\w.-]+\.js)"/)?.[1];
    if (!script) throw new Error("Cockpit index has no built script");
    const response = await fetch(`http://127.0.0.1:${port}${script}`, {
      signal: AbortSignal.timeout(RESPONSE_DEADLINE_MS),
    });
    if (!response.ok || !readFileSync(join(web, script)).equals(await response.bytes())) {
      throw new Error(`native Cockpit did not serve the embedded script ${script}`);
    }
    const font = readdirSync(join(web, "fonts")).find((name) => name.endsWith(".woff2"));
    if (!font) throw new Error("No reference Cockpit font");
    const fontResponse = await fetch(`http://127.0.0.1:${port}/fonts/${font}`, {
      signal: AbortSignal.timeout(RESPONSE_DEADLINE_MS),
    });
    if (
      !fontResponse.ok ||
      !fontResponse.headers.get("content-type")?.includes("font/woff2") ||
      !readFileSync(join(web, "fonts", font)).equals(await fontResponse.bytes())
    ) {
      throw new Error(`native Cockpit did not serve the embedded font ${font}`);
    }
    for (const request of ["/assets/missing.js", "/fonts/..%2Findex.html"]) {
      const missing = await fetch(`http://127.0.0.1:${port}${request}`, {
        signal: AbortSignal.timeout(RESPONSE_DEADLINE_MS),
      });
      if (missing.status !== 404) throw new Error(`expected a 404 for ${request}`);
    }
    console.log(
      "Native Cockpit: index.html, JavaScript and font matched, missing assets returned 404"
    );
  } finally {
    server.kill();
    await server.exited;
  }

  const missing = runNativeProbe([incomplete, ...cockpitArgs.slice(1)], env, cwd);
  if (missing.exitCode === 0 || !missing.stderr.includes("Native Cockpit assets missing")) {
    throw new Error("missing native Cockpit index was not reported");
  }
  console.log("Missing native Cockpit asset: actionable non-zero exit");
  const dev = runNativeProbe([...cockpitArgs, "--dev"], env, cwd);
  if (dev.exitCode === 0 || !dev.stderr.includes("Native Minsky does not support Cockpit --dev")) {
    throw new Error("native Cockpit --dev did not report the unsupported prerequisite");
  }
  console.log("Native Cockpit --dev: actionable non-zero exit");

  await verifyNativeDatabase(exe, cwd, env, databaseUrl, freshDatabaseUrl, incomplete);
}

/** Also run in a fresh checkout against the downloaded archive, without a web build. */
export async function verifyNativeDatabase(
  exe: string,
  cwd: string,
  env: Record<string, string>,
  databaseUrl?: string,
  freshDatabaseUrl?: string,
  incomplete?: string
): Promise<void> {
  const migrationDir = join(DOMAIN_ROOT, "storage/migrations/pg");
  if (!loadBootstrapSnapshot(migrationDir)) {
    throw new Error("reference native migration bootstrap SQL or metadata is missing");
  }
  console.log("Postgres reference snapshot: SQL and metadata present");

  // Database-independent proof that the executable carries the migration payload:
  // its own embedded bytes must match the reference bytes, and an executable built
  // without the payload must fail the same probe.
  const expectedDigest = migrationAssetDigest(migrationDir);
  const embedded = runNativeProbe([exe, "__native-asset-digest"], env, cwd);
  if (embedded.exitCode !== 0 || embedded.stdout.trim() !== expectedDigest) {
    throw new Error(
      `native executable's embedded migration payload does not match the source: ${embedded.stderr.trim() || embedded.stdout.trim()}`
    );
  }
  const withoutPayload = incomplete ?? compileWithoutAssets(cwd, env);
  const missingPayload = runNativeProbe([withoutPayload, "__native-asset-digest"], env, cwd);
  if (missingPayload.exitCode === 0) {
    throw new Error("an executable without the migration payload produced a digest");
  }
  console.log("Native embedded migration payload: digest matches the source bytes");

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
      !migration.stdout.includes(`Migrations: ${embeddedAssetRoot(process.platform, "")}`) ||
      !migration.stdout.includes(join("storage", "migrations", "pg")) ||
      !migration.stdout.includes(`Plan: ${sqlCount} file(s)`) ||
      sqlCount === 0
    ) {
      throw new Error(
        "native Postgres migration dry-run did not resolve the relocated migration files"
      );
    }
    console.log(`Native Postgres migration dry-run: ${sqlCount} SQL files from the executable`);

    const missing = runNativeProbe([withoutPayload, ...migrationArgs.slice(1)], migrationEnv, cwd);
    if (
      missing.exitCode === 0 ||
      !(missing.stdout + missing.stderr).includes("Native Minsky runtime asset missing")
    ) {
      throw new Error("missing native migration journal was not reported");
    }
    console.log("Missing native migration journal: actionable non-zero exit");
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
