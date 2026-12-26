/* eslint-disable custom/no-real-fs-in-tests -- the subject is which real folders a finished test
   run leaves on disk, and whether the real runners notice them */
/**
 * Each case starts a real runner over a small suite that loads the real `tests/setup.ts`, with a
 * temp folder of its own, so that what the suite leaves is removed with it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { relatedTestEnv } from "../run-related-tests";
import { mergeChildEnv } from "../spawn-with-watchdog";
import { findLeftovers, judgeLeftovers, MAY_LEAVE } from "./temp-leftovers";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const E2E_TIMEOUT_MS = 60_000;
const LEAK = "left-by-the-fixture-";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "leftovers-")));
  roots.push(root);
  return root;
}

// The leftover check measures logical size. Keep a real 1 MiB file without writing
// 1 MiB of filler each time, including when the late child recreates it.
const MEGABYTE_FILE = `
import { closeSync, ftruncateSync, openSync } from "node:fs";
function makeMegabyte(path) {
  const fd = openSync(path, "wx");
  try {
    ftruncateSync(fd, 1024 * 1024);
  } finally {
    closeSync(fd);
  }
}
`;

const IMPORTS = `
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
`;

/** Makes a folder of 1 MB and, unless told to remove it, leaves it. */
const megabyte = (after = "") => `${IMPORTS}${MEGABYTE_FILE}
test("makes a folder of 1 MB", () => {
  const folder = mkdtempSync(join(tmpdir(), "${LEAK}"));
  makeMegabyte(join(folder, "data"));
  ${after}
});
`;
const LEAVES = megabyte();
const REMOVES = megabyte("rmSync(folder, { recursive: true });");
const FAILS = `${IMPORTS}
test("fails", () => { expect(1).toBe(2); });
`;

/** The four runners, each with a path that belongs to its suite. */
type Runner = [script: string, testFile: string, env: Record<string, string>];
const COMPONENTS: Runner = ["run-tests-components.ts", "src/cockpit/web/case.test.tsx", {}];
// Both folder runners use runFolderSuite. Use hooks for runner-independent checks
// so they load the real test setup without also booting a browser environment.
const HOOKS: Runner = ["run-tests-hooks.ts", ".minsky/hooks/case.test.ts", {}];
const GATE: Runner = ["run-tests-gated.ts", "src/case.test.ts", { MINSKY_PREPUSH_FULL_SUITE: "1" }];
const RUNNERS: Runner[] = [
  COMPONENTS,
  HOOKS,
  GATE,
  ["run-tests-main-sharded.ts", "src/case.test.ts", {}],
];

/** Runs `script` in a new folder that holds `source` as its only test. */
async function run(
  [script, testFile, env]: Runner,
  source: string,
  tmp?: string
): Promise<{ exitCode: number; stderr: string; tmp: string }> {
  const root = makeRoot();
  const cwd = join(root, "suite");
  const temp = tmp ?? join(root, "tmp");
  mkdirSync(temp, { recursive: true });
  const files: Record<string, string> = {
    "tests/setup.ts": `import ${JSON.stringify(join(REPO_ROOT, "tests/setup.ts"))};\n`,
    [testFile]: source,
  };
  if (script === COMPONENTS[0]) {
    const domSetup = "tests/dom-setup.ts";
    files[domSetup] = `import ${JSON.stringify(join(REPO_ROOT, domSetup))};\n`;
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  // The gated runner starts this one by a path relative to its working directory.
  if (script === GATE[0]) {
    const main = "scripts/run-tests-main.ts";
    mkdirSync(join(cwd, "scripts"));
    symlinkSync(join(REPO_ROOT, main), join(cwd, main));
  }

  const proc = Bun.spawn(["bun", join(REPO_ROOT, "scripts", script)], {
    cwd,
    env: mergeChildEnv(process.env, { ...relatedTestEnv(), ...env, TMPDIR: temp }),
    stdout: "ignore",
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stderr, tmp: temp };
}

test(
  "the gate reports the test failure before a corrupt ledger and removes its working folder",
  async () => {
    const source = `${IMPORTS}
import { enableSynchronousStdout } from ${JSON.stringify(join(REPO_ROOT, "packages/shared/src/stdout-sync.ts"))};
test("fails with unreadable ledger", () => {
  // The fixture itself must deliver the complete payload to the gate.
  enableSynchronousStdout();
  const ledger = process.env.MINSKY_TEST_TEMP_LEDGER;
  if (!ledger?.startsWith(join(tmpdir(), "test-temp-ledger-"))) throw new Error("not our ledger");
  writeFileSync(ledger, "invalid");
  // Larger than the pipe buffer. The gate forwards this immediately before its own verdict.
  process.stderr.write("x".repeat(2 * 1024 * 1024) + "END_OF_TEST_OUTPUT\\n");
  expect(1).toBe(2);
});
`;
    const { exitCode, stderr, tmp } = await run(GATE, source);
    expect(exitCode).toBe(1);
    const lastOutput = stderr.lastIndexOf("END_OF_TEST_OUTPUT");
    const payload = `${"x".repeat(2 * 1024 * 1024)}END_OF_TEST_OUTPUT`;
    expect(stderr.includes(payload)).toBe(true);
    const failure = stderr.lastIndexOf("main suite FAILED");
    expect(lastOutput).toBeGreaterThanOrEqual(0);
    expect(failure).toBeGreaterThan(lastOutput);
    expect(stderr.lastIndexOf("Leftover check failed")).toBeGreaterThan(failure);
    expect(readdirSync(tmp)).toEqual([]);
  },
  E2E_TIMEOUT_MS
);

describe.each(RUNNERS)("%s", (...runner) => {
  test(
    "fails a run that leaves a folder of 1 MB, and names the folder, its size and the test file",
    async () => {
      const { exitCode, stderr, tmp } = await run(runner, LEAVES);
      const [folder = "none", ...others] = readdirSync(tmp);
      expect(folder).toStartWith(LEAK);
      expect(stderr.trimEnd()).toEndWith("Tests passed, but leftover folders exceeded the limit.");
      expect(others).toEqual([]);
      expect(stderr).toContain("::error::This run left 1 folder(s) with 1024 KB");
      expect(stderr).toMatch(new RegExp(`1024 KB  \\S+/${folder}  \\(made while ${runner[1]} ran`));
      expect(exitCode).toBe(1);
    },
    E2E_TIMEOUT_MS
  );

  test(
    "passes the same run when the test removes the folder",
    async () => {
      const { exitCode, stderr, tmp } = await run(runner, REMOVES);
      expect(stderr).not.toContain("This run left");
      expect(readdirSync(tmp)).toEqual([]);
      expect(exitCode).toBe(0);
    },
    E2E_TIMEOUT_MS
  );

  test(
    "keeps the exit code of a failing test",
    async () => {
      const { exitCode, stderr } = await run(runner, FAILS);
      expect(stderr).not.toContain("This run left");
      expect(exitCode).toBe(1);
    },
    E2E_TIMEOUT_MS
  );
});

test(
  "a run does not count what another run left in the same temp folder meanwhile",
  async () => {
    const shared = makeRoot();
    const signals = makeRoot();
    const started = JSON.stringify(join(signals, "started"));
    const left = JSON.stringify(join(signals, "left"));
    const until = (path: string) => `while (!existsSync(${path})) await Bun.sleep(5);`;
    // The clean run is under way before the folder is made, and ends after it was made.
    const clean = `${IMPORTS}
test("waits", async () => { writeFileSync(${started}, ""); ${until(left)} });
`;
    const leaking = `${IMPORTS}${MEGABYTE_FILE}
test("leaves", async () => {
  ${until(started)}
  const folder = mkdtempSync(join(tmpdir(), "${LEAK}"));
  makeMegabyte(join(folder, "data"));
  writeFileSync(${left}, "");
});
`;
    const [quiet, loud] = await Promise.all([
      run(HOOKS, clean, shared),
      run(HOOKS, leaking, shared),
    ]);
    expect(quiet.stderr).not.toContain("This run left");
    expect(quiet.exitCode).toBe(0);
    expect(loud.stderr).toContain("This run left 1 folder(s) with 1024 KB");
    expect(loud.exitCode).toBe(1);
  },
  E2E_TIMEOUT_MS
);

test(
  "sees a folder however the test imported mkdtemp",
  async () => {
    const source = `${MEGABYTE_FILE}
import { test } from "bun:test";
import { mkdtempSync } from "fs";
import * as all from "node:fs";
import fs from "node:fs";
import { mkdtemp } from "fs/promises";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
test("leaves five", async () => {
  const prefix = tmpdir() + "/${LEAK}";
  const made = [
    mkdtempSync(prefix), all.mkdtempSync(prefix), fs.mkdtempSync(prefix),
    await mkdtemp(prefix), await promisify(fs.mkdtemp)(prefix),
  ];
  makeMegabyte(made[0] + "/data");
});
`;
    const { stderr } = await run(HOOKS, source);
    expect(stderr).toContain("This run left 5 folder(s)");
  },
  E2E_TIMEOUT_MS
);

test(
  "sees a folder that a child made again after the test removed it",
  async () => {
    const lateChild = `${MEGABYTE_FILE}
      const { mkdirSync } = require("node:fs");
      mkdirSync(process.env.HOME + "/cache", { recursive: true });
      makeMegabyte(process.env.HOME + "/cache/data");
    `;
    const after = `
  rmSync(folder, { recursive: true });
  const child = [process.execPath, "-e", ${JSON.stringify(lateChild)}];
  expect(Bun.spawnSync(child, { env: { HOME: folder } }).exitCode).toBe(0);
`;
    const { exitCode, stderr } = await run(HOOKS, megabyte(after));
    expect(stderr).toContain("This run left 1 folder(s) with 1024 KB");
    expect(exitCode).toBe(1);
  },
  E2E_TIMEOUT_MS
);

describe("the limit", () => {
  const folders = (count: number, bytes: number) =>
    Array.from({ length: count }, (_, i) => ({
      path: `/tmp/f-${i}`,
      bytes,
      madeIn: "/r/a.test.ts",
    }));

  test.each([
    ["nothing", 0, 0, true],
    ["the full size", 1, MAY_LEAVE.bytes, true],
    ["one byte more", 1, MAY_LEAVE.bytes + 1, false],
    ["the full number of folders", MAY_LEAVE.folders, 0, true],
    ["one folder more", MAY_LEAVE.folders + 1, 0, false],
  ])("%s", (_what, count, bytes, ok) => {
    expect(judgeLeftovers(folders(count, bytes)).ok).toBe(ok);
  });

  test("identifies mkdtemp folders without claiming all are under the system temp path", () => {
    const { text } = judgeLeftovers([{ path: "/repo/tmp-example", bytes: 1, madeIn: "a.test.ts" }]);
    expect(text).toContain("/repo/tmp-example");
    expect(text).not.toContain("in the temp folder");
  });

  test("names at most ten folders and counts the rest", () => {
    const { text } = judgeLeftovers(folders(12, 1), "/r");
    expect(text.match(/\/tmp\/f-/g)).toHaveLength(10);
    expect(text).toContain("and 2 more");
    expect(text).toContain("(made while a.test.ts ran)");
  });
});

test("a noted folder inside another one that was left counts once", () => {
  const outer = makeRoot();
  const inner = join(outer, "inner");
  mkdirSync(inner);
  writeFileSync(join(inner, "data"), "12345");
  const gone = join(outer, "gone");
  const ledger = [outer, inner, gone].map((path) => JSON.stringify([path, "a.test.ts"]));
  expect(findLeftovers(`${ledger.join("\n")}\n`)).toEqual([
    { path: outer, bytes: 5, madeIn: "a.test.ts" },
  ]);
  expect(existsSync(inner)).toBe(true);
});
