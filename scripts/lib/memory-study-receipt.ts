import { createHash } from "node:crypto";
import { closeSync, fsyncSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StudyServices } from "@minsky/domain/memory/study-verifier";

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Only for the owner-created, disposable proof directory. The filename is
 * unique to an issued permit, even if someone later changes the recipe. The
 * contents bind it to every approved field. An interrupted write deliberately
 * leaves its exclusive entry in place. Nothing in the reader can undo it.
 */
export async function consumeFixturePermit(
  root: string,
  binding: Parameters<StudyServices["claim"]>[0]
): ReturnType<StudyServices["claim"]> {
  let receipt: number;
  try {
    receipt = openSync(join(root, fingerprint(binding.permit)), "wx", 0o600);
  } catch (error) {
    // intentional-swallow: only a pre-existing entry is a definite replay.
    return error instanceof Error && "code" in error && error.code === "EEXIST"
      ? "used"
      : "uncertain";
  }
  try {
    try {
      writeFileSync(receipt, fingerprint(JSON.stringify(binding)));
      fsyncSync(receipt);
    } finally {
      closeSync(receipt);
    }
    const directory = openSync(root, "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
    return "claimed";
  } catch {
    // intentional-swallow: a lost persistence receipt cannot authorize a read.
    return "uncertain";
  }
}

// Drain the entire stream, without buffering or reproducing private diagnostics.
export async function silent(stream: ReadableStream<Uint8Array>) {
  let quiet = true;
  try {
    await stream.pipeTo(
      new WritableStream({
        write() {
          quiet = false;
        },
      })
    );
  } catch {
    // intentional-swallow: a failed pipe cannot establish clean child output.
    return false;
  }
  return quiet;
}

interface Contender {
  ready: Promise<boolean>;
  done: Promise<boolean>;
  run(): void;
  cancel(): void;
}

export async function runContenders(count: number, spawn: () => Contender): Promise<void> {
  const children: Contender[] = [];
  let released = false;
  let clean = false;
  try {
    for (let i = 0; i < count; i++) children.push(spawn());
    await Promise.all(
      children.map(async (child) => {
        if (!(await child.ready)) throw new Error("Readiness missing");
      })
    );
    for (const child of children) child.run();
    released = true;
  } finally {
    if (!released) {
      // A sibling may already be waiting. Stop all owned children before joining any.
      await Promise.allSettled(children.map(async (child) => child.cancel()));
    }
    const exits = await Promise.allSettled(children.map((child) => child.done));
    clean = exits.every((exit) => exit.status === "fulfilled" && exit.value === true);
  }
  if (!clean) throw new Error("Unverified child or unexpected output");
}
