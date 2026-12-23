/* eslint-disable custom/no-real-fs-in-tests -- the command line is started as a process, with an
   empty temporary folder as its home and as the state folder it reads. */
/**
 * The exit code of the real command line. It used to end with 0 whatever a command had set, so a
 * command could not tell its ends apart. A command that sets none still ends with 0, and one that
 * throws still ends with 1.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dir, "cli.ts");
const home = mkdtempSync(join(tmpdir(), "cli-exit-code-"));
const state = join(home, "state");
mkdirSync(state);
afterAll(() => rmSync(home, { recursive: true, force: true }));

function run(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", CLI, ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: home },
    stdout: "pipe",
    stderr: "ignore",
    timeout: 60_000,
  });
  return { code: result.exitCode, stdout: result.stdout.toString() };
}

describe("the command line ends with the exit code a command set", () => {
  test("a command that sets one: a wait that cannot tell ends with 4", () => {
    const { code, stdout } = run("observability", "capacity", "wait", "--state-dir", state);
    expect(stdout.split("\n")[0]).toBe("jobs-not-running");
    expect(code).toBe(4);
    expect(readdirSync(state)).toEqual([]);
  }, 60_000);

  test("a command that sets none ends with 0", () => {
    const { code, stdout } = run("observability", "capacity", "plans");
    expect(stdout).not.toBe("");
    expect(code).toBe(0);
  }, 60_000);

  test("a command that throws ends with 1", () => {
    const { code, stdout } = run("observability", "capacity", "wait", "--max-minutes", "0");
    expect(stdout).not.toContain("jobs-not-running");
    expect(code).toBe(1);
  }, 60_000);
});
