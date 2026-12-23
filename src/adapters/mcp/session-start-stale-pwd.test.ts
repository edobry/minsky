/**
 * mt#5417 regression, through the registered MCP handler.
 *
 * The long-lived MCP daemon inherits `PWD` from whoever last restarted it. Before
 * mt#5417 `session_start` read that value as the caller's location and refused with
 * "Cannot start session from within another session" whenever it pointed into a
 * session workspace — three times on 2026-12-18, each naming a directory no caller
 * was in.
 *
 * The domain test and the `sessionStartCallerDir` helper test each cover one side;
 * this one drives the real `session.start` definition through the MCP bridge, so a
 * wiring regression between them (the adapter forwarding the daemon's PWD as
 * `callerDir`) fails here.
 */
import { describe, test, expect, afterEach, mock } from "bun:test";
import { registerSharedCommandsWithMcp } from "./shared-command-integration";
import { sharedCommandRegistry, CommandCategory } from "../shared/command-registry";
import { createSessionStartCommand } from "../shared/commands/session/basic-commands";
import type { SessionCommandDependencies } from "../shared/commands/session/types";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { FakeGitService } from "@minsky/domain/git/fake-git-service";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { RepositoryBackendType } from "@minsky/domain/repository/index";
import { TEST_PATHS } from "../../utils/test-utils/test-constants";

const STALE_DAEMON_PWD = "/fixture/state/sessions/s1/cockpit-tray";
const REPO_URL = "https://github.com/edobry/minsky.git";
const TEST_ID = "session.__mt5417_stale_pwd_start__";

let savedPwd: string | undefined;

afterEach(() => {
  sharedCommandRegistry.unregisterCommand(TEST_ID);
  if (savedPwd === undefined) delete process.env.PWD;
  else process.env.PWD = savedPwd;
});

describe("session_start over MCP with a stale daemon PWD (mt#5417)", () => {
  test("starts the session instead of refusing on the daemon's own PWD", async () => {
    savedPwd = process.env.PWD;
    process.env.PWD = STALE_DAEMON_PWD;

    const sessionProvider = new FakeSessionProvider({
      repoPath: TEST_PATHS.SESSION_MD_160,
      sessionWorkdir: TEST_PATHS.SESSION_MD_160,
    });
    sessionProvider.getSession = () => Promise.resolve(null);
    const addSession = mock(() => Promise.resolve());
    sessionProvider.addSession = addSession;

    const gitService = new FakeGitService();
    const clone = mock(() =>
      Promise.resolve({ workdir: TEST_PATHS.SESSION_MD_160, session: "mt5417-session" })
    );
    gitService.clone = clone;
    gitService.branchWithoutSession = mock(() =>
      Promise.resolve({ workdir: TEST_PATHS.SESSION_MD_160, branch: "task/md-160" })
    );

    // A session workspace is anything under a `/sessions/` directory — so the stale
    // PWD above WOULD be refused if anything still read it.
    const isSessionWorkspace = mock((dir: string) => dir.includes("/sessions/"));

    const deps = {
      sessionProvider,
      gitService,
      taskService: new FakeTaskService({
        initialTasks: [{ id: "md#160", title: "Test Task", status: "READY" }],
      }),
      workspaceUtils: {
        isSessionWorkspace,
        isWorkspace: mock(() => Promise.resolve(true)),
        getCurrentSession: mock(() => Promise.resolve(undefined)),
        getSessionFromWorkspace: mock(() => Promise.resolve(undefined)),
        resolveWorkspacePath: mock(() => Promise.resolve("/fixture/workspace")),
      },
      getRepositoryBackend: async () => ({
        repoUrl: REPO_URL,
        backendType: RepositoryBackendType.GITHUB,
        github: { owner: "edobry", repo: "minsky" },
      }),
    } as unknown as SessionCommandDependencies;

    const real = createSessionStartCommand(async () => deps);
    sharedCommandRegistry.registerCommand(
      { ...real, id: TEST_ID, name: TEST_ID, requiresSetup: false },
      { allowOverwrite: true }
    );

    let handler: ((args: Record<string, unknown>) => Promise<unknown>) | undefined;
    const mapper = {
      addCommand: (cmd: {
        name: string;
        handler: (args: Record<string, unknown>) => Promise<unknown>;
      }) => {
        if (cmd.name === TEST_ID) handler = cmd.handler;
      },
    };
    registerSharedCommandsWithMcp(mapper as never, { categories: [CommandCategory.SESSION] });
    expect(handler).toBeDefined();
    if (!handler) return;

    await handler({ task: "md#160", repo: REPO_URL, skipInstall: true });

    expect(isSessionWorkspace).not.toHaveBeenCalledWith(STALE_DAEMON_PWD);
    expect(clone).toHaveBeenCalledTimes(1);
    expect(addSession).toHaveBeenCalledTimes(1);
  });
});
