/* eslint-disable custom/no-real-fs-in-tests -- real git repositories in temporary folders: a fake git service that accepts any text cannot show that the unsaved-changes check runs git (mt#6040) */
/**
 * `session cleanup` must not delete a workspace that holds unsaved work, or one
 * it could not check (mt#6040).
 *
 * `getSessionsDir()` resolves through `XDG_STATE_HOME`, which each test points
 * at its own temporary folder. No workspace of this machine is touched.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitService } from "@minsky/domain/git";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { SessionStatus, type SessionRecord } from "@minsky/domain/session/types";
import { getSessionsDir } from "@minsky/shared/paths";
import { createSessionCleanupCommand } from "./cleanup-command";

const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-604000000001";
const ORPHAN_ID = "aaaaaaaa-bbbb-4ccc-8ddd-604000000002";
const UNSAVED = "uncommitted-changes";
const CHECK_FAILED = "uncommitted-changes-check-failed";

interface CleanupResult {
  wouldDelete?: number;
  deleted?: number;
  candidates: Array<{ sessionId: string }>;
  skippedDetails?: Array<{ sessionId: string; reason: string }>;
}

let root: string;
let originalXdgStateHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mt6040-cleanup-"));
  originalXdgStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = root;
  mkdirSync(getSessionsDir(), { recursive: true });
  // Never run against a real sessions folder.
  if (!getSessionsDir().startsWith(root)) throw new Error("sessions dir not redirected");
});

afterEach(() => {
  if (originalXdgStateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = originalXdgStateHome;
  rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: root },
  });
  if (!result.success) throw new Error(`git ${args.join(" ")}: ${String(result.stderr)}`);
}

function makeWorkspace(sessionId: string): string {
  const dir = join(getSessionsDir(), sessionId);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "tracked.txt"), "committed\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "initial");
  return dir;
}

async function runCleanup(
  params: Record<string, unknown> = {},
  gitService: GitService | null = new GitService(),
  isManaged?: (path: string, id: string) => boolean
): Promise<CleanupResult> {
  const record: SessionRecord = {
    sessionId: SESSION_ID,
    repoName: "owner/repo",
    repoUrl: "https://github.com/owner/repo",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastActivityAt: "2026-01-01T00:00:00.000Z",
    status: SessionStatus.PR_OPEN,
  };
  const sessionProvider = new FakeSessionProvider({ initialSessions: [record] });
  const command = createSessionCleanupCommand(
    (async () => ({
      sessionProvider,
      gitService: gitService ?? undefined,
    })) as unknown as Parameters<typeof createSessionCleanupCommand>[0],
    undefined,
    isManaged
  );
  return (await command.execute(
    { olderThan: "1h", dryRun: true, ...params },
    {} as never
  )) as CleanupResult;
}

function expectSkipped(result: CleanupResult, sessionId: string, reason: string): void {
  const entry = result.skippedDetails?.find((s) => s.sessionId === sessionId);
  expect(entry?.reason).toContain(reason);
  expect(result.candidates.map((c) => c.sessionId)).not.toContain(sessionId);
}

describe("session cleanup and unsaved work (mt#6040)", () => {
  it("retains a managed record even when its local directory is missing", async () => {
    const result = await runCleanup(
      { orphaned: true, dryRun: false, yes: true },
      null,
      (_path, id) => id === SESSION_ID
    );

    expectSkipped(result, SESSION_ID, "managed");
    expect(result.deleted).toBe(0);
  });

  it("offers a clean workspace for deletion", async () => {
    makeWorkspace(SESSION_ID);
    const result = await runCleanup();
    expect(result.candidates.map((c) => c.sessionId)).toEqual([SESSION_ID]);
    expect(result.skippedDetails).toEqual([]);
  });

  it("skips a workspace with a changed file", async () => {
    const dir = makeWorkspace(SESSION_ID);
    writeFileSync(join(dir, "tracked.txt"), "unsaved\n");
    expectSkipped(await runCleanup(), SESSION_ID, UNSAVED);
  });

  it("skips a workspace with only an untracked file, even when git config hides those", async () => {
    const dir = makeWorkspace(SESSION_ID);
    git(dir, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(dir, "new.txt"), "unsaved\n");
    expectSkipped(await runCleanup(), SESSION_ID, UNSAVED);
  });

  it("does not delete a workspace with a changed file when asked to delete", async () => {
    const dir = makeWorkspace(SESSION_ID);
    writeFileSync(join(dir, "tracked.txt"), "unsaved\n");
    const result = await runCleanup({ dryRun: false, yes: true });
    expect(result.deleted).toBe(0);
    expect(existsSync(join(dir, "tracked.txt"))).toBe(true);
    expectSkipped(result, SESSION_ID, UNSAVED);
  });

  it("skips a workspace whose git data is damaged, with the reason", async () => {
    const dir = makeWorkspace(SESSION_ID);
    writeFileSync(join(dir, ".git", "HEAD"), "garbage\n");
    expectSkipped(await runCleanup(), SESSION_ID, CHECK_FAILED);
  });

  it("does not take a surrounding repository's answer for a workspace without git data", async () => {
    // The folder above the sessions is itself a repository that ignores everything.
    git(root, "init", "-b", "main");
    writeFileSync(join(root, ".gitignore"), "*\n");
    const dir = makeWorkspace(SESSION_ID);
    rmSync(join(dir, ".git"), { recursive: true, force: true });
    expectSkipped(await runCleanup(), SESSION_ID, CHECK_FAILED);
  });

  it.skipIf(process.getuid?.() === 0)(
    "skips a workspace with a folder git cannot read",
    async () => {
      const dir = makeWorkspace(SESSION_ID);
      const locked = join(dir, "locked");
      mkdirSync(locked);
      writeFileSync(join(locked, "work.txt"), "unsaved\n");
      chmodSync(locked, 0o000);
      try {
        expectSkipped(await runCleanup(), SESSION_ID, CHECK_FAILED);
      } finally {
        chmodSync(locked, 0o755);
      }
    }
  );

  it("skips a workspace when there is no git service to check it with", async () => {
    makeWorkspace(SESSION_ID);
    expectSkipped(await runCleanup({}, null), SESSION_ID, CHECK_FAILED);
  });

  it("skips a folder without a record that holds unsaved work", async () => {
    const dir = makeWorkspace(ORPHAN_ID);
    writeFileSync(join(dir, "tracked.txt"), "unsaved\n");
    makeWorkspace(SESSION_ID);
    const result = await runCleanup({ orphaned: true, dryRun: false, yes: true });
    expect(existsSync(join(dir, "tracked.txt"))).toBe(true);
    expectSkipped(result, ORPHAN_ID, UNSAVED);
  });

  it("removes a clean folder without a record and an empty one", async () => {
    makeWorkspace(ORPHAN_ID);
    const empty = join(getSessionsDir(), "aaaaaaaa-bbbb-4ccc-8ddd-604000000003");
    mkdirSync(empty);
    const result = await runCleanup({ orphaned: true, dryRun: false, yes: true });
    expect(existsSync(empty)).toBe(false);
    expect(readdirSync(getSessionsDir())).not.toContain(ORPHAN_ID);
    expect(result.deleted).toBeGreaterThanOrEqual(2);
  });
});
