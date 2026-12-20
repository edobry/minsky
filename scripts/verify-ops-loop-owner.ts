#!/usr/bin/env bun
import { strictEqual } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLoopOwner } from "../src/commands/ops/loop-host-owner";

const CHILD_TIMEOUT_MS = 5_000;
const KILL = "SIGKILL";
const BUSY = "SQLITE_BUSY";

function contend(path: string): boolean | typeof BUSY {
  try {
    return acquireLoopOwner(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === BUSY) return BUSY;
    throw error;
  }
}

function probe(path: string): boolean | typeof BUSY {
  const child = Bun.spawnSync([process.execPath, import.meta.path, "probe", path], {
    stderr: "pipe",
    timeout: CHILD_TIMEOUT_MS,
    killSignal: KILL,
  });
  strictEqual(child.exitCode, 0, child.stderr.toString());
  return JSON.parse(child.stdout.toString());
}

async function verify(path: string) {
  const ready = Promise.withResolvers<{ acquired: boolean; duplicate: boolean }>();
  const owner = Bun.spawn([process.execPath, import.meta.path, "hold", path], {
    ipc: ready.resolve,
    timeout: 2 * CHILD_TIMEOUT_MS,
    stderr: "inherit",
  });
  let result;
  let contender;
  try {
    result = await Promise.race([
      ready.promise,
      owner.exited.then(() => {
        throw new Error("Owner exited before readiness");
      }),
    ]);
    strictEqual(result.acquired, true);
    strictEqual(result.duplicate, false);
    contender = probe(path);
    strictEqual(contender, BUSY);
    strictEqual(owner.exitCode, null);
  } finally {
    owner.kill(KILL);
    await owner.exited;
  }
  const signal = owner.signalCode;
  strictEqual(signal, KILL);
  const reacquired = probe(path);
  strictEqual(reacquired, true);
  console.log(JSON.stringify({ ...result, contender, signal, reacquired }));
}

const [mode, path] = process.argv.slice(2);
if (mode === "hold" && path && process.send) {
  // Bound the holder's lifetime even if the parent disappears.
  setTimeout(() => process.exit(1), 2 * CHILD_TIMEOUT_MS);
  process.send({ acquired: acquireLoopOwner(path), duplicate: acquireLoopOwner(path) });
} else if (mode === "probe" && path) {
  console.log(JSON.stringify(contend(path)));
} else {
  const directory = mkdtempSync(join(tmpdir(), "ops-loop-owner-"));
  try {
    await verify(join(directory, "state.json"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
