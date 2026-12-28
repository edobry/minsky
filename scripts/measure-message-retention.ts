#!/usr/bin/env bun
/**
 * bun scripts/measure-message-retention.ts --example
 *
 * Fixed synthetic messages only. Counts the text of the two delegation envelopes with
 * o200k_base. Excludes later lookups, model overhead and compaction. These estimates say
 * nothing about actual usage, billing, permissions or which items Desktop retains.
 */
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import {
  observeMessageRetention,
  type MeasureEnvelope,
  type MessageRetentionInput,
  type MessageRetentionObservation,
} from "@minsky/domain/mesh/message-retention-observer";

const USAGE = "Usage: bun scripts/measure-message-retention.ts --example";
const SAMPLE = 8;
const EXAMPLE_SENDER = "00000000-0000-4000-8000-000000000000";

function countEnvelope(body: string): number {
  // Both accepted bodies use a fixed alphabet with no XML delimiters.
  const text = [
    "<codex_delegation>",
    `  <source_thread_id>${EXAMPLE_SENDER}</source_thread_id>`,
    `  <input>${body}</input>`,
    "</codex_delegation>",
  ].join("\n");
  return countTokens(text);
}

function reading(count: number, id: string): MessageRetentionInput {
  const samples = Array.from({ length: count }, () => SAMPLE);
  const body = samples
    .map((n, i) => `Display sample ${i + 1}. Read-only check succeeded, ${n} tiles visible.`)
    .join("\n");
  return {
    enabled: true,
    sourceVerified: true,
    body,
    observation: { kind: "display-counter.v1", samples },
    reference: { id, original: body, verifiedReadable: true },
  };
}

function examples(): MessageRetentionInput[] {
  const repeated = reading(12, "obs-abcd1234efgh5678");
  return [
    repeated,
    reading(1, "obs-abcd1234efgh5679"),
    { ...repeated, enabled: false },
    { ...repeated, sourceVerified: false },
    { ...repeated, observation: { kind: "display-counter.v1", samples: [SAMPLE, SAMPLE + 1] } },
    { enabled: true, body: "Keep the hold in place until the next check." },
  ];
}

export function runRetentionExample(
  args: readonly string[],
  measureEnvelope: MeasureEnvelope = countEnvelope
) {
  if (args.length === 0 || (args.length === 1 && args[0] === "--help")) {
    return { kind: "help" } as const;
  }
  if (args.length !== 1 || args[0] !== "--example") return { kind: "usage" } as const;

  const inputs = examples();
  const counts: Record<MessageRetentionObservation["outcome"], number> = {
    disabled: 0,
    ineligible: 0,
    unmeasured: 0,
    noReduction: 0,
    candidate: 0,
  };
  let originalTokens = 0;
  let selectiveTokens = 0;
  for (const input of inputs) {
    const result = observeMessageRetention(input, measureEnvelope);
    counts[result.outcome]++;
    if ("originalTokens" in result) {
      originalTokens += result.originalTokens;
      selectiveTokens += Math.min(result.originalTokens, result.noticeTokens);
    }
  }

  // Only like-for-like measured pairs contribute to either side.
  const measuredPairs = counts.noReduction + counts.candidate;
  const estimates =
    measuredPairs > 0 && Number.isSafeInteger(originalTokens)
      ? { originalTokens, selectiveTokens, potentialReduction: originalTokens - selectiveTokens }
      : null;
  return {
    kind: "synthetic-envelope-estimates",
    messages: inputs.length,
    counts,
    measuredPairs,
    estimates,
  } as const;
}

if (import.meta.main) {
  const result = runRetentionExample(Bun.argv.slice(2));
  if (result.kind === "synthetic-envelope-estimates") {
    console.log(JSON.stringify(result));
  } else if (result.kind === "help") {
    console.log(USAGE);
  } else {
    console.error(USAGE);
    process.exitCode = 2;
  }
}
