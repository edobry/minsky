#!/usr/bin/env bun
/**
 * Exercise the actual interprocess lock. Unit tests with an injected register cannot
 * show that separate CLI processes observe one release. No live register or chat.
 */
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const AREA = "example";
const OLD = "old";
const NEXT = "next";
const BY = "--by";
const EXECUTE = "--execute";
const ATTEMPTS = 10;

async function rehearse(home: string) {
  const file = join(home, "owners.json");
  const note = join(home, "release.md");
  const initial = JSON.stringify({
    [AREA]: { holder: OLD, app: "claude", phase: "active", since: "2026-01-01T00:00:00Z", log: [] },
  });
  writeFileSync(file, initial, { mode: 0o600 });
  writeFileSync(note, "Rehearsal only");
  const run = async (...args: string[]) => {
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", join(import.meta.dir, "owner.ts"), ...args],
      {
        env: { HOME: home, OWNERS_FILE: file },
        stdout: "pipe",
        stderr: "pipe",
      }
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  };

  const prepare = ["prepare", AREA, BY, OLD, "--to", NEXT, "--app", "codex"];
  const claim = ["claim", AREA, BY, NEXT, EXECUTE];
  const check = ["check", AREA, BY];
  assert.equal((await run(...prepare)).code, 0);
  assert.equal(readFileSync(file, "utf8"), initial);
  assert.equal((await run(...prepare, EXECUTE)).code, 0);
  assert.equal((await run(...claim)).code, 1);
  assert.equal((await run(...check, OLD)).code, 0);
  assert.equal((await run("release", AREA, BY, OLD, "--note", note, EXECUTE)).code, 0);
  const retired = await run(...check, OLD);
  assert.equal(retired.code, 1);
  assert.equal((await run("claim", AREA, BY, "other", EXECUTE)).code, 1);

  // Simulate a writer holding the lock while the register is being replaced.
  // Reading before acquiring would hit a missing file. Check the specific refusal,
  // not elapsed time. The contender must leave the writer's lock in place.
  const lock = `${file}.lock`;
  const saved = `${file}.saved`;
  mkdirSync(lock);
  renameSync(file, saved);
  const blocked = await run(...claim);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /Register locked/);
  renameSync(saved, file);
  rmdirSync(lock);

  const results = await Promise.all(Array.from({ length: ATTEMPTS }, () => run(...claim)));
  const winners = results.filter(({ code }) => code === 0).length;
  const refused = results.filter(({ code }) => code === 1);
  assert.equal(winners, 1);
  assert.equal(refused.length, ATTEMPTS - 1);
  for (const result of refused) assert.match(result.stderr, /not released/);
  assert.equal((await run(...check, OLD)).code, 1);
  assert.equal((await run(...check, NEXT)).code, 0);
  const state = JSON.parse(readFileSync(file, "utf8"))[AREA];
  assert.equal(state.phase, "active");
  assert.equal(state.holder, NEXT);
  assert.equal(state.log.length, 3);
  return {
    lockRefused: blocked.code,
    winners,
    refused: refused.length,
    retiredCheck: retired.code,
  };
}

const home = mkdtempSync(join(tmpdir(), "supervisor-rehearsal-"));
try {
  console.log(JSON.stringify(await rehearse(home)));
} finally {
  rmSync(home, { recursive: true, force: true });
}
