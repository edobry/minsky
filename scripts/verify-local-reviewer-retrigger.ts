#!/usr/bin/env bun
/**
 * End-to-end check of the locally supervised reviewer's `/retrigger` token (mt#5786).
 *
 *   bun --no-env-file scripts/verify-local-reviewer-retrigger.ts
 *
 * Starts the real `services/reviewer/scripts/local-start.ts` twice, without and with
 * `mcp.auth.token` in its Minsky config, and asks it for a review through the real
 * `reviewer.retrigger` code. The settings are the worst case for a side effect: an MCP URL is set
 * and the adoption sweeper is enabled, so the MCP token is all that sweeper still lacks.
 *
 * Nothing real is used. The config, keys and tokens are made up in a private temporary directory,
 * the environment is built from nothing, the database is a throwaway container, and GitHub is
 * answered inside the process (`lib/fake-github-preload.ts`), which also blocks other addresses.
 *
 * Prints one JSON object. Exit 0: passed, or skipped because Docker is not usable. Exit 1: failed.
 */
import "reflect-metadata";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CustomConfigFactory, initializeConfiguration } from "@minsky/domain/configuration/index";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { runReviewerRetrigger } from "../src/adapters/shared/commands/reviewer-retrigger";
import { safeTruncate } from "../src/utils/safe-truncate";
import {
  newHandle,
  preflight,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

const REPO_ROOT = resolve(import.meta.dir, "..");
const PULL_REQUEST = { pr: 1, owner: "synthetic", repo: "synthetic" };
const START_TIMEOUT_MS = 90_000;
/** The last thing the reviewer starts, so every sweeper has reported by then. */
const LAST_START_EVENT = "webhook_retention_pruner_started";
const BACKGROUND_WORK = /sweeper|scheduler|watch|aggregation|reconcile|pruner|alert/;

type Env = Record<string, string>;

/** The `reviewer.retrigger` command, with the `/review` comment it may fall back to recorded. */
async function callReviewer(): Promise<void> {
  await initializeConfiguration(new CustomConfigFactory());
  const comments: string[] = [];
  const result = await runReviewerRetrigger(PULL_REQUEST, {
    createCommentClient: async () => ({
      createComment: async ({ body }) => {
        comments.push(body);
        return { data: {} };
      },
    }),
  });
  console.log(JSON.stringify({ result, comments }));
}

function writeConfig(root: string, name: string, token: string | undefined, key: string): string {
  const dir = join(root, name, "minsky");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const config = {
    github: { token: "synthetic-github-token" },
    ...(token ? { mcp: { auth: { token } } } : {}),
  };
  const write = (file: string, text: string) =>
    writeFileSync(join(dir, file), text, { mode: 0o600 });
  // YAML is a superset of JSON.
  write("config.yaml", JSON.stringify(config));
  write("minsky-reviewer.json", JSON.stringify({ appId: 1, installationId: 2 }));
  write("minsky-reviewer.pem", key);
  return join(root, name);
}

function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = server;
  server.stop(true);
  if (!port) throw new Error("no free port");
  return port;
}

async function startReviewer(env: Env, port: number) {
  // eslint-disable-next-line custom/require-isolated-service-start -- `main` builds the environment
  const child = Bun.spawn(["bun", "scripts/local-start.ts"], {
    cwd: join(REPO_ROOT, "services", "reviewer"),
    env: { ...env, PORT: String(port) },
    stdout: "pipe",
    stderr: "pipe",
  });
  let output = "";
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) output += decoder.decode(chunk, { stream: true });
  };
  const collected = Promise.all([collect(child.stdout), collect(child.stderr)]);

  // SIGTERM, not SIGKILL: the launcher passes it on to the server and exits after it.
  const stop = async () => {
    child.kill("SIGTERM");
    await collected;
  };
  const deadline = performance.now() + START_TIMEOUT_MS;
  while (!output.includes(LAST_START_EVENT)) {
    if (child.exitCode !== null || performance.now() > deadline) {
      await stop();
      throw new Error(`the reviewer did not start:\n${safeTruncate(output, 4000, "tail")}`);
    }
    await Bun.sleep(100);
  }
  return { output: () => output, stop };
}

function eventNames(output: string): string[] {
  return output.split("\n").flatMap((line) => {
    try {
      const { event } = JSON.parse(line) as { event?: unknown };
      return typeof event === "string" ? [event] : [];
    } catch {
      // intentional-swallow: the launcher's own lines are plain text
      return [];
    }
  });
}

async function run(env: Env, reviewerConfig: string, callerConfig: string, token: string) {
  const port = freePort();
  const reviewer = await startReviewer({ ...env, XDG_CONFIG_HOME: reviewerConfig }, port);
  try {
    const base = `http://127.0.0.1:${port}`;
    const backgroundWork = [
      ...new Set(eventNames(reviewer.output()).filter((name) => BACKGROUND_WORK.test(name))),
    ].sort();
    const post = async (path: string, bearer: string) => {
      const response = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}` },
        body: JSON.stringify(PULL_REQUEST),
      });
      return `${response.status} ${((await response.json()) as { error?: string }).error}`;
    };
    const wrongToken = await post("/retrigger", "wrong");
    const alertTest = await post("/alert-test", token);

    const caller = Bun.spawnSync(["bun", import.meta.path, "call"], {
      cwd: REPO_ROOT,
      env: { ...env, XDG_CONFIG_HOME: callerConfig, MINSKY_REVIEWER_URL: base },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const callerOutput = caller.stdout.toString() + caller.stderr.toString();
    const line = callerOutput.split("\n").find((text) => text.startsWith('{"result"'));
    if (!line) throw new Error(`the caller failed:\n${safeTruncate(callerOutput, 4000, "tail")}`);
    const { result, comments } = JSON.parse(line) as {
      result: Awaited<ReturnType<typeof runReviewerRetrigger>>;
      comments: string[];
    };
    // The started review runs on its own; give it time to log its first GitHub call.
    await Bun.sleep(2_000);
    return {
      wrongToken,
      alertTest,
      result,
      comments,
      backgroundWork,
      tokenPrinted: (reviewer.output() + callerOutput).includes(token),
      launcher: reviewer
        .output()
        .match(/^ {2}retrigger token: .*$/m)?.[0]
        .trim(),
      reviewerOutput: reviewer.output(),
    };
  } finally {
    await reviewer.stop();
  }
}

async function main(): Promise<number> {
  try {
    preflight();
  } catch (error) {
    console.log(`SKIP: ${getLoggableErrorSummary(error)}`);
    return 0;
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), "minsky-local-retrigger-")));
  const handle = newHandle("local-retrigger");
  try {
    const { port } = await startThrowawayPostgres(handle, "local-retrigger", "check");
    const token = randomBytes(24).toString("hex");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const key = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const withToken = writeConfig(root, "with-token", token, key);
    const withoutToken = writeConfig(root, "without-token", undefined, key);

    // Only these two programs are on the PATH: no `claude`, no `pulumi`, no `tailscale`.
    const bin = join(root, "bin");
    mkdirSync(bin);
    symlinkSync(process.execPath, join(bin, "bun"));
    symlinkSync(Bun.which("git") ?? "/usr/bin/git", join(bin, "git"));
    const env: Env = {
      PATH: bin,
      HOME: root,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      TMPDIR: root,
      XDG_STATE_HOME: join(root, "state"),
      BUN_OPTIONS: `--no-env-file --preload=${join(REPO_ROOT, "scripts/lib/fake-github-preload.ts")}`,
      MINSKY_LOG_MODE: "STRUCTURED",
      MINSKY_PERSISTENCE_BACKEND: "postgres",
      MINSKY_PERSISTENCE_POSTGRES_URL: `postgres://check@127.0.0.1:${port}/check`,
      MINSKY_REVIEWER_WEBHOOK_SECRET: "synthetic-webhook-secret",
      MINSKY_MCP_URL: "http://127.0.0.1:9/mcp",
      REVIEWER_PROVIDER: "anthropic",
      REVIEWER_ANTHROPIC_AUTH: "subscription",
      REVIEWER_DISABLE_STALENESS_EXIT: "1",
      REVIEWER_DRAIN_TIMEOUT_MS: "5000",
      REVIEWER_STOP_LIMIT_SECONDS: "5",
      ADOPTION_SWEEPER_ENABLED: "true",
      SWEEPER_ENABLED: "false",
      MERGE_STATE_SWEEPER_ENABLED: "false",
      PR_WATCH_ENABLED: "false",
    };

    const before = await run(env, withoutToken, withToken, token);
    const after = await run(env, withToken, withToken, token);
    const { deliveryId } = after.result;

    const checks = {
      "no token: /retrigger answers 503 and the command falls back to a comment":
        before.wrongToken === "503 retrigger auth not configured" &&
        before.result.path === "review-comment" &&
        before.result.directError?.includes("HTTP 503") === true &&
        before.comments.join() === "/review",
      "token: the command starts the review directly and posts no comment":
        after.result.ok &&
        after.result.path === "direct" &&
        deliveryId !== undefined &&
        after.reviewerOutput.includes(deliveryId) &&
        after.comments.length === 0,
      "token: a wrong token is refused with 401": after.wrongToken === "401 unauthorized",
      // The text matters: with auth but no alert channel it answers 503 as well.
      "token: /alert-test stays off": [before.alertTest, after.alertTest].every(
        (answer) => answer === "503 alert-test auth not configured"
      ),
      "token: the adoption sweeper stays off for want of the MCP token":
        after.backgroundWork.includes("adoption_sweeper.missing_credentials") &&
        !after.backgroundWork.includes("adoption_sweeper.enabled"),
      "token: the same background work reports the same states":
        after.backgroundWork.length > 0 &&
        after.backgroundWork.join() === before.backgroundWork.join(),
      "the token is in no output": !before.tokenPrinted && !after.tokenPrinted,
    };
    const passed = Object.values(checks).every(Boolean);
    const show = ({ reviewerOutput: _omitted, ...rest }: typeof before) => rest;
    console.log(
      JSON.stringify({ passed, checks, before: show(before), after: show(after) }, null, 2)
    );
    return passed ? 0 : 1;
  } finally {
    removeThrowawayPostgres(handle);
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "call") {
  await callReviewer();
} else {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`FAIL: ${getLoggableErrorSummary(error)}`);
    process.exitCode = 1;
  }
}
