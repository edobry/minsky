/**
 * The launcher's stdout belongs to the command it starts, also when it rebuilds itself first.
 *
 * Runs a copy of `scripts/cli-entry.ts` in a throw-away checkout with a tiny `src/cli.ts`, so
 * the real `bun build` runs and nothing touches the installed command.
 */

/* eslint-disable custom/no-real-fs-in-tests -- the subject is what a real launcher process and a
   real build write to the real stdout, which needs a checkout on disk */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Prints one JSON object and leaves with the exit code it was given. */
const FIXTURE_CLI = `process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
process.exitCode = Number(process.argv[2] ?? 0);
`;

let root: string;

function write(path: string, content: string): void {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), content);
}

function isolatedEnv(pathPrefix?: string): Record<string, string> {
  const path = process.env["PATH"] ?? "";
  return {
    PATH: pathPrefix ? `${pathPrefix}:${path}` : path,
    HOME: join(root, "home"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    BUN_OPTIONS: "--no-env-file",
  };
}

function git(...args: string[]): void {
  const identity = ["-c", "user.name=test", "-c", "user.email=test@example.invalid"];
  const result = Bun.spawnSync(["git", ...identity, ...args], { cwd: root, env: isolatedEnv() });
  expect(result.exitCode).toBe(0);
}

function launch(exitCode = 0, pathPrefix?: string) {
  const result = Bun.spawnSync(
    [process.execPath, join(root, "scripts/cli-entry.ts"), String(exitCode)],
    { cwd: root, env: isolatedEnv(pathPrefix), stdout: "pipe", stderr: "pipe" }
  );
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "minsky-launcher-stdout-"));
  mkdirSync(join(root, "home"));
  mkdirSync(join(root, "scripts"));
  copyFileSync(
    join(import.meta.dir, "../../scripts/cli-entry.ts"),
    join(root, "scripts/cli-entry.ts")
  );
  write("src/cli.ts", FIXTURE_CLI);
  // The launcher imports the polyfill by name. Without a local one Bun would try to install it.
  write("node_modules/reflect-metadata/package.json", `{"name":"reflect-metadata"}`);
  write("node_modules/reflect-metadata/index.js", "");
  git("init", "--quiet");
  git("add", "src", "scripts");
  git("commit", "--quiet", "-m", "fixture");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("cli-entry stdout during a self-rebuild", () => {
  test("a stale bundle is rebuilt with the build messages on stderr", () => {
    const stale = launch();

    expect(JSON.parse(stale.stdout)).toEqual({ ok: true });
    expect(stale.stderr).toContain("Bundled");
    expect(stale.exitCode).toBe(0);
  });

  test("a fresh stamp builds nothing and keeps the command's exit code", () => {
    launch();
    const fresh = launch(3);

    expect(JSON.parse(fresh.stdout)).toEqual({ ok: true });
    expect(fresh.stderr).not.toContain("Bundled");
    expect(fresh.exitCode).toBe(3);
  });

  test("a failed build reports on stderr and the source still answers", () => {
    write("fake-bin/bun", "#!/bin/sh\necho build-said-out\necho build-said-err >&2\nexit 1\n");
    chmodSync(join(root, "fake-bin/bun"), 0o755);

    const failed = launch(3, join(root, "fake-bin"));

    expect(JSON.parse(failed.stdout)).toEqual({ ok: true });
    expect(failed.stderr).toContain("build-said-out");
    expect(failed.stderr).toContain("build-said-err");
    expect(failed.stderr).toContain("bundle build failed");
    expect(failed.exitCode).toBe(3);
  });
});
/* eslint-enable custom/no-real-fs-in-tests */
