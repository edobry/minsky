// Use the hook suite's normal test bootstrap, just as session-commit-freshness.test.ts does.
// Only the workspace registry is fake. The commit, push checks and receiving repo are real.
import { verifyIntegration } from "../branch-freshness-integration";
import { execWithPath } from "../types";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FakeSessionProvider } from "../../../packages/domain/src/session/fake-session-provider";
import {
  FreshnessCasError,
  sessionCommit,
} from "../../../packages/domain/src/session/session-commands";

const SESSION_ID = "workspace-under-test";
const FILE_ONLY = {
  GIT_ALLOW_PROTOCOL: "file",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

/** The caller's environment without git's own variables, which a commit hook sets. */
function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("GIT_")) env[name] = value;
  }
  delete env["MINSKY_SKIP_FRESHNESS"];
  return { ...env, ...FILE_ONLY };
}

export async function invokeFreshnessHook(
  root: string,
  tool: string,
  options: Record<string, unknown> = {},
  projectDir = join(import.meta.dir, "../../..")
) {
  const stdin = JSON.stringify({
    session_id: "chat",
    cwd: root,
    tool_name: tool,
    tool_input: { sessionId: SESSION_ID, ...options },
  });
  const hook = join(import.meta.dir, "..", "check-branch-fresh.ts");
  const run = Bun.spawn([process.execPath, hook], {
    timeout: 30_000,
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...cleanEnv(),
      MINSKY_STATE_DIR: root,
      CLAUDE_PROJECT_DIR: projectDir,
    },
  });
  const [exitCode, stdout] = await Promise.all([
    run.exited,
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
  ]);
  const output = stdout ? JSON.parse(stdout).hookSpecificOutput : {};
  const result: { decision?: string; text: string } = {
    decision: output.permissionDecision,
    text: output.permissionDecisionReason ?? output.additionalContext ?? "",
  };
  return { exitCode, result };
}

export function gitIn(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", ...args], {
    cwd,
    timeout: 30_000,
    env: cleanEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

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

/** Run the real read-only proof and change one file after its initial snapshot. */
export async function proofWithChange(
  dir: string,
  branch: string,
  file: string,
  change: () => void
) {
  let changed = false;
  let recorded = false;
  const proof = await withFixtureGit(async () =>
    verifyIntegration(
      {
        repoDir: dir,
        result: {
          currentBranch: branch,
          branchRef: `origin/${branch}`,
          mainRef: "origin/main",
          comparisonRan: true,
          blocked: true,
          aheadCount: 1,
          aheadSubjects: [],
          reason: "shared",
          overlap: { overlaps: true, sharedFiles: [file] },
        },
        refreshed: true,
        checkedPush: true,
        deadline: Number.MAX_SAFE_INTEGER,
        gitTimeout: 5000,
        fetchTimeout: 5000,
        remember: () => {
          recorded = true;
          return true;
        },
      },
      (cmd, options) => {
        if (!changed && cmd.includes("merge-base")) {
          change();
          changed = true;
        }
        return execWithPath(cmd, options);
      }
    )
  );
  return { changed, recorded, verified: proof.verified };
}
