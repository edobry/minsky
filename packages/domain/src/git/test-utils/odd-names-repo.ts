/**
 * Real throwaway repositories for names that a shell reads as syntax (mt#6348).
 *
 * The helpers start git with an argument list, so the fixtures themselves never
 * depend on the quoting that the tests are about.
 */
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A branch, folder or remote name that breaks a shell command unless quoted. */
export const ODD = "fix(a)&b";

export function makeRoot(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "mt6348-")));
}

export function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd });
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
