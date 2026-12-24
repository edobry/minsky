#!/usr/bin/env bun
/**
 * Tokens used by every local Claude chat and worker, counted once (mt#5839).
 * Reads transcripts, writes nothing, makes no network calls. Egress: stdout only,
 * carrying counts, timestamps, model ids, agent types and chat or worker ids.
 *
 *   bun --no-env-file scripts/report-transcript-usage.ts                 last 7 days
 *     --since <ISO>                 start of the range, included; overrides --days
 *     --until <ISO>                 end of the range, excluded (default: now)
 *     --days <n>                    start n days before --until (default: 7)
 *     --bucket <minutes>            also split usage into time buckets
 *     --summary                     omit the per-chat and per-worker records
 */
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  buildUsageReport,
  renderUsageReport,
} from "../packages/domain/src/capacity/transcript-usage";
import {
  nodeTranscriptFs,
  readTranscriptUsage,
} from "../packages/domain/src/capacity/transcript-usage-files";
import { claudeAgentsTarget } from "../packages/domain/src/compile/targets/claude-agents";
import { generatedMissingMessage, missingGenerated, targetOutputs } from "./lib/ensure-generated";

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

const VALUE_FLAGS = new Set(["--since", "--until", "--days", "--bucket"]);
const values = new Map<string, string>();
let summary = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const flag = args[i] ?? "";
  if (flag === "--summary") summary = true;
  else if (VALUE_FLAGS.has(flag)) {
    const value = args[++i];
    if (value === undefined) fail(`${flag} requires a value`);
    values.set(flag, value);
  } else fail("unknown argument; expected --since, --until, --days, --bucket or --summary");
}

function instant(flag: string, fallback: number): number {
  const value = values.get(flag);
  if (value === undefined) return fallback;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : fail(`${flag} needs an ISO-8601 time`);
}

function positive(flag: string): number | undefined {
  const value = values.get(flag);
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fail(`${flag} needs a positive number`);
}

const now = Date.now();
const untilMs = instant("--until", now);
const sinceMs = instant("--since", untilMs - (positive("--days") ?? 7) * 86_400_000);
const bucketMinutes = positive("--bucket");
const root = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");

// Said here: the catch below prints only the error's class. Nothing is compiled, because this
// script writes nothing.
const checkout = join(import.meta.dir, "..");
const missing = missingGenerated(checkout, await targetOutputs(checkout, claudeAgentsTarget));
if (missing.length > 0) {
  console.error(generatedMissingMessage(missing));
  process.exit(1);
}

try {
  // This repository's own agent definitions: their names are safe to print.
  const agentFiles = await readdir(join(import.meta.dir, "..", ".claude", "agents"));
  const read = await readTranscriptUsage(nodeTranscriptFs, root, sinceMs);
  const report = buildUsageReport(read.sources, {
    range: { sinceMs, untilMs },
    agentTypes: new Set(agentFiles.filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3))),
    unreadableFiles: read.unreadableFiles,
    skippedOldFiles: read.skippedOldFiles,
    ...(bucketMinutes === undefined ? {} : { bucketMs: bucketMinutes * 60_000 }),
  });
  console.log(renderUsageReport(report, { summary }));
} catch (error) {
  // Only the error's class: its message can carry a path or transcript text.
  console.error(`usage report failed: ${error instanceof Error ? error.name : "unknown error"}`);
  process.exit(1);
}
