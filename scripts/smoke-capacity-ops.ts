#!/usr/bin/env bun
/** Run only from smoke-capacity-sampler.sh inside its disposable fixture. */
import "reflect-metadata";
import { strict as assert } from "node:assert";
import { homedir } from "node:os";
import { chmodSync } from "node:fs";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import type { IntervalSweeperOptions } from "../src/cockpit/sweepers";
import { createFileOpsLoopStateStore, createOpsLoopHost } from "../src/commands/ops/loop-host";
import { OPS_LOCAL_DAEMON_PORT } from "../src/commands/ops/local-daemon";
import { conductorLoops } from "../src/commands/ops/conductor";

async function verifyHost() {
  assert.match(homedir(), /^\/(private\/)?tmp\/sample-capacity\.[A-Za-z0-9]+$/);
  const tray = { port: OPS_LOCAL_DAEMON_PORT, statePath: null };
  const marker = ".local/state/minsky/conductor/ops.json";
  chmodSync(marker, 0o644);
  assert.equal(conductorLoops(tray).length, 0);
  chmodSync(marker, 0o600);
  const definitions = conductorLoops(tray);
  assert.equal(definitions.length, 2);
  const sampler = "capacity-sampler";
  const calibration = "capacity-calibration";
  const container = {} as AppContainerInterface;
  let samplerSchedule: IntervalSweeperOptions | undefined;
  const oneShot = process.argv[2] === "--one-shot";
  const start = Date.now();
  let now = start + 1_500;
  const host = createOpsLoopHost({
    definitions,
    stateStore: createFileOpsLoopStateStore(oneShot ? "one-shot.json" : "overflow.json"),
    buildContainer: async () => container,
    now: () => now,
    schedule: (schedule) => {
      if (schedule.name === `ops ${sampler}`) samplerSchedule = schedule;
      return () => {};
    },
  });
  const run = async (name: string) => assert.equal((await host.attempt(name)).ok, true);
  assert(samplerSchedule);
  const signal = new AbortController().signal;
  const sample = async () => assert.equal((await samplerSchedule?.tick(signal))?.ok, true);
  await sample();
  assert.equal(
    host.health().find((loop) => loop.name === sampler)?.lastRunAt,
    new Date(now).toISOString()
  );
  function tryWriter() {
    return Bun.spawnSync(
      ["/usr/bin/sqlite3", ".local/state/minsky/conductor/sampler-lock.sqlite", "BEGIN EXCLUSIVE;"],
      { stderr: "pipe", timeout: 5000 }
    );
  }
  if (oneShot) {
    // The tick ran. Check both process exit and lock release before stopping Ops.
    const children = Bun.spawnSync(["/usr/bin/pgrep", "-P", String(process.pid)], {
      stdout: "ignore",
      timeout: 5000,
    });
    assert.equal(children.exitCode, 1, "expected no child processes after a single page");
    assert(tryWriter().success, "expected the sampler lock to be available");
    console.log("PASS below-limit sampler exited and released its lock while Ops was running");
    host.stop();
    return;
  }
  // Second host bypassing the scheduler lock cannot write while the cursor is held.
  const competing = conductorLoops(tray).find((loop) => loop.name === sampler);
  assert(competing);
  await assert.rejects(competing.tick(container), /Conductor child failed/);
  const contender = tryWriter();
  assert(!contender.success && contender.stderr.toString().includes("database is locked"));
  console.log("PASS parked sampler excluded a second worker and independent SQLite writer");
  await run(calibration);
  console.log("PASS calibration completed while the sampler held its cursor");
  // Simulate the next scheduler callbacks on phase after a late first tick.
  const { intervalMs } = samplerSchedule;
  for (let elapsed = intervalMs; elapsed <= 65_000; elapsed += intervalMs) {
    now = start + elapsed;
    await sample();
  }
  // After exhaustion another process can acquire the lock.
  await competing.tick(container);
  host.stop();
}

// An uncaught assertion can leave the logger and a parked sampler alive.
// Fail immediately and report only a fixed diagnostic.
try {
  await verifyHost();
  process.exit(0);
} catch {
  console.error("Ops capacity smoke failed");
  process.exit(1);
}
