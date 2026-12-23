/**
 * The canary CLI removes every temp folder it and its canaries create (mt#5853).
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is which real folders the finished
   CLI process leaves on disk; a fake fs cannot show that */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

const entries = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);

test("a full canary run leaves no folder in the temp folder or in HOME", async () => {
  root = mkdtempSync(join(tmpdir(), "canary-cli-cleanup-"));
  const tmp = join(root, "tmp");
  const home = join(root, "home");
  mkdirSync(tmp);

  const proc = Bun.spawn(
    ["bun", join(import.meta.dir, "run-guard-canaries.ts"), "--no-persist", "--json"],
    {
      cwd: join(import.meta.dir, ".."),
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: tmp },
      stdout: "pipe",
      stderr: "pipe",
    }
  );
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);

  // The canaries that make folders really ran, so an empty result below means they were removed.
  const report = JSON.parse(stdout) as { results: { guardName: string; passed?: boolean }[] };
  const passed = report.results.filter((r) => r.passed).map((r) => r.guardName);
  expect(passed).toContain("mcp-daemon-staleness-detector");
  expect(exitCode).toBe(0);
  expect(entries(tmp).filter((name) => /^mt\d+-/.test(name))).toEqual([]);
  // One folder per run each, before the runner sandboxed the state dir and cleaned up baselines.
  expect(entries(join(home, ".local", "state", "minsky", "projects"))).toEqual([]);
  expect(entries(join(home, ".claude", "skill-staleness"))).toEqual([]);
}, 60_000);
