/**
 * `session_start`, `session_update` and `session_commit` generate the files compiled from
 * `.minsky/` in the workspace, and a failed compile is a warning on their result (mt#6301).
 *
 * Temporary repositories of made-up files with a stand-in command line. No test clones this
 * repository or runs the real compiler.
 */
/* eslint-disable custom/no-real-fs-in-tests -- File-scoped by design: what is under test is a real process that writes real files, and git's own behaviour around a merge (a merge in progress, a stash, a clean status); each test has its own mkdtemp folders. */
import { afterAll, describe, expect, mock, test } from "bun:test";
import { execSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import {
  MANUAL_COMPILE_COMMAND,
  MINSKY_PACKAGE_NAME,
  NOT_A_MINSKY_CHECKOUT,
  compileCheckout,
  type CheckoutCompileOutcome,
  type CompileCheckout,
} from "../compile/run-checkout-compile";
import { MinskyError } from "../errors/index";
import { createGitService, type GitServiceInterface } from "../git";
import { FakeGitService } from "../git/fake-git-service";
import { RepositoryBackendType } from "../repository/index";
import type { SessionStartParameters } from "../schemas";
import { FakeTaskService } from "../tasks/fake-task-service";
import type { WorkspaceUtilsInterface } from "../workspace";
import { FakeSessionProvider } from "./fake-session-provider";
import { isMergeInProgress, sessionCommit } from "./session-commands";
import { updateSessionImpl, type UpdateSessionDependencies } from "./session-update-operations";
import { startSessionImpl, type StartSessionDependencies } from "./start-session-operations";
import type { SessionRecord } from "./types";

const OUTPUT = "CLAUDE.md";
const COMMITTED = "generated\n";
const COMPILE_ERROR = "made-up compile error";
const REPO_URL = "https://example.com/made-up/repo.git";
const CONFLICTED = "shared.txt";
const STATUS = "status --porcelain";
const COMPILED: CheckoutCompileOutcome = { status: "compiled", changedFiles: [] };
const FAILED: CheckoutCompileOutcome = {
  status: "failed",
  warning: `made-up warning: ${MANUAL_COMPILE_COMMAND}`,
};

/** A stand-in command line: `compile` writes the one output with the given text. */
const cliWriting = (text: string) =>
  `import { writeFileSync } from "fs";\n` +
  `if (process.argv[2] !== "compile") process.exit(64);\n` +
  `writeFileSync(${JSON.stringify(OUTPUT)}, ${JSON.stringify(text)});\n`;
const BROKEN_CLI = `console.error("${COMPILE_ERROR}");\nprocess.exit(3);\n`;
const SLOW_CLI = `await new Promise((done) => setTimeout(done, 60_000));\n`;

const folders: string[] = [];

afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

function folder(name: string): string {
  const path = mkdtempSync(join(tmpdir(), `mt6301-${name}-`));
  folders.push(path);
  return path;
}

function git(dir: string, args: string): string {
  return execSync(`git ${args}`, { cwd: dir, stdio: ["ignore", "pipe", "ignore"] }).toString();
}

function write(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function commitAll(dir: string, message: string): void {
  git(dir, "add -A");
  git(dir, `commit --quiet -m "${message}"`);
}

function identify(dir: string): void {
  git(dir, "config user.email test@example.com");
  git(dir, "config user.name Test");
  git(dir, "config commit.gpgsign false");
}

/** A made-up checkout of Minsky's own source with one committed output. */
function madeUpCheckout(cli: string): string {
  const dir = folder("checkout");
  git(dir, "init --quiet -b main");
  identify(dir);
  write(dir, "package.json", JSON.stringify({ name: MINSKY_PACKAGE_NAME, private: true }));
  write(dir, ".minsky/config.yaml", "compile:\n  targets:\n    - claude.md\n");
  write(dir, "src/cli.ts", cli);
  write(dir, OUTPUT, COMMITTED);
  commitAll(dir, "base");
  return dir;
}

function record(sessionId: string): SessionRecord {
  return {
    sessionId,
    repoName: "made-up",
    repoUrl: REPO_URL,
    createdAt: new Date().toISOString(),
    taskId: "mt#1",
    branch: "task",
  };
}

/** A compile step that notes, for each call, whether a merge was in progress in the workspace. */
function notingCompile(outcome: CheckoutCompileOutcome) {
  const mergeInProgress: boolean[] = [];
  const compile: CompileCheckout = async (root) => {
    mergeInProgress.push(existsSync(join(root, ".git", "MERGE_HEAD")));
    return outcome;
  };
  return { mergeInProgress, compile };
}

describe("session_start", () => {
  const params = { task: "mt#1", repo: REPO_URL, quiet: true } as unknown as SessionStartParameters;

  function deps(compile?: CompileCheckout): StartSessionDependencies {
    const workdir = "/made-up/sessions/started";
    const sessionDB = new FakeSessionProvider({ repoPath: workdir, sessionWorkdir: workdir });
    sessionDB.getSession = () => Promise.resolve(null);
    sessionDB.addSession = () => Promise.resolve();
    const gitService: GitServiceInterface = new FakeGitService();
    gitService.clone = () => Promise.resolve({ workdir, session: "started" });
    gitService.branchWithoutSession = () => Promise.resolve({ workdir, branch: "task/mt-1" });
    const workspaceUtils: WorkspaceUtilsInterface = {
      isSessionWorkspace: mock(() => false),
      isWorkspace: mock(() => Promise.resolve(true)),
      getCurrentSession: mock(() => Promise.resolve(undefined)),
      getSessionFromWorkspace: mock(() => Promise.resolve(undefined)),
      resolveWorkspacePath: mock(() => Promise.resolve("/made-up/workspace")),
    };
    return {
      sessionDB,
      gitService,
      taskService: new FakeTaskService({
        initialTasks: [{ id: "mt#1", title: "Made-up task", status: "READY" }],
      }),
      workspaceUtils,
      getRepositoryBackend: async () => ({
        repoUrl: REPO_URL,
        backendType: RepositoryBackendType.GITHUB as RepositoryBackendType,
        github: { owner: "made-up", repo: "repo" },
      }),
      // Only the manifest exists, so the install runs and no stale folder is cleaned up.
      fs: { exists: (path: string) => path.endsWith("package.json"), rm: async () => {} },
      installDependencies: async () => ({ success: true, output: "" }),
      ...(compile ? { compileCheckout: compile } : {}),
    };
  }

  /** The start path, with its compile aimed at a made-up checkout in a temporary folder. */
  const startIn = (checkout: string, limitMs?: number) =>
    startSessionImpl(
      params,
      deps(() => compileCheckout(checkout, limitMs ? { limitMs } : {}))
    );

  test("writes the outputs, says compiled, and leaves git status clean", async () => {
    const checkout = madeUpCheckout(cliWriting(COMMITTED));
    rmSync(join(checkout, OUTPUT));

    const started = await startIn(checkout);

    expect(started.compile).toEqual({ status: "compiled", changedFiles: [] });
    expect(String(readFileSync(join(checkout, OUTPUT)))).toBe(COMMITTED);
    expect(git(checkout, STATUS)).toBe("");
  });

  test("a compile that fails is a warning with the manual command, and the start succeeds", async () => {
    const started = await startIn(madeUpCheckout(BROKEN_CLI));

    expect(started.sessionId).toBeDefined();
    expect(started.dependencies.status).toBe("installed");
    expect(started.compile.status).toBe("failed");
    expect(started.compile.warning).toContain("may be out of date");
    expect(started.compile.warning).toContain(MANUAL_COMPILE_COMMAND);
    expect(started.compile.warning).toContain(COMPILE_ERROR);
  });

  test("a compile that exceeds the limit is the same warning, and the start succeeds", async () => {
    const started = await startIn(madeUpCheckout(SLOW_CLI), 500);

    expect(started.sessionId).toBeDefined();
    expect(started.compile.status).toBe("failed");
    expect(started.compile.warning).toContain("stopped after 0.5 seconds");
    expect(started.compile.warning).toContain(MANUAL_COMPILE_COMMAND);
  });

  test("a project that is not a Minsky source checkout is skipped, without a warning", async () => {
    const started = await startSessionImpl(params, deps());

    expect(started.compile).toEqual({ status: "skipped", reason: NOT_A_MINSKY_CHECKOUT });
  });

  test("a compile that changes a tracked output names the file and leaves it uncommitted", async () => {
    const checkout = madeUpCheckout(cliWriting("generated from newer sources\n"));
    const head = git(checkout, "rev-parse HEAD");

    const started = await startIn(checkout);

    expect(started.compile).toEqual({ status: "compiled", changedFiles: [OUTPUT] });
    expect(git(checkout, STATUS)).toBe(` M ${OUTPUT}\n`);
    expect(git(checkout, "rev-parse HEAD")).toBe(head);
  });
});

/**
 * A bare remote, and a workspace cloned from it on the branch `task`. `main` on the remote then
 * gets one more commit, made by `advanceMain` in a second clone.
 */
function workspaceWithRemote(): { workspace: string; advanceMain: (path: string) => void } {
  const seed = folder("seed");
  git(seed, "init --quiet -b main");
  identify(seed);
  write(seed, CONFLICTED, "base\n");
  commitAll(seed, "base");
  const remote = folder("remote");
  execSync(`git clone --quiet --bare "${seed}" "${remote}"`, { stdio: "ignore" });

  const workspace = folder("workspace");
  execSync(`git clone --quiet "${remote}" "${workspace}"`, { stdio: "ignore" });
  identify(workspace);
  git(workspace, "checkout --quiet -b task");

  const advanceMain = (path: string) => {
    const other = folder("other");
    execSync(`git clone --quiet "${remote}" "${other}"`, { stdio: "ignore" });
    identify(other);
    write(other, path, "from main\n");
    commitAll(other, `main changes ${path}`);
    git(other, "push --quiet origin main");
  };
  return { workspace, advanceMain };
}

describe("session_update", () => {
  const SESSION = "updated";
  const params = (overrides: Record<string, unknown> = {}) => ({
    sessionId: SESSION,
    branch: "main",
    remote: "origin",
    noStash: false,
    noPush: true,
    force: false,
    skipConflictCheck: false,
    autoResolveDeleteConflicts: false,
    dryRun: false,
    skipIfAlreadyMerged: false,
    ...overrides,
  });

  const deps = (
    workdir: string,
    gitService: GitServiceInterface,
    more: Partial<UpdateSessionDependencies>
  ): UpdateSessionDependencies => ({
    gitService,
    sessionDB: new FakeSessionProvider({
      initialSessions: [record(SESSION)],
      sessionWorkdir: workdir,
    }),
    getCurrentSession: async () => undefined,
    ...more,
  });

  async function conflictingUpdate(outcome: CheckoutCompileOutcome) {
    const { workspace, advanceMain } = workspaceWithRemote();
    write(workspace, CONFLICTED, "from the task\n");
    commitAll(workspace, "task changes the shared file");
    advanceMain(CONFLICTED);
    const { mergeInProgress, compile } = notingCompile(outcome);

    let thrown: unknown;
    try {
      await updateSessionImpl(
        params(),
        deps(workspace, createGitService(), { compileCheckout: compile })
      );
    } catch (error) {
      thrown = error;
    }
    return { workspace, mergeInProgress, thrown };
  }

  test("a merge with conflicts compiles before the conflict error, which still lists the files", async () => {
    const { workspace, mergeInProgress, thrown } = await conflictingUpdate(COMPILED);

    expect(mergeInProgress).toEqual([true]);
    expect(thrown).toBeInstanceOf(MinskyError);
    expect((thrown as Error).message).toContain(`  - ${CONFLICTED}`);
    expect((thrown as Error).message).not.toContain(MANUAL_COMPILE_COMMAND);
    expect(String(readFileSync(join(workspace, CONFLICTED)))).toContain("<<<<<<<");
  });

  test("with a failing compile the conflict error carries both", async () => {
    const { mergeInProgress, thrown } = await conflictingUpdate(FAILED);

    expect(mergeInProgress).toEqual([true]);
    expect(thrown).toBeInstanceOf(MinskyError);
    expect((thrown as Error).message).toContain(`  - ${CONFLICTED}`);
    expect((thrown as Error).message).toContain(FAILED.warning ?? "");
  });

  test("a clean merge compiles once, after the merge, and the result carries the outcome", async () => {
    const { workspace, advanceMain } = workspaceWithRemote();
    advanceMain("from-main.txt");
    const { mergeInProgress, compile } = notingCompile(FAILED);
    let mergedWhenCompiled = false;

    const result = await updateSessionImpl(
      params(),
      deps(workspace, createGitService(), {
        compileCheckout: async (root) => {
          mergedWhenCompiled = existsSync(join(root, "from-main.txt"));
          return compile(root);
        },
      })
    );

    expect(mergeInProgress).toEqual([false]);
    expect(mergedWhenCompiled).toBe(true);
    expect(result.compile).toEqual(FAILED);
  });

  test("it compiles once more after a dependency refresh that installed", async () => {
    const outcomes: CheckoutCompileOutcome[] = [
      { status: "compiled", changedFiles: ["a.md"] },
      { status: "compiled", changedFiles: ["b.md"] },
    ];
    const order: string[] = [];

    const result = await updateSessionImpl(
      params({ noStash: true }),
      deps("/made-up/sessions/updated", new FakeGitService({ defaultBranch: "task" }), {
        compileCheckout: async () => {
          order.push("compile");
          return outcomes.shift() ?? FAILED;
        },
        refreshDependencies: async () => {
          order.push("refresh");
          return { checked: true, changed: true, installed: true };
        },
      })
    );

    expect(order).toEqual(["compile", "refresh", "compile"]);
    expect(result.compile).toEqual({ status: "compiled", changedFiles: ["a.md", "b.md"] });
  });

  test("an update that merges nothing does not compile", async () => {
    const { workspace } = workspaceWithRemote();
    const { mergeInProgress, compile } = notingCompile(COMPILED);

    const result = await updateSessionImpl(
      params(),
      deps(workspace, createGitService(), { compileCheckout: compile })
    );

    expect(mergeInProgress).toEqual([]);
    expect(result.compile).toBeUndefined();
  });

  test("stashed changes are restored after a compile that changed an output", async () => {
    const { workspace, advanceMain } = workspaceWithRemote();
    write(workspace, OUTPUT, COMMITTED);
    commitAll(workspace, "task commits an output");
    advanceMain("from-main.txt");
    write(workspace, CONFLICTED, "uncommitted work\n");

    const result = await updateSessionImpl(
      params(),
      deps(workspace, createGitService(), {
        compileCheckout: async (root) => {
          write(root, OUTPUT, "generated from newer sources\n");
          return { status: "compiled", changedFiles: [OUTPUT] };
        },
      })
    );

    expect(result.stashRestore?.restored).toBe(true);
    expect(String(readFileSync(join(workspace, CONFLICTED)))).toBe("uncommitted work\n");
    expect(git(workspace, "stash list")).toBe("");
    expect(result.compile).toEqual({ status: "compiled", changedFiles: [OUTPUT] });
    expect(git(workspace, STATUS)).toContain(` M ${OUTPUT}`);
  });
});

describe("session_commit", () => {
  const SESSION = "committed";
  const provider = (workdir: string) =>
    new FakeSessionProvider({ initialSessions: [record(SESSION)], sessionWorkdir: workdir });

  test("the commit that finishes a merge compiles, and its result carries the outcome", async () => {
    const { workspace, advanceMain } = workspaceWithRemote();
    write(workspace, CONFLICTED, "from the task\n");
    commitAll(workspace, "task changes the shared file");
    git(workspace, "push --quiet -u origin task");
    advanceMain(CONFLICTED);
    git(workspace, "fetch --quiet origin");
    expect(() => git(workspace, "merge origin/main")).toThrow();
    expect(await isMergeInProgress(workspace, createGitService())).toBe(true);
    write(workspace, CONFLICTED, "resolved\n");
    const { mergeInProgress, compile } = notingCompile(FAILED);

    const result = await sessionCommit(
      {
        session: SESSION,
        message: "merge(mt#1): main into task",
        all: true,
        compileCheckout: compile,
      },
      provider(workspace)
    );

    expect(result.success).toBe(true);
    expect(result.pushed).toBe(true);
    // Called once, after the commit: the merge is no longer in progress by then.
    expect(mergeInProgress).toEqual([false]);
    expect(result.compile).toEqual(FAILED);
    expect(git(workspace, "rev-list --count --merges HEAD").trim()).toBe("1");
  });

  test("an ordinary commit does not compile", async () => {
    const { workspace } = workspaceWithRemote();
    git(workspace, "push --quiet -u origin task");
    write(workspace, "ordinary.txt", "ordinary\n");
    expect(await isMergeInProgress(workspace, createGitService())).toBe(false);
    const { mergeInProgress, compile } = notingCompile(FAILED);

    const result = await sessionCommit(
      {
        session: SESSION,
        message: "feat(mt#1): an ordinary change",
        all: true,
        compileCheckout: compile,
      },
      provider(workspace)
    );

    expect(result.success).toBe(true);
    expect(mergeInProgress).toEqual([]);
    expect(result.compile).toBeUndefined();
  });
});
