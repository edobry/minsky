#!/usr/bin/env bun
// Measures the reuse of a passed type check by the Stop hook on THIS checkout:
//   1. how long it takes to decide that nothing changed (the fingerprint), and
//   2. how often the checker starts in ten stops in a row and in ten stops at once.
//
// Read-only for the repository. The proof, the lock and the run log go to a temporary state
// folder (removed at the end), never to the real one. It starts the real checker, which
// needs 1 to 2 GB: run it when the machine has room.
//
// Usage: bun scripts/verify-typecheck-proof.ts
//        bun scripts/verify-typecheck-proof.ts --fingerprint-only [checkout]
//
// `--fingerprint-only` runs no hook and no checker and writes nothing: it only reports
// whether a fingerprint can be made for the checkout (this one, or the one named) and how
// long that takes. Use it on a checkout that must not be disturbed.
//
// Exit 0 when the checker started at most once per group, 1 otherwise.

import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fingerprintRoot, typecheckRunLogPath } from "../.minsky/hooks/typecheck-proof";
import { resolveTsgoBinary } from "../.minsky/hooks/types";

const fingerprintOnly = process.argv.includes("--fingerprint-only");
const named = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
const root = resolve(fingerprintOnly && named ? named : join(import.meta.dir, ".."));
const hook = join(root, ".minsky", "hooks", "typecheck-on-stop.ts");
const stateDir = mkdtempSync(join(tmpdir(), "verify-typecheck-proof-"));
const env = { ...process.env, MINSKY_STATE_DIR: stateDir };

const checker = resolveTsgoBinary(root);
if (!checker) {
  console.log(JSON.stringify({ skipped: "no tsgo binary under node_modules; run bun install" }));
  process.exit(0);
}

if (fingerprintOnly) {
  const runs = Array.from({ length: 5 }, () => {
    const t = performance.now();
    const fp = fingerprintRoot(root, checker);
    return {
      ms: Math.round(performance.now() - t),
      ok: fp.ok,
      reason: fp.ok ? undefined : fp.reason,
    };
  });
  console.log(JSON.stringify({ root, runs }, null, 2));
  process.exit(runs.every((r) => r.ok) ? 0 : 1);
}

function outcomes(): string[] {
  const file = typecheckRunLogPath(env);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { outcome: string }).outcome);
}

async function stop(sessionId: string): Promise<number> {
  const proc = Bun.spawn(["bun", hook], {
    stdin: new Blob([
      JSON.stringify({ session_id: sessionId, cwd: root, hook_event_name: "Stop" }),
    ]),
    stdout: "ignore",
    stderr: "ignore",
    env,
  });
  return proc.exited;
}

function tally(list: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const o of list) counts[o] = (counts[o] ?? 0) + 1;
  return counts;
}

const started = (list: string[]) => list.filter((o) => o.startsWith("checked-")).length;

try {
  const fingerprintMs: number[] = [];
  let fingerprintOk = true;
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    const fp = fingerprintRoot(root, checker);
    fingerprintMs.push(Math.round(performance.now() - t));
    if (!fp.ok) {
      fingerprintOk = false;
      console.log(JSON.stringify({ fingerprintFailed: fp.reason }));
    }
  }

  const id = `verify-typecheck-proof-${process.pid}`;
  const rowExit: number[] = [];
  for (let i = 0; i < 10; i++) rowExit.push(await stop(`${id}-row`));
  const inARow = outcomes();

  // A fresh state folder would be the cleanest "no proof" start, but the same folder shows
  // the stronger case: remove the proof and let ten stops race for the lock.
  rmSync(join(stateDir, "typecheck-proofs"), { recursive: true, force: true });
  const onceExit = await Promise.all(Array.from({ length: 10 }, (_, i) => stop(`${id}-once-${i}`)));
  const atOnce = outcomes().slice(inARow.length);

  const report = {
    root,
    fingerprintOk,
    fingerprintMs,
    tenInARow: {
      checkerStarts: started(inARow),
      outcomes: tally(inARow),
      exitCodes: tally(rowExit.map(String)),
    },
    tenAtOnce: {
      checkerStarts: started(atOnce),
      outcomes: tally(atOnce),
      exitCodes: tally(onceExit.map(String)),
    },
  };
  console.log(JSON.stringify(report, null, 2));
  const ok = fingerprintOk && started(inARow) <= 1 && started(atOnce) <= 1;
  process.exitCode = ok ? 0 : 1;
} finally {
  rmSync(stateDir, { recursive: true, force: true });
  for (const suffix of ["row", ...Array.from({ length: 10 }, (_, i) => `once-${i}`)]) {
    const base = `/tmp/claude-typecheck-roots-verify-typecheck-proof-${process.pid}-${suffix}-main.txt`;
    for (const f of [base, `${base}.fallback`, `${base}.repeat.json`]) rmSync(f, { force: true });
  }
}
