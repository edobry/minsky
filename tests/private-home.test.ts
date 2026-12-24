/**
 * `privateHomeEnvironment`: a child that gets a home folder of its own leaves nothing in it.
 *
 * The second half runs a real `bun` child, because what it guards is Bun's own behaviour: a
 * transpiler cache written under `HOME`.
 */
/* eslint-disable custom/no-real-fs-in-tests -- a real child process needs a real home folder and a real script */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  privateHomeEnvironment,
  TRANSPILER_CACHE_OFF,
  TRANSPILER_CACHE_VARIABLE,
} from "./private-home";

describe("privateHomeEnvironment", () => {
  test("holds the home, the cache setting and what the caller adds, and nothing else", () => {
    expect(privateHomeEnvironment("/a/home", { PATH: "/usr/bin", GONE: undefined })).toEqual({
      PATH: "/usr/bin",
      HOME: "/a/home",
      [TRANSPILER_CACHE_VARIABLE]: TRANSPILER_CACHE_OFF,
    });
  });

  test("the caller cannot move the home or take the cache setting away", () => {
    const env = privateHomeEnvironment("/a/home", {
      HOME: "/another",
      [TRANSPILER_CACHE_VARIABLE]: undefined,
    });
    expect(env.HOME).toBe("/a/home");
    expect(env[TRANSPILER_CACHE_VARIABLE]).toBe(TRANSPILER_CACHE_OFF);
  });

  test("the caller can point the cache at a folder of its own", () => {
    const env = privateHomeEnvironment("/a/home", { [TRANSPILER_CACHE_VARIABLE]: "/a/cache" });
    expect(env[TRANSPILER_CACHE_VARIABLE]).toBe("/a/cache");
  });
});

describe("a bun child with a home of its own", () => {
  let root: string;
  let script: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "private-home-"));
    // Bun caches only sources above about 50 KB. This one has 120 KB.
    script = join(root, "large.ts");
    writeFileSync(script, `export const filler = [\n${"  1234,\n".repeat(15_000)}];\n`);
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function runIn(folder: string, own: Record<string, string> = {}) {
    const home = join(root, folder);
    mkdirSync(home);
    const child = Bun.spawnSync([process.execPath, script], {
      cwd: root,
      env: privateHomeEnvironment(home, { PATH: process.env.PATH, ...own }),
      stdout: "pipe",
      stderr: "pipe",
    });
    return { home, exitCode: child.exitCode, stderr: child.stderr.toString() };
  }

  test("leaves the home empty", () => {
    const { home, exitCode, stderr } = runIn("home-off");
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(readdirSync(home)).toEqual([]);
  });

  // Without this, the test above would also pass for a script that Bun never caches.
  test("the same child does fill a cache folder that it is given", () => {
    const cache = join(root, "cache");
    const { home, exitCode } = runIn("home-with-cache", { [TRANSPILER_CACHE_VARIABLE]: cache });
    expect(exitCode).toBe(0);
    expect(readdirSync(cache).length).toBeGreaterThan(0);
    expect(readdirSync(home)).toEqual([]);
  });
});
