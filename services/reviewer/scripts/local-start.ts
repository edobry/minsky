#!/usr/bin/env bun
/**
 * Run the reviewer service locally (mt#5249).
 *
 * Usage (run from services/reviewer, so Bun auto-loads .env.local):
 *
 *   bun scripts/local-start.ts                      # ensure DB, resolve App creds, start server
 *   bun scripts/local-start.ts --funnel             # also expose PORT via `tailscale funnel --bg`
 *   bun scripts/local-start.ts webhook-url          # show the App's current webhook URL
 *   bun scripts/local-start.ts webhook-url <url>    # preview a repoint (dry run)
 *   bun scripts/local-start.ts webhook-url <url> --execute   # repoint the App's webhook
 *
 * Credential resolution, in order, for each value left unset in the env:
 *   - MINSKY_REVIEWER_APP_ID / _INSTALLATION_ID  <- <minsky config dir>/minsky-reviewer.json
 *   - MINSKY_REVIEWER_PRIVATE_KEY                <- MINSKY_REVIEWER_PRIVATE_KEY_FILE,
 *                                                   else <minsky config dir>/minsky-reviewer.pem
 *   - MINSKY_REVIEWER_WEBHOOK_SECRET             <- `pulumi config get secrets:minsky-reviewer-webhook-secret`
 *                                                   on the prod stack (the value Railway used)
 * No value is ever printed — only the SOURCE each came from.
 *
 * The webhook repoint changes the App's hook URL only; the secret is untouched,
 * so the Railway path keeps working the moment the URL is pointed back.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createAppAuth } from "@octokit/auth-app";
import {
  DEFAULT_LOCAL_DB_URL,
  applyEarlyRunDefaults,
  isAlreadyExistsError,
  minskyConfigDir,
  parseDbTarget,
  validateWebhookUrl,
} from "./local-start-lib";

const SERVICE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = join(SERVICE_DIR, "..", "..");
const env = process.env as Record<string, string | undefined>;
const CONFIG_DIR = minskyConfigDir(env, homedir());
const SUBPROCESS_TIMEOUT_MS = 30_000;
const GITHUB_TIMEOUT_MS = 15_000;

function fail(message: string): never {
  console.error(`local-start: ${message}`);
  process.exit(1);
}

function isSet(name: string): boolean {
  const v = env[name];
  return v !== undefined && v !== "";
}

function resolveAppIds(): void {
  if (isSet("MINSKY_REVIEWER_APP_ID") && isSet("MINSKY_REVIEWER_INSTALLATION_ID")) {
    console.log("  app/installation id: env");
    return;
  }
  const file = join(CONFIG_DIR, "minsky-reviewer.json");
  if (!existsSync(file)) fail(`App ids unset and ${file} not found`);
  let meta: { appId?: unknown; installationId?: unknown };
  try {
    meta = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    fail(`could not parse ${file}: ${(err as Error).message}`);
  }
  if (!isSet("MINSKY_REVIEWER_APP_ID") && meta.appId !== undefined) {
    env["MINSKY_REVIEWER_APP_ID"] = String(meta.appId);
  }
  if (!isSet("MINSKY_REVIEWER_INSTALLATION_ID") && meta.installationId !== undefined) {
    env["MINSKY_REVIEWER_INSTALLATION_ID"] = String(meta.installationId);
  }
  if (!isSet("MINSKY_REVIEWER_APP_ID") || !isSet("MINSKY_REVIEWER_INSTALLATION_ID")) {
    fail(`${file} lacks appId/installationId`);
  }
  console.log(`  app/installation id: ${file}`);
}

function resolvePrivateKey(): void {
  if (isSet("MINSKY_REVIEWER_PRIVATE_KEY")) {
    console.log("  private key: env");
    return;
  }
  const file = env["MINSKY_REVIEWER_PRIVATE_KEY_FILE"] || join(CONFIG_DIR, "minsky-reviewer.pem");
  if (!existsSync(file)) fail(`private key unset and ${file} not found`);
  try {
    env["MINSKY_REVIEWER_PRIVATE_KEY"] = readFileSync(file, "utf8");
  } catch (err) {
    fail(`could not read ${file}: ${(err as Error).message}`);
  }
  console.log(`  private key: ${file}`);
}

function resolveWebhookSecret(): void {
  if (isSet("MINSKY_REVIEWER_WEBHOOK_SECRET")) {
    console.log("  webhook secret: env");
    return;
  }
  const res = Bun.spawnSync(
    ["pulumi", "config", "get", "secrets:minsky-reviewer-webhook-secret", "--stack", "prod"],
    {
      cwd: join(REPO_ROOT, "infra"),
      stdout: "pipe",
      stderr: "pipe",
      timeout: SUBPROCESS_TIMEOUT_MS,
    }
  );
  const value = res.stdout.toString().trim();
  if (res.exitCode !== 0 || value === "") {
    // stderr from `pulumi config get` names the failure (not logged in, no stack);
    // it never contains the secret, which only appears on stdout.
    fail(
      `could not read the webhook secret from Pulumi (exit ${res.exitCode}): ${res.stderr.toString().trim()}`
    );
  }
  env["MINSKY_REVIEWER_WEBHOOK_SECRET"] = value;
  console.log("  webhook secret: pulumi prod stack (secrets:minsky-reviewer-webhook-secret)");
}

function ensureLocalDb(): void {
  if (!isSet("MINSKY_PERSISTENCE_POSTGRES_URL")) {
    env["MINSKY_PERSISTENCE_POSTGRES_URL"] = DEFAULT_LOCAL_DB_URL;
  }
  const target = parseDbTarget(env["MINSKY_PERSISTENCE_POSTGRES_URL"] ?? "");
  if (!target) {
    console.log("  database: URL not parseable as postgres; skipping create");
    return;
  }
  if (!target.isLocal) {
    console.log(`  database: ${target.host} is not local; not creating`);
    return;
  }
  const res = Bun.spawnSync(["createdb", "-h", target.host, "-p", target.port, target.database], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: SUBPROCESS_TIMEOUT_MS,
  });
  const stderr = res.stderr.toString();
  if (res.exitCode === 0) {
    console.log(`  database: created ${target.database}`);
  } else if (isAlreadyExistsError(stderr)) {
    console.log(`  database: ${target.database} exists`);
  } else {
    fail(`createdb ${target.database} failed (exit ${res.exitCode}): ${stderr.trim()}`);
  }
  // The domain container's persistence layer refuses to boot without pgvector
  // (VectorExtensionAbsentError). That is NOT fatal: server.ts logs
  // domain_container_boot_failed and serves reviews without it. Against a
  // fresh local DB the container would hold no tasks anyway, so try to create
  // the extension and only warn when it is unavailable (Homebrew's pgvector
  // bottle targets postgresql@18/@19, not @17).
  const ext = Bun.spawnSync(
    [
      "psql",
      "-h",
      target.host,
      "-p",
      target.port,
      "-d",
      target.database,
      "-v",
      "ON_ERROR_STOP=1",
      "-qc",
      "CREATE EXTENSION IF NOT EXISTS vector",
    ],
    { stdout: "pipe", stderr: "pipe", timeout: SUBPROCESS_TIMEOUT_MS }
  );
  if (ext.exitCode !== 0) {
    console.log(
      `  database: pgvector unavailable (${ext.stderr.toString().trim()}); the domain container will not boot — reviews still run`
    );
    return;
  }
  console.log("  database: pgvector extension present");
}

function startFunnel(port: string): void {
  const res = Bun.spawnSync(["tailscale", "funnel", "--bg", port], {
    stdout: "inherit",
    stderr: "inherit",
    timeout: SUBPROCESS_TIMEOUT_MS,
  });
  if (res.exitCode !== 0) {
    fail(
      `tailscale funnel exited ${res.exitCode}. If it printed a consent link, enable Funnel for this node there and re-run.`
    );
  }
}

async function appJwt(): Promise<string> {
  resolveAppIds();
  resolvePrivateKey();
  const auth = createAppAuth({
    appId: Number(env["MINSKY_REVIEWER_APP_ID"]),
    privateKey: env["MINSKY_REVIEWER_PRIVATE_KEY"] ?? "",
  });
  const { token } = await auth({ type: "app" });
  return token;
}

async function hookConfig(method: "GET" | "PATCH", body?: unknown): Promise<{ url?: string }> {
  const token = await appJwt();
  const res = await fetch("https://api.github.com/app/hook/config", {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  if (!res.ok) fail(`${method} /app/hook/config -> ${res.status} ${await res.text()}`);
  return (await res.json()) as { url?: string };
}

async function webhookUrlCommand(args: string[]): Promise<void> {
  const target = args.find((a) => !a.startsWith("--"));
  const execute = args.includes("--execute");
  const current = await hookConfig("GET");
  console.log(`current webhook url: ${current.url ?? "(none)"}`);
  if (!target) return;
  const url = validateWebhookUrl(target);
  if (!url) fail(`not an https URL: ${target}`);
  if (!execute) {
    console.log(`DRY RUN: would set webhook url to ${url}`);
    console.log(`re-run with --execute to apply`);
    return;
  }
  const updated = await hookConfig("PATCH", { url });
  if (updated.url !== url) fail(`PATCH returned url ${updated.url ?? "(none)"}, expected ${url}`);
  console.log(`webhook url set to ${updated.url}`);
}

async function startCommand(args: string[]): Promise<void> {
  console.log("Resolving local reviewer config:");
  ensureLocalDb();
  resolveAppIds();
  resolvePrivateKey();
  resolveWebhookSecret();
  for (const name of applyEarlyRunDefaults(env)) {
    console.log(`  ${name}=${env[name]} (early-run default)`);
  }
  if (!isSet("REVIEWER_PROVIDER")) {
    fail("REVIEWER_PROVIDER is unset — copy .env.local.example to .env.local first");
  }
  const port = env["PORT"] || "3000";
  env["PORT"] = port;
  if (args.includes("--funnel")) startFunnel(port);

  const serverCmd = ["bun", "run", "src/server.ts"];
  // Keep the Mac awake while serving: an idle-sleeping host drops webhooks.
  const cmd = process.platform === "darwin" ? ["caffeinate", "-is", ...serverCmd] : serverCmd;
  console.log(`Starting: ${cmd.join(" ")} (port ${port})`);
  const child = Bun.spawn(cmd, { cwd: SERVICE_DIR, env, stdout: "inherit", stderr: "inherit" });
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => child.kill(sig));
  }
  process.exit(await child.exited);
}

const [subcommand, ...rest] = process.argv.slice(2);
if (subcommand === "webhook-url") {
  await webhookUrlCommand(rest);
} else {
  await startCommand(subcommand ? [subcommand, ...rest] : []);
}
