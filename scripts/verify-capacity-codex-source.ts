#!/usr/bin/env bun
/**
 * Smoke check for the Codex transcript event adapter (mt#5506).
 *
 * Reads ONE sanitized Codex `token_count` event from stdin, converts it with
 * `codexEventToFrame` under a synthetic fixture account, applies it to an empty
 * capacity state, and prints aggregate fields only: window duration, used
 * percent, observation and reset instants, and the resulting allowance count.
 * Nothing else from the input is echoed, and the fixture account reference is
 * not printed.
 *
 * Reads stdin only (capped at 64 KiB). No home-directory scan, no file access,
 * no network, no client or app-server connection, no credentials.
 *
 * Usage:
 *   echo '<one token_count event JSON>' | bun scripts/verify-capacity-codex-source.ts
 *
 * Exit 0 = event accepted and applied; 1 = refused or not applied; 2 = input
 * too large or unreadable.
 */
import { codexEventToFrame } from "../packages/domain/src/capacity/codex-source";
import { applyFrame, emptyCapacityState } from "../packages/domain/src/capacity/derive-state";

const MAX_INPUT_BYTES = 64 * 1024;
const FIXTURE_ACCOUNT = { kind: "bound", accountRef: "smoke-fixture-account" } as const;

async function readBoundedStdin(): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of Bun.stdin.stream()) {
    total += chunk.byteLength;
    if (total > MAX_INPUT_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

const iso = (ms: number | null | undefined) =>
  typeof ms === "number" ? new Date(ms).toISOString() : null;

async function main(): Promise<number> {
  let input: string | null;
  try {
    input = await readBoundedStdin();
  } catch {
    // intentional-swallow: the exception text may quote input, so only a fixed code is printed.
    console.log(JSON.stringify({ ok: false, reason: "stdin-unreadable" }));
    return 2;
  }
  if (input === null) {
    console.log(
      JSON.stringify({ ok: false, reason: "input-too-large", maxBytes: MAX_INPUT_BYTES })
    );
    return 2;
  }

  const receivedAt = Date.now();
  const result = codexEventToFrame(input, { receivedAt, account: FIXTURE_ACCOUNT });
  if (result.kind === "refused") {
    console.log(JSON.stringify({ ok: false, reason: result.reason }));
    return 1;
  }

  const { state, outcome } = applyFrame(emptyCapacityState(), result.frame);
  const allowances = Object.values(state.accounts).flatMap((a) => Object.keys(a.allowances));
  const summary = {
    ok: outcome.kind === "applied",
    outcome: outcome.kind,
    source: result.frame.readings[0]?.source ?? null,
    accounts: Object.keys(state.accounts).length,
    allowances: allowances.length,
    readings: result.frame.readings.map((r) => ({
      slot: r.slot ?? null,
      durationMinutes: r.durationMinutes,
      usedPercent: r.usedPercent,
      observedAt: iso(r.observedAt),
      resetAt: iso(r.resetAt),
    })),
  };
  console.log(JSON.stringify(summary, null, 2));
  return summary.ok ? 0 : 1;
}

process.exit(await main());
