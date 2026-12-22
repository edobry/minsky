#!/usr/bin/env bun
/**
 * Run the reviewer service locally (mt#5249).
 *
 * Usage (run from services/reviewer, so Bun auto-loads .env.local):
 *
 *   bun scripts/local-start.ts                      # resolve DB + App creds, start server
 *   bun scripts/local-start.ts --funnel             # also expose PORT via `tailscale funnel --bg`
 *   bun scripts/local-start.ts webhook-url          # show the App's current webhook URL
 *   bun scripts/local-start.ts webhook-url <url>    # preview a repoint (dry run)
 *   bun scripts/local-start.ts webhook-url <url> --execute   # repoint the App's webhook
 *
 * Resolution, in order, for each value left unset in the env:
 *   - MINSKY_PERSISTENCE_POSTGRES_URL            <- persistence.postgres.connectionString in
 *                                                   the Minsky config (the DB Minsky itself uses)
 *   - MINSKY_REVIEWER_APP_ID / _INSTALLATION_ID  <- <minsky config dir>/minsky-reviewer.json
 *   - MINSKY_REVIEWER_PRIVATE_KEY                <- MINSKY_REVIEWER_PRIVATE_KEY_FILE,
 *                                                   else <minsky config dir>/minsky-reviewer.pem
 *   - MINSKY_REVIEWER_WEBHOOK_SECRET             <- `pulumi config get secrets:minsky-reviewer-webhook-secret`
 *                                                   on the prod stack (the value Railway used)
 *   - REVIEWER_RETRIGGER_TOKEN                   <- mcp.auth.token in the Minsky config. Optional:
 *                                                   without it, POST /retrigger answers 503
 * No value is ever printed — only the SOURCE each came from.
 *
 * The webhook repoint changes the App's hook URL only; the secret is untouched,
 * so the Railway path keeps working the moment the URL is pointed back.
 */

// The domain config loader pulls in tsyringe-decorated classes.
import "reflect-metadata";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createAppAuth } from "@octokit/auth-app";
import { loadConfiguration } from "@minsky/domain/configuration/loader";
import {
  declareDatabaseService,
  LOCAL_CLI_ROLE,
} from "@minsky/domain/configuration/local-cli-selection";
import {
  describeDbTarget,
  minskyConfigDir,
  resolveRetriggerToken,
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

async function resolveDatabaseUrl(): Promise<void> {
  // A database given in the environment makes this the running service, which a maintenance
  // hold does not stop. Without one this is a program like any other.
  if (isSet("MINSKY_PERSISTENCE_POSTGRES_URL")) declareDatabaseService();
  if (!isSet("MINSKY_PERSISTENCE_POSTGRES_URL")) {
    // Use the same database the rest of Minsky is configured for, so the
    // reviewer shares it the way the hosted deployment shared Supabase.
    const { config } = await loadConfiguration();
    const url = config.persistence?.postgres?.connectionString;
    if (!url) {
      fail(
        "no database: set MINSKY_PERSISTENCE_POSTGRES_URL or persistence.postgres.connectionString in the Minsky config"
      );
    }
    if (URL.parse(url)?.username === LOCAL_CLI_ROLE) {
      fail(
        "the managed local database is selected, and the reviewer has a login of its own there: " +
          "start it through the tray, which supplies it"
      );
    }
    env["MINSKY_PERSISTENCE_POSTGRES_URL"] = url;
    console.log(`  database: ${describeDbTarget(url)} (from Minsky config)`);
    return;
  }
  console.log(
    `  database: ${describeDbTarget(env["MINSKY_PERSISTENCE_POSTGRES_URL"] ?? "")} (from env)`
  );
}

/**
 * The token `POST /retrigger` accepts, taken from the same `mcp.auth.token` the
 * `reviewer.retrigger` command sends. The reviewer reviews pull requests without it, so a
 * missing token or an unreadable config is reported and does not stop the start.
 */
async function resolveRetriggerAuth(): Promise<void> {
  let configured: string | undefined;
  try {
    const { config } = await loadConfiguration();
    configured = config.mcp?.auth?.token;
  } catch (err) {
    // Only the error's name: its message can quote a config file that holds secrets.
    const name = err instanceof Error ? err.name : typeof err;
    console.error(`local-start: could not read mcp.auth.token from the Minsky config (${name})`);
  }
  const { set, source } = resolveRetriggerToken(env, configured);
  Object.assign(env, set);
  console.log(`  retrigger token: ${source}`);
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
  await resolveDatabaseUrl();
  resolveAppIds();
  resolvePrivateKey();
  resolveWebhookSecret();
  await resolveRetriggerAuth();
  if (!isSet("REVIEWER_PROVIDER")) {
    fail("REVIEWER_PROVIDER is unset — copy .env.local.example to .env.local first");
  }
  // After SIGTERM: 30 minutes for the running reviews, as long as one Claude run may take, and then
  // the usual drain of 280 seconds. The tray reads the sum from /health and waits that long.
  if (!isSet("REVIEWER_STOP_LIMIT_SECONDS")) env["REVIEWER_STOP_LIMIT_SECONDS"] = "2080";
  const port = env["PORT"] || "3000";
  env["PORT"] = port;
  if (args.includes("--funnel")) startFunnel(port);

  const serverCmd = ["bun", "run", "src/server.ts"];
  console.log(`Starting: ${serverCmd.join(" ")} (port ${port})`);
  const child = Bun.spawn(serverCmd, {
    cwd: SERVICE_DIR,
    env,
    stdout: "inherit",
    stderr: "inherit",
  });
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
