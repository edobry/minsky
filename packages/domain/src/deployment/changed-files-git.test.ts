/* eslint-disable custom/no-real-fs-in-tests -- test infrastructure: the subject is what real git prints for a rename and for a path it would quote; a stubbed stdout is exactly what could not show either */
/**
 * `createChangedFilesReader` against a real repository (mt#5483): a moved file
 * reports both paths, and a path git would quote arrives verbatim.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChangedFilesReader, type GitRunner } from "./commit-containment";
import { assessCheckoutStaleness } from "./checkout-staleness";

const SERVICE = "minsky-mcp";
const INSIDE = "src/mcp/moved-source.ts";
const OUTSIDE = "docs/moved-source.md";
const UNICODE = "src/mcp/naïve-名前.ts";

let dir = "";

/** Environment with git's own variables removed, so a hook-run test cannot reach the host repository. */
function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("GIT_")) env[key] = value;
  }
  return env;
}

function git(args: string[]): string {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: dir, env: cleanEnv(), stdout: "pipe", stderr: "pipe", timeout: 10_000 }
  );
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

const run: GitRunner = async (args) => {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: dir,
    env: cleanEnv(),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};

function commitAll(message: string): string {
  git(["add", "-A"]);
  git(["commit", "-q", "-m", message]);
  return git(["rev-parse", "HEAD"]).trim();
}

let base = "";
let moved = "";
let renamedUnicode = "";

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "changed-files-git-"));
  git(["init", "-q"]);
  await mkdir(join(dir, "src/mcp"), { recursive: true });
  await mkdir(join(dir, "docs"), { recursive: true });
  // Long enough, and unchanged by the move, that rename detection would pair the two paths.
  await writeFile(join(dir, INSIDE), `${"export const line = 1;\n".repeat(40)}`);
  base = commitAll("base");

  git(["mv", INSIDE, OUTSIDE]);
  moved = commitAll("move a file out of the deploy surface");

  await writeFile(join(dir, UNICODE), "export const named = true;\n");
  renamedUnicode = commitAll("add a file git would quote");
});

afterAll(async () => {
  if (dir !== "") await rm(dir, { recursive: true, force: true });
});

describe("createChangedFilesReader against real git", () => {
  test("a file moved out of the deploy surface reports the path it left", async () => {
    const files = await createChangedFilesReader(run)(base, moved);
    expect(files).not.toBeNull();
    expect([...(files ?? [])].sort()).toEqual([OUTSIDE, INSIDE].sort());
  });

  test("so the service whose surface lost the file reads as behind", async () => {
    const result = await assessCheckoutStaleness({
      service: SERVICE,
      runningCommit: base,
      checkoutHead: moved,
      contains: async () => false,
      changedFiles: createChangedFilesReader(run),
    });
    expect(result).toEqual({ state: "behind", files: [INSIDE] });
  });

  test("a path git would quote arrives verbatim", async () => {
    const files = await createChangedFilesReader(run)(moved, renamedUnicode);
    expect(files).toEqual([UNICODE]);
  });
});
