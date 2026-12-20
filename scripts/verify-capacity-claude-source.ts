#!/usr/bin/env bun
/**
 * Smoke check for the Claude capacity adapters (mt#5507) over SANITIZED stdin only.
 *
 * Reads one JSON document from stdin (capped at 64 KiB), runs it through the
 * matching adapter, and prints an aggregate summary: per-window scope, duration,
 * percent, ISO observation/reset times and share. It never prints an account
 * identifier, a receipt time or any field outside that shape, and it reads no
 * file, credential or home-directory path.
 *
 * The cache mode binds a fixed synthetic identity (`fixture-account`), so a real
 * cache value is refused as an identity mismatch rather than summarized.
 *
 *   bun scripts/verify-capacity-claude-source.ts --claude-version 2.1.353 < cache.json
 *   bun scripts/verify-capacity-claude-source.ts --status-line < status-line.json
 *
 * Exit 0 = summarized. Exit 1 = the adapter refused the input. Exit 2 = usage or
 * input error (no stdin, oversized, not JSON).
 */
import {
  fromClaudeCache,
  fromClaudeStatusLine,
  summarizeClaudeFrame,
} from "../packages/domain/src/capacity/claude-source";

const MAX_INPUT_BYTES = 64 * 1024;
const FIXTURE_IDENTITY = { accountUuid: "fixture-account", accountRef: "fixture-ref" };
const USAGE =
  "usage: bun scripts/verify-capacity-claude-source.ts (--claude-version <v> | --status-line) < input.json";

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

async function readBoundedStdin(): Promise<string> {
  if (process.stdin.isTTY) fail(USAGE);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of Bun.stdin.stream()) {
    total += chunk.byteLength;
    if (total > MAX_INPUT_BYTES) fail(`input exceeds ${MAX_INPUT_BYTES} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // intentional-swallow: the parser message may echo input text, so only the fact is reported.
    return fail("input is not valid JSON");
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const statusLine = args.includes("--status-line");
  const versionIndex = args.indexOf("--claude-version");
  const version = versionIndex >= 0 ? args[versionIndex + 1] : undefined;
  if (statusLine === (version !== undefined)) fail(USAGE);

  const input = parseJson(await readBoundedStdin());
  const receivedAt = Date.now();
  const result = statusLine
    ? fromClaudeStatusLine({
        statusLine: input,
        accountRef: FIXTURE_IDENTITY.accountRef,
        receivedAt,
      })
    : fromClaudeCache({
        version: version ?? "",
        cache: input,
        identity: FIXTURE_IDENTITY,
        receivedAt,
      });

  if (result.kind === "refused") {
    process.stdout.write(`${JSON.stringify({ outcome: "refused", reason: result.reason })}\n`);
    process.exit(1);
  }
  const summary = { outcome: "frame", ...summarizeClaudeFrame(result.frame) };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

await main();
