#!/usr/bin/env bun
/**
 * Exercise one synthetic permit in two contending processes, then a fresh one.
 * bun scripts/verify-memory-study.ts             # preview
 * bun scripts/verify-memory-study.ts --execute   # private fixture with automatic cleanup
 *
 * No connection, comparison input, existing directory or permit can be selected.
 * Host filesystem I/O belongs here, outside the domain tests.
 */
import { createHash } from "node:crypto";
import {
  appendFileSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fixtureReader } from "@minsky/domain/memory/study-comparison";
import { isDeepStrictEqual } from "node:util";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { StudyPermit, StudyServices } from "@minsky/domain/memory/study-verifier";
import { createStudyController } from "../src/adapters/shared/commands/memory/study-verification";
import { consumeFixturePermit, runContenders } from "./lib/memory-study-receipt";

const prefix = "memory-study-proof-";
const journal = "observations";
const start = "start";
// The ordinary focused-check timeout bounds each process, including startup.
const timeoutMs = 15_000;
const sample = '["a","indigo","project",10001,11100,null,"PRIVATE-BODY",null]';
const digest = createHash("sha256").update(`[${sample}]`).digest("hex");
const permit: StudyPermit = {
  study: "PRIVATE-STUDY",
  permit: "PRIVATE-ONE-USE",
  owner: "PRIVATE-CALLER",
  project: "indigo",
  source: "PRIVATE-SOURCE",
  indexRevision: "PRIVATE-INDEX",
  recipe: "memory-fixture-v1",
  cutoffUs: 15_001,
  latestMs: 11,
  inventory: digest,
  eligible: digest,
  issuedMs: 20,
  expiresMs: 90,
  limitMs: 50,
};

async function observe() {
  const root = realpathSync(process.cwd());
  const info = lstatSync(root);
  if (
    !process.send ||
    !basename(root).startsWith(prefix) ||
    dirname(root) !== realpathSync(tmpdir()) ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o777) !== 0o700
  )
    throw new Error("Private fixture required");

  const reader = fixtureReader({
    source: permit.source,
    indexRevision: permit.indexRevision,
    complete: true,
    rows: [
      {
        id: "a",
        scope: "project",
        projectId: permit.project,
        createdUs: 10_001,
        updatedUs: 11_100,
        content: "PRIVATE-BODY",
        index: null,
        supersededBy: null,
        accessCount: 0,
        lastAccessedUs: null,
      },
    ],
  });
  const ready = Promise.withResolvers<void>();
  process.once("message", (m) => {
    if (m === start) ready.resolve();
    else ready.reject(new Error("Unknown command"));
  });
  const evidence: { claim?: Awaited<ReturnType<StudyServices["claim"]>> } = {};
  const server = createStudyController(permit, {
    ...reader,
    now: () => 25,
    arm: () => () => undefined,
    authority: () => ({ caller: permit.owner, registered: permit }),
    claim: async (approved) => {
      process.send?.("ready");
      await ready.promise;
      evidence.claim = await consumeFixturePermit(root, approved);
      return evidence.claim;
    },
    async begin(binding, budget) {
      appendFileSync(journal, "B", { mode: 0o600 });
      const view = await reader.begin(binding, budget);
      return {
        ...view,
        async release() {
          const result = await view.release();
          if (result) appendFileSync(journal, "R");
          return result;
        },
      };
    },
  });
  const client = new Client({ name: "fixture", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(remote);
    await client.connect(local);
    const name = "memory.verify_study";
    const wire = (verdict: object) => ({
      content: [{ type: "text", text: JSON.stringify(verdict) }],
    });
    const denied = wire({ outcome: "inconclusive" });
    const rejected = await client.callTool({ name, arguments: { "PRIVATE-KEY": "PRIVATE-VALUE" } });
    if (!isDeepStrictEqual(rejected, denied)) throw new Error("Unexpected refusal");
    const result = await client.callTool({ name });
    if (
      evidence.claim === "claimed" &&
      isDeepStrictEqual(result, wire({ inventory_matches: true, eligible_matches: true }))
    ) {
      // Deliberately discard the reply instead of delivering it to the parent.
      appendFileSync(journal, "C");
    } else if (evidence.claim !== "used" || !isDeepStrictEqual(result, denied)) {
      throw new Error("Uncertain completion");
    }
  } finally {
    await client.close();
    await server.close();
  }
  process.disconnect?.();
}

async function silent(stream: ReadableStream<Uint8Array>) {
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

function contender(root: string) {
  const ready = Promise.withResolvers<boolean>();
  const child = Bun.spawn([process.execPath, import.meta.path, "--child"], {
    cwd: root,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { HOME: root, TMPDIR: realpathSync(tmpdir()) },
    timeout: timeoutMs,
    ipc(message) {
      ready.resolve(message === "ready");
    },
    onExit() {
      ready.resolve(false);
    },
  });
  const done = Promise.all([child.exited, silent(child.stdout), silent(child.stderr)]).then(
    ([code, out, err]) => code === 0 && !child.signalCode && out && err
  );
  return {
    ready: ready.promise,
    done,
    run: () => child.send(start),
    cancel: () => {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    },
  };
}

async function race(root: string, count: number) {
  await runContenders(count, () => contender(root));
  if (readFileSync(join(root, journal), "utf8") !== "BRC") {
    throw new Error("Expected one read, release and suppressed response");
  }
}

async function exercise() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const original = lstatSync(root);
  let owned = false;
  try {
    await race(root, 2);
    await race(root, 1);
  } finally {
    const after = lstatSync(root);
    owned = after.isDirectory() && after.dev === original.dev && after.ino === original.ino;
    if (owned) rmSync(root, { recursive: true });
  }
  if (!owned) throw new Error("Fixture identity changed");
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--child" && process.send) {
    await observe();
  } else if (args.length === 1 && args[0] === "--execute") {
    await exercise();
    console.log("One read across two contenders and a restart. Fixture removed.");
  } else {
    console.log(
      "Preview: create a private synthetic directory, run two contenders and a restart, then remove it."
    );
    console.log("Run bun scripts/verify-memory-study.ts --execute to exercise the fixture.");
  }
}

main().catch(() => {
  console.error("Synthetic comparison proof incomplete.");
  process.exitCode = 1;
  if (process.connected) process.disconnect?.();
});
