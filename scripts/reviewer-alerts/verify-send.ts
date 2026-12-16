#!/usr/bin/env bun
/**
 * Live verification of the reviewer Telegram alert channel (mt#2419).
 *
 * Thin wrapper over the existing instrumented smoke
 * (services/reviewer/scripts/smoke-alert-sink.ts — PASS only on a real 2xx
 * from Telegram). Reads the bot token INTERNALLY from the Pulumi stack config
 * and injects it into the smoke subprocess via its ENVIRONMENT — the token is
 * never printed and never appears in argv (so not visible in `ps` or shell
 * history). Prints only the smoke's own PASS/FAIL JSON (which is token-free).
 *
 * Usage (from a checkout whose infra/ has the stack config):
 *
 *   bun scripts/reviewer-alerts/verify-send.ts <chat-id> [--infra-dir <path>]
 *
 * Exit code mirrors the smoke: 0 = PASS/SKIP, 1 = FAIL.
 */

import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync as nodeSpawnSync } from "child_process";
import {
  TELEGRAM_PULUMI_SECRET_KEY,
  pulumiEnv,
} from "../../packages/domain/src/credentials/providers/telegram";

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

const positional = process.argv.slice(2).filter((a, i, all) => {
  if (a === "--infra-dir") return false;
  if (all[i - 1] === "--infra-dir") return false;
  return true;
});
const chatId = positional[0];
if (!chatId || !/^-?\d+$/.test(chatId)) {
  fail("usage: bun scripts/reviewer-alerts/verify-send.ts <numeric-chat-id> [--infra-dir <path>]");
}

const argIdx = process.argv.indexOf("--infra-dir");
const infraDir =
  argIdx !== -1 && process.argv[argIdx + 1]
    ? resolve(String(process.argv[argIdx + 1]))
    : resolve(repoRoot, "infra");

// Uses node:child_process.spawnSync (not Bun.spawnSync) — see mt#3088
// spec: bun-types@1.2.12's Bun.spawnSync stdin type is hardcoded to
// "ignore" on both overloads, with no cast-free way to pass "inherit"
// (and the custom no-excessive-as-unknown ESLint rule correctly flags a
// cast-based workaround). node's `stdio` tuple is properly typed for this
// and has identical synchronous semantics.
//
// stdin inherited so a Pulumi passphrase prompt works; stdout captured so the
// decrypted token never reaches the terminal/transcript.
const read = nodeSpawnSync(
  "pulumi",
  ["-C", infraDir, "config", "get", TELEGRAM_PULUMI_SECRET_KEY],
  {
    stdio: ["inherit", "pipe", "pipe"],
    env: pulumiEnv(),
  }
);
if (read.status !== 0) {
  fail(
    `could not read ${TELEGRAM_PULUMI_SECRET_KEY} from Pulumi config ` +
      `(${read.stderr.toString().trim() || `exit ${read.status}`}). ` +
      `Run: pulumi -C infra config set --secret ${TELEGRAM_PULUMI_SECRET_KEY}  (masked prompt), then retry.`
  );
}
const token = read.stdout.toString().trim();
if (!token) {
  fail(`Pulumi config ${TELEGRAM_PULUMI_SECRET_KEY} is empty.`);
}

// The token rides the subprocess ENVIRONMENT (never argv, never printed); the
// smoke's own output is token-free by design (PASS/FAIL JSON only).
const smoke = nodeSpawnSync(
  "bun",
  [resolve(repoRoot, "services/reviewer/scripts/smoke-alert-sink.ts")],
  {
    cwd: repoRoot,
    stdio: ["inherit", "inherit", "inherit"],
    env: {
      ...process.env,
      ALERT_SINK_TYPE: "telegram",
      TELEGRAM_BOT_TOKEN: token,
      TELEGRAM_CHAT_ID: chatId,
    },
  }
);

process.exit(smoke.status ?? 1);
