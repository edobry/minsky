#!/usr/bin/env bun
/**
 * Checks, with real processes and a real disk, that several ops loop hosts
 * sharing one state file start a due loop once.
 *
 * Two processes can host the minsky-ops loops at the same moment: the cockpit
 * daemon and the ops daemon during a hand-over. The host's unit tests cover
 * the lock's logic against an in-memory disk; this covers what they cannot,
 * the operating system's create-only-if-absent rule the lock rests on.
 *
 *   bun scripts/verify-ops-start-lock.ts
 *
 * Each round starts several processes that all run one due check for the same
 * never-run loop at the same millisecond. The loop's tick appends a line to a
 * file, so the line count is how many processes started it. The rounds run
 * twice: with the store's lock, where every round must count one start, and
 * with the lock taken away, where at least one round should count more. The
 * second pass is the control: if it never counts more than one, the first
 * pass proves nothing, and the script says so.
 *
 * Everything is written under a fresh temporary directory, removed at the end.
 * Exit 0 when the locked pass holds, 1 when it does not.
 */
import "reflect-metadata";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppContainerInterface } from "@minsky/domain/composition/types";

const LOOP = "race";
const PROCESSES = 8;
const ROUNDS = 12;
/** Covers a child's start-up (it loads the host's imports) with room to spare. */
const START_DELAY_MS = 4_000;
const TICK_HOLD_MS = 300;

async function runChild(args: string[]): Promise<void> {
  const [statePath, outPath, startAtRaw, mode] = args;
  if (!statePath || !outPath || !startAtRaw) throw new Error("child: missing arguments");
  const startAtMs = Number(startAtRaw);
  const { createFileOpsLoopStateStore, createOpsLoopHost } = await import(
    "../src/cockpit/ops-loop-host"
  );
  const fileStore = createFileOpsLoopStateStore(statePath);
  const stateStore =
    mode === "unlocked"
      ? { load: () => fileStore.load(), save: fileStore.save.bind(fileStore) }
      : fileStore;
  const host = createOpsLoopHost({
    definitions: [
      {
        name: LOOP,
        envPrefix: "VERIFY_RACE",
        defaultIntervalMs: 3_600_000,
        tick: async () => {
          appendFileSync(outPath, `${process.pid}\n`);
          await new Promise((resolve) => setTimeout(resolve, TICK_HOLD_MS));
        },
      },
    ],
    // The verification tick reads nothing from it.
    buildContainer: async () => ({}) as AppContainerInterface,
    schedule: () => () => {},
    env: { VERIFY_RACE_ENABLED: "true" },
    stateStore,
  });
  // Spin to the shared instant so every process decides at the same time.
  while (Date.now() < startAtMs) {
    /* wait */
  }
  await host.attempt(LOOP);
}

async function runRound(dir: string, round: number, mode: "locked" | "unlocked"): Promise<number> {
  const statePath = join(dir, `${mode}-${round}-ops-loops.json`);
  const outPath = join(dir, `${mode}-${round}-starts.txt`);
  const startAtMs = Date.now() + START_DELAY_MS;
  const children = Array.from({ length: PROCESSES }, () =>
    Bun.spawn(["bun", import.meta.path, "--child", statePath, outPath, String(startAtMs), mode], {
      stdout: "ignore",
      stderr: "inherit",
    })
  );
  const codes = await Promise.all(children.map((child) => child.exited));
  const failed = codes.filter((code) => code !== 0).length;
  if (failed > 0) throw new Error(`${failed} of ${PROCESSES} child processes failed`);
  let text = "";
  try {
    text = readFileSync(outPath, "utf-8");
  } catch {
    // intentional-swallow: no file means no process started the loop.
  }
  return text.split("\n").filter((line) => line.length > 0).length;
}

async function runPass(dir: string, mode: "locked" | "unlocked"): Promise<number[]> {
  const starts: number[] = [];
  for (let round = 0; round < ROUNDS; round++) starts.push(await runRound(dir, round, mode));
  return starts;
}

async function main(): Promise<void> {
  if (process.argv[2] === "--child") {
    await runChild(process.argv.slice(3));
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "verify-ops-start-lock-"));
  try {
    const locked = await runPass(dir, "locked");
    const unlocked = await runPass(dir, "unlocked");
    const lockedHolds = locked.every((count) => count === 1);
    const controlRaced = unlocked.some((count) => count > 1);
    const result = {
      processesPerRound: PROCESSES,
      rounds: ROUNDS,
      startsPerRoundWithLock: locked,
      startsPerRoundWithoutLock: unlocked,
      lockedHolds,
      controlRaced,
      verdict: !lockedHolds
        ? "FAIL: with the lock, a round started the loop other than once"
        : controlRaced
          ? "PASS: one start per round with the lock; without it the same race double-starts"
          : "INCONCLUSIVE: one start per round with the lock, but the race did not occur " +
            "without it either, so this run does not show the lock is what prevents it",
    };
    console.log(JSON.stringify(result, null, 2));
    process.exit(lockedHolds ? 0 : 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
