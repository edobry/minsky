/**
 * Real throwaway repositories for names that a shell reads as syntax (mt#6348).
 *
 * The helpers start git with an argument list, so the fixtures themselves never
 * depend on the quoting that the tests are about.
 */
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

/** A branch, folder or remote name that breaks a shell command unless quoted. */
export const ODD = "fix(a)&b";

const GIT_PATH_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

const GIT_CONFIG_PATH_KEYS = ["GIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"] as const;

export function makeRoot(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "mt6348-")));
}

function pathIsInside(cwd: string, value: string): boolean {
  const resolved = safeRealpath(isAbsolute(value) ? value : resolve(cwd, value));
  const root = safeRealpath(cwd);
  return resolved === root || resolved.startsWith(`${root}${sep}`);
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // intentional-swallow: a missing sentinel path is outside the fixture until it exists
    return resolve(path);
  }
}

/** Current process env, minus Git overrides that would leave this fixture cwd. */
export function fixtureGitEnv(cwd: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  for (const key of GIT_PATH_KEYS) {
    const value = env[key];
    if (!value) continue;
    const parts = value.split(":").filter((part) => part.length > 0);
    if (parts.some((part) => !pathIsInside(cwd, part))) delete env[key];
  }
  for (const key of GIT_CONFIG_PATH_KEYS) {
    const value = env[key];
    if (!value || value === "/dev/null") continue;
    if (!pathIsInside(cwd, value)) env[key] = "/dev/null";
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

export function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: fixtureGitEnv(cwd),
    timeout: 30_000,
  });
  if (!result.success) throw new Error(`git ${args.join(" ")}: ${String(result.stderr)}`);
  return String(result.stdout).trim();
}

/** Set what a commit needs, whatever the machine's own git settings say. */
export function identify(repo: string): void {
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "commit.gpgsign", "false");
}

export function commitFile(repo: string, file: string, content: string, message: string): void {
  writeFileSync(join(repo, file), content);
  git(repo, "add", "-A");
  git(repo, "commit", "-m", message);
}

/** A bare `origin` and a clone of it, with one commit on `main` in both. */
export function makeRepoWithOrigin(
  root: string,
  repo: string = join(root, "repo")
): { repo: string; origin: string } {
  const origin = join(root, "origin.git");
  git(root, "init", "--bare", "-b", "main", origin);
  git(root, "clone", origin, repo);
  identify(repo);
  git(repo, "checkout", "-B", "main");
  commitFile(repo, "tracked.txt", "committed\n", "initial");
  git(repo, "push", "-u", "origin", "main");
  return { repo, origin };
}
