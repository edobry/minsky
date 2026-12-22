/**
 * Tests for the session_commit command.
 *
 * ## `task` convenience-resolution param (mt#2816)
 *
 * mt#2816 closed a param-alias drift: `session_commit` accepted `sessionId`
 * but silently rejected `task`, even though `session_start`/`session_exec`
 * both accept `task` as an alias that resolves to the session bound to that
 * task. This suite exercises the WIRING inside `createSessionCommitCommand`
 * (not just the underlying `resolveSessionIdForCommand` resolver, which has
 * its own unit tests in `session-context-resolver.test.ts`) — proving the
 * command's execute() actually calls the resolver with the right params and
 * that a resolution failure (ambiguity / no session found) propagates before
 * ever reaching the git-commit domain call.
 *
 * Those tests are scoped to the resolution-FAILURE paths, which throw before
 * `sessionCommit()` (the domain function that shells out to git) is ever
 * invoked — so no git/filesystem fixtures are needed. The resolver's
 * "single active session for a task -> resolve" success path is covered
 * directly in session-context-resolver.test.ts; this suite proves the
 * command wires that resolver in, not the resolver's own internals.
 *
 * ## No Ask per commit (mt#4926)
 *
 * The command gets a persistence provider that records every insert, so these
 * tests see whatever a commit files, through the same wiring production uses.
 * They need real git repositories: sessionCommit() shells out to git.
 */

import { describe, test, expect, afterAll } from "bun:test";
// Real FS imports: a git hook and a CLAUDE.md inside real temp git repositories.
/* eslint-disable custom/no-real-fs-in-tests */
import { rm, writeFile } from "fs/promises";
/* eslint-enable custom/no-real-fs-in-tests */
import { join } from "path";
import { execSync } from "child_process";
import { getTableName, type Table } from "drizzle-orm";
import { createSessionCommitCommand } from "./workflow-commands";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import {
  addLocalRemote,
  makeTmpDirtyGitRepo,
} from "@minsky/domain/session/test-utils/git-repo-fixtures";
import { ResourceNotFoundError, ValidationError } from "@minsky/domain/errors/index";
import { McpErrorCode } from "@minsky/domain/errors/mcp-error-codes";
import { StructuredMcpError } from "@minsky/domain/errors/mcp-structured-errors";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import type { SessionCommandDependencies } from "./types";

function buildGetDeps(sessionDB: FakeSessionProvider): () => Promise<SessionCommandDependencies> {
  return async () =>
    ({
      sessionProvider: sessionDB,
    }) as unknown as SessionCommandDependencies;
}

describe("session_commit task-resolution alias (mt#2816)", () => {
  test("no session for task: propagates ResourceNotFoundError before attempting a commit", async () => {
    const sessionDB = new FakeSessionProvider();
    const command = createSessionCommitCommand(buildGetDeps(sessionDB));

    await expect(
      command.execute(
        {
          task: "mt#9999",
          message: "test commit",
        },
        {}
      )
    ).rejects.toBeInstanceOf(ResourceNotFoundError);
  });

  test("ambiguity: propagates a structured error naming every candidate session", async () => {
    const sessionDB = new FakeSessionProvider({
      initialSessions: [
        {
          sessionId: "session-alpha",
          repoName: "test-repo",
          repoUrl: "https://github.com/test/repo.git",
          createdAt: "2024-01-01T00:00:00Z",
          taskId: "mt#2816",
        },
        {
          sessionId: "session-beta",
          repoName: "test-repo",
          repoUrl: "https://github.com/test/repo.git",
          createdAt: "2024-01-02T00:00:00Z",
          taskId: "mt#2816",
        },
      ],
    });
    const command = createSessionCommitCommand(buildGetDeps(sessionDB));

    let caught: unknown;
    try {
      await command.execute(
        {
          task: "mt#2816",
          message: "test commit",
        },
        {}
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ValidationError);
    const message = (caught as ValidationError).message;
    expect(message).toContain("session-alpha");
    expect(message).toContain("session-beta");
  });

  test("neither sessionId nor task: falls through to sessionCommit's own required-param check", async () => {
    const sessionDB = new FakeSessionProvider();
    const command = createSessionCommitCommand(buildGetDeps(sessionDB));

    // Regression: unchanged pre-existing behavior when the caller supplies
    // neither resolution param — resolveSessionIdForCommand returns
    // `undefined`, and sessionCommit()'s own "Session parameter is required"
    // MinskyError(VALIDATION_ERROR) check fires exactly as it did before
    // `task` was added to the params map.
    await expect(
      command.execute(
        {
          message: "test commit",
        },
        {}
      )
    ).rejects.toThrow("Session parameter is required");
  });
});

/**
 * A container whose persistence provider records the table of every insert.
 * Every other query answers with no rows.
 */
function makeRecordingContainer(): { container: AppContainerInterface; insertedInto: string[] } {
  const insertedInto: string[] = [];
  const query: unknown = new Proxy(
    {},
    {
      get: (_target, method) => {
        if (method === "then") {
          return (resolve: (rows: unknown[]) => void) => resolve([]);
        }
        return (argument: unknown) => {
          if (method === "insert") insertedInto.push(getTableName(argument as Table));
          return query;
        };
      },
    }
  );
  // Wrapped, because an async function would await the thenable query itself.
  const db = new Proxy(
    {},
    {
      get: (_target, method) =>
        method === "then" ? undefined : Reflect.get(query as object, method),
    }
  );
  const container = {
    has: (key: string) => key === "persistence",
    get: () => ({ getDatabaseConnection: async () => db }),
  } as unknown as AppContainerInterface;
  return { container, insertedInto };
}

describe("session_commit files no Ask and no event (mt#4926)", () => {
  const SESSION_ID = "no-ask-session";
  const tmpDirs: string[] = [];

  afterAll(async () => {
    for (const dir of tmpDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => {}); // eslint-disable-line custom/no-real-fs-in-tests -- cleanup for real tmp git repos
    }
  });

  async function makeRepo(): Promise<string> {
    const repoDir = await makeTmpDirtyGitRepo({ prefix: "minsky-commit-no-ask-" });
    tmpDirs.push(repoDir, addLocalRemote(repoDir));
    return repoDir;
  }

  function commandFor(repoDir: string) {
    return createSessionCommitCommand(
      buildGetDeps(
        new FakeSessionProvider({
          initialSessions: [
            {
              sessionId: SESSION_ID,
              repoName: "test-repo",
              repoUrl: "https://github.com/test/repo.git",
              createdAt: "2024-01-01T00:00:00Z",
              taskId: "mt#4926",
            },
          ],
          sessionWorkdir: repoDir,
        })
      )
    );
  }

  test("a commit no policy covers lands without filing anything", async () => {
    const repoDir = await makeRepo();
    const { container, insertedInto } = makeRecordingContainer();

    const result = await commandFor(repoDir).execute(
      { sessionId: SESSION_ID, message: "test: uncovered commit", all: true },
      { container }
    );

    expect(result).toMatchObject({ success: true, pushed: true });
    expect(insertedInto).toEqual([]);
  });

  test("a commit a standing policy covers lands without filing anything", async () => {
    const repoDir = await makeRepo();
    // eslint-disable-next-line custom/no-real-fs-in-tests -- the policy text of a real temp repo
    await writeFile(
      join(repoDir, "CLAUDE.md"),
      "# Project Instructions\n\nCommits and pushes in session workspaces are pre-approved by standing policy.\n"
    );
    const { container, insertedInto } = makeRecordingContainer();

    const result = await commandFor(repoDir).execute(
      { sessionId: SESSION_ID, message: "test: covered commit", all: true },
      { container }
    );

    expect(result).toMatchObject({ success: true, pushed: true });
    expect(insertedInto).toEqual([]);
  });

  test("a refused commit reports the refusal to its caller and files nothing", async () => {
    const repoDir = await makeRepo();
    const hookPath = join(repoDir, ".git", "hooks", "pre-commit");
    const hookScript = '#!/bin/sh\necho "pre-commit: lint failed in pending.txt"\nexit 1\n';
    await writeFile(hookPath, hookScript); // eslint-disable-line custom/no-real-fs-in-tests -- real git hook for a real temp repo
    execSync(`chmod +x "${hookPath}"`, { stdio: "ignore" });
    const { container, insertedInto } = makeRecordingContainer();

    const refusal = await commandFor(repoDir)
      .execute({ sessionId: SESSION_ID, message: "test: refused commit", all: true }, { container })
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(StructuredMcpError);
    const { payload } = refusal as StructuredMcpError;
    expect(payload.code).toBe(McpErrorCode.PRE_COMMIT_FAILED);
    expect(payload.subprocessOutput).toContain("lint failed in pending.txt");
    // The work is still there to fix and commit again.
    expect(execSync("git status --porcelain", { cwd: repoDir }).toString()).toContain(
      "pending.txt"
    );
    expect(insertedInto).toEqual([]);
  });
});
