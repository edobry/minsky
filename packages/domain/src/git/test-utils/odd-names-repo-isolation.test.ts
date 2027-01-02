/* eslint-disable custom/no-real-fs-in-tests -- real git repositories in temporary folders: only a real Git child shows inherited config and index paths (mt#6767) */
/**
 * Shared real-Git fixtures must not inherit process-startup Git overrides (mt#6767).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "../../../../..");
const HELPER = join(import.meta.dir, "odd-names-repo.ts");
const PRELOAD = join(REPO_ROOT, "tests/setup.ts");
const roots: string[] = [];

function makeTemp(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function runIsolated(
  script: string,
  env: Record<string, string>
): { status: number | null; stdout: string; stderr: string } {
  const result = Bun.spawnSync(["bun", "--preload", PRELOAD, script], {
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  return {
    status: result.exitCode,
    stdout: String(result.stdout),
    stderr: String(result.stderr),
  };
}

describe("odd-names-repo Git isolation (mt#6767)", () => {
  it("does not read a startup Git config marker after the test clears it", () => {
    const root = makeTemp("mt6767-at1-");
    const configPath = join(root, "startup.gitconfig");
    const resultPath = join(root, "result.json");
    const script = join(root, "at1.ts");
    writeFileSync(configPath, "[fixture]\n\torigin = startup-marker\n");
    writeFileSync(
      script,
      `import { writeFileSync } from "node:fs";
import { git, identify, makeRoot } from ${JSON.stringify(HELPER)};
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
const repo = makeRoot();
git(repo, "init");
identify(repo);
let leaked = "";
try {
  leaked = git(repo, "config", "--get", "fixture.origin");
} catch {
  leaked = "";
}
const email = git(repo, "config", "--local", "--get", "user.email");
writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ leaked, email, repo }));
`
    );

    const ran = runIsolated(script, { GIT_CONFIG_GLOBAL: configPath });
    expect(ran.status).toBe(0);
    const parsed = JSON.parse(readFileSync(resultPath, "utf8")) as {
      leaked: string;
      email: string;
      repo: string;
    };
    expect(parsed.leaked).toBe("");
    expect(parsed.email).toBe("test@example.com");
    rmSync(parsed.repo, { recursive: true, force: true });
  });

  it("keeps inherited index, git dir and URL rewrite off sentinel paths", () => {
    const root = makeTemp("mt6767-at2-");
    const sentinel = join(root, "sentinel");
    const fixture = join(root, "fixture");
    mkdirSync(sentinel);
    mkdirSync(fixture);
    const sentinelIndex = join(sentinel, "index");
    const sentinelGit = join(sentinel, "git-dir");
    const rewriteConfig = join(root, "rewrite.gitconfig");
    const resultPath = join(root, "result.json");
    const script = join(root, "at2.ts");
    mkdirSync(sentinelGit);
    writeFileSync(sentinelIndex, "sentinel-index\n");
    writeFileSync(
      rewriteConfig,
      `[url "${sentinel}/hijacked.git"]\n\tinsteadOf = ${fixture}/origin.git\n`
    );
    writeFileSync(
      script,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, makeRepoWithOrigin } from ${JSON.stringify(HELPER)};
const fixture = ${JSON.stringify(fixture)};
const sentinelIndex = ${JSON.stringify(sentinelIndex)};
const sentinelGit = ${JSON.stringify(sentinelGit)};
const beforeIndex = readFileSync(sentinelIndex, "utf8");
const { repo, origin } = makeRepoWithOrigin(fixture);
git(repo, "commit", "--allow-empty", "-m", "second");
git(repo, "push", "origin", "main");
const remote = git(repo, "remote", "get-url", "origin");
const ownIndex = join(repo, ".git", "index");
process.env.GIT_INDEX_FILE = ownIndex;
git(repo, "add", "-A");
writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({
  remote,
  origin,
  indexUnchanged: readFileSync(sentinelIndex, "utf8") === beforeIndex,
  sentinelGitEmpty: !existsSync(join(sentinelGit, "HEAD")),
  ownIndexUsed: existsSync(ownIndex),
}));
`
    );

    const ran = runIsolated(script, {
      GIT_INDEX_FILE: sentinelIndex,
      GIT_DIR: sentinelGit,
      GIT_CONFIG_GLOBAL: rewriteConfig,
    });
    expect(ran.status).toBe(0);
    const parsed = JSON.parse(readFileSync(resultPath, "utf8")) as {
      remote: string;
      origin: string;
      indexUnchanged: boolean;
      sentinelGitEmpty: boolean;
      ownIndexUsed: boolean;
    };
    expect(parsed.indexUnchanged).toBe(true);
    expect(parsed.sentinelGitEmpty).toBe(true);
    expect(parsed.remote).toBe(parsed.origin);
    expect(parsed.ownIndexUsed).toBe(true);
    expect(existsSync(join(sentinel, "hijacked.git"))).toBe(false);
  });
});
