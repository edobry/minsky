#!/usr/bin/env bun
/**
 * A stand-in for a type check, for `machine-slots.test.ts`: takes a place, says so, and "checks"
 * until its standard input says to end. One JSON object per line on standard output.
 *
 * Arguments: the folder of the places, the default number of places, sync, async or waiting-merge.
 */
import { takeMachineSlot, takeMachineSlotSync } from "./machine-slots";

const [dir = "", limit = "2", mode] = process.argv.slice(2);
const say = (event: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify(event)}\n`);
};

// Keep the merge at the first wait until the parent ends this process. No timing race.
const waiting = mode === "waiting-merge";
const request = {
  lint: waiting ? ("merge" as const) : undefined,
  clock: waiting
    ? {
        now: () => 0,
        sleep: async () => {
          await Bun.stdin.stream().getReader().read();
        },
      }
    : undefined,
  dir,
  defaultLimit: Number(limit),
  waitUntil: Infinity,
  onWait: () => say({ event: "waiting" }),
};
const hold =
  mode === "sync"
    ? takeMachineSlotSync({ ...request, clock: undefined })
    : await takeMachineSlot(request);
say({ event: "start", held: hold.held, waitedMs: hold.waitedMs });

// Any input, or its end, ends the "check".
await Bun.stdin.stream().getReader().read();
hold.release();
say({ event: "end" });
