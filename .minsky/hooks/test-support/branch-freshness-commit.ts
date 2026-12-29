// Use the hook suite's normal test bootstrap, just as session-commit-freshness.test.ts does.
// Only the workspace registry is fake. The commit, push checks and receiving repo are real.
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FakeSessionProvider } from "../../../packages/domain/src/session/fake-session-provider";
import {
  FreshnessCasError,
  sessionCommit,
} from "../../../packages/domain/src/session/session-commands";

const SESSION_ID = "workspace-under-test";
export const FILE_ONLY = {
  GIT_ALLOW_PROTOCOL: "file",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

/** Never inherit the caller's git directory or index. Restore each variable on every exit. */
async function withFixtureGit<T>(action: () => Promise<T>): Promise<T> {
  const keys = new Set([
    ...Object.keys(process.env).filter((name) => name.startsWith("GIT_")),
    ...Object.keys(FILE_ONLY),
    "MINSKY_SKIP_FRESHNESS",
  ]);
  const original = new Map(Array.from(keys, (key) => [key, process.env[key]] as const));
  try {
    for (const key of keys) delete process.env[key];
    Object.assign(process.env, FILE_ONLY);
    return await action();
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export async function commitInFixture(root: string, dir: string, message: string) {
  if (
    !root.startsWith(join(tmpdir(), "minsky-fresh-publish-")) ||
    dir !== join(root, "sessions", SESSION_ID)
  ) {
    throw new Error("Expected the branch freshness fixture");
  }
  const origin = join(root, "origin.git");
  const provider = new FakeSessionProvider({
    initialSessions: [
      {
        sessionId: SESSION_ID,
        repoName: "branch-freshness-test",
        repoUrl: origin,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    sessionWorkdir: dir,
  });
  return withFixtureGit(async () => {
    const destination = Bun.spawnSync(["git", "remote", "get-url", "--push", "--all", "origin"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    });
    if (destination.exitCode !== 0 || destination.stdout.toString().trim() !== origin) {
      throw new Error("Expected the isolated receiver");
    }
    try {
      const result = await sessionCommit({ session: SESSION_ID, all: true, message }, provider);
      return {
        commitHash: result.commitHash,
        pushed: result.pushed,
        unconfirmed: result.pushUnconfirmed === true,
      };
    } catch (error) {
      if (!(error instanceof FreshnessCasError)) throw error;
      return { refused: true };
    }
  });
}
