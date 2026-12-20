#!/usr/bin/env bun
/** Run only from smoke-capacity-sampler.sh inside its disposable fixture. */
import "reflect-metadata";
import { strict as assert } from "node:assert";
import { homedir } from "node:os";
import { chmodSync } from "node:fs";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { createOpsLoopHost } from "../src/commands/ops/loop-host";
import { OPS_LOCAL_DAEMON_PORT } from "../src/commands/ops/local-daemon";
import { conductorLoops } from "../src/commands/ops/conductor";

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
let now = Date.now();
const host = createOpsLoopHost({
  definitions,
  buildContainer: async () => container,
  now: () => now,
  schedule: () => () => {},
});
const run = async (name: string) => assert.equal((await host.attempt(name)).ok, true);
await run(sampler);
assert.equal(
  host.health().find((loop) => loop.name === sampler)?.lastRunAt,
  new Date(now).toISOString()
);
// Second host bypassing the scheduler lock cannot write while the cursor is held.
const competing = conductorLoops(tray).find((loop) => loop.name === sampler);
assert(competing);
await assert.rejects(competing.tick(container), /Conductor child failed/);
await run(calibration);
now += 60_000;
await run(sampler);
// After exhaustion another process can acquire the lock.
await competing.tick(container);
host.stop();
process.exit(0);
