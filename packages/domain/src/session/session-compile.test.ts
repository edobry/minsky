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
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import {
  MANUAL_COMPILE_COMMAND,
  MINSKY_PACKAGE_NAME,
  NOT_A_MINSKY_CHECKOUT,
  compileCheckout,
  compileOutcomeOfError,
  snapshotWorktree,
  type CheckoutCompileOutcome,
  type CompileCheckout,
} from "../compile/run-checkout-compile";
import { MinskyError } from "../errors/index";
import { createGitService, type GitServiceInterface } from "../git";
import { DEFAULT_MASS_DELETION_THRESHOLD } from "../git/commit-deletion-stats";
import { FakeGitService } from "../git/fake-git-service";
import { RepositoryBackendType } from "../repository/index";
import type { SessionStartParameters } from "../schemas";
import { FakeTaskService } from "../tasks/fake-task-service";
import type { WorkspaceUtilsInterface } from "../workspace";
import { FakeSessionProvider } from "./fake-session-provider";
import { isMergeInProgress, sessionCommit } from "./session-commands";
import { MassDeletionGuardError } from "./mass-deletion-gate";
import {
  refreshDependenciesIfLockfileChanged,
  updateSessionImpl,
  type DependencyInstallDeps,
  type UpdateSessionDependencies,
} from "./session-update-operations";
import { startSessionImpl, type StartSessionDependencies } from "./start-session-operations";
import type { SessionRecord } from "./types";

const OUTPUT = "CLAUDE.md";
const COMMITTED = "generated\n";
const SOURCE = ".minsky/source.txt";
const GENERATED = "generated from one\n";
const COMPILE_ERROR = "made-up compile error";
const REPO_URL = "https://example.com/made-up/repo.git";
const CONFLICTED = "shared.txt";
const STATUS = "status --porcelain";
/** The output once main's change of the source is merged and compiled. */
const GENERATED_FROM_MAIN = "generated from two\n";
const PUSH_TASK = "push --quiet -u origin task";
const COUNT_MERGES = "rev-list --count --merges HEAD";
const MERGE_MESSAGE = "merge(mt#1): main into task";
const USER_WORK = "uncommitted work\n";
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
/** A stand-in command line: `compile` writes the one output from the one source. */
const GENERATING_CLI =
  `import { readFileSync, writeFileSync } from "fs";\n` +
  `if (process.argv[2] !== "compile") process.exit(64);\n` +
  `writeFileSync(${JSON.stringify(OUTPUT)}, "generated from " + readFileSync(${JSON.stringify(SOURCE)}, "utf-8"));\n`;
/** Goes before a command line: notes whether the workspace holds a stash when it compiles. */
const NOTE_STASH =
  `import { appendFileSync, existsSync } from "fs";\n` +
  `appendFileSync(".git/compile.log", existsSync(".git/refs/stash") ? "stash held\\n" : "no stash\\n");\n`;
const REPO = join(import.meta.dir, "../../../..");
/** The script behind `.husky/post-merge` and the two modules it loads. */
const HOOK_SCRIPT_FILES = [
  "src/hooks/compile-after-move.ts",
  "src/hooks/compile-check-inputs.ts",
  "packages/domain/src/compile/run-checkout-compile.ts",
];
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
  // Each fresh init or clone has its own config. Keep Git's remote and branch settings
  // and add the fixture identity in one write instead of starting Git three more times.
  appendFileSync(
    join(dir, ".git", "config"),
    "\n[user]\n\temail = test@example.com\n\tname = Test\n[commit]\n\tgpgsign = false\n"
  );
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

  test("when the install's own compile ran first, the explicit compile still names the files", async () => {
    const checkout = madeUpCheckout(cliWriting("generated from newer sources\n"));

    const started = await startSessionImpl(params, {
      ...deps((_root, options) => compileCheckout(checkout, options)),
      snapshotWorktree: () => snapshotWorktree(checkout),
      installDependencies: async () => {
        // What the `prepare` script of the install does: the same compile, before the explicit one.
        execSync("bun run src/cli.ts compile", { cwd: checkout, stdio: "ignore" });
        return { success: true, output: "" };
      },
    });

    expect(started.compile).toEqual({ status: "compiled", changedFiles: [OUTPUT] });
    expect(git(checkout, STATUS)).toBe(` M ${OUTPUT}\n`);
  });
});

/**
 * A bare remote, and a workspace cloned from it on the branch `task`. The workspace is a made-up
 * checkout of Minsky's own source whose command line writes the one output from one source, so
 * the real compile step and the real snapshot work in it. With `staleOutput` the committed output
 * does not match its source, as on a branch whose sources were committed without compiling.
 * `main` on the remote gets further commits through `advanceMain`, made in a second clone.
 */
function workspaceWithRemote(
  options: { staleOutput?: boolean; manyFiles?: number; seedMore?: (dir: string) => void } = {}
): {
  workspace: string;
  advanceMain: (change: string | ((dir: string) => void)) => void;
} {
  const seed = folder("seed");
  git(seed, "init --quiet -b main");
  identify(seed);
  write(seed, "package.json", JSON.stringify({ name: MINSKY_PACKAGE_NAME, private: true }));
  write(seed, ".minsky/config.yaml", "compile:\n  targets:\n    - claude.md\n");
  write(seed, SOURCE, "one\n");
  write(seed, "src/cli.ts", GENERATING_CLI);
  write(seed, OUTPUT, options.staleOutput ? "stale\n" : GENERATED);
  write(seed, CONFLICTED, "base\n");
  for (let index = 0; index < (options.manyFiles ?? 0); index++) {
    write(seed, `many/${index}.txt`, "made-up\n");
  }
  options.seedMore?.(seed);
  commitAll(seed, "base");
  const remote = folder("remote");
  execSync(`git clone --quiet --bare "${seed}" "${remote}"`, { stdio: "ignore" });

  const workspace = folder("workspace");
  execSync(`git clone --quiet "${remote}" "${workspace}"`, { stdio: "ignore" });
  identify(workspace);
  git(workspace, "checkout --quiet -b task");

  const advanceMain = (change: string | ((dir: string) => void)) => {
    const other = folder("other");
    execSync(`git clone --quiet "${remote}" "${other}"`, { stdio: "ignore" });
    identify(other);
    if (typeof change === "string") write(other, change, "from main\n");
    else change(other);
    commitAll(other, "main moves on");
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
    more: Partial<UpdateSessionDependencies> = {}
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
    return { workspace, mergeInProgress, message: (thrown as Error).message, thrown };
  }

  test("a merge with conflicts compiles before the conflict error, which still lists the files", async () => {
    const { workspace, mergeInProgress, thrown, message } = await conflictingUpdate(COMPILED);

    expect(mergeInProgress).toEqual([true]);
    expect(thrown).toBeInstanceOf(MinskyError);
    expect(message).toContain(`  - ${CONFLICTED}`);
    expect(message).not.toContain(MANUAL_COMPILE_COMMAND);
    expect(message).not.toContain("left uncommitted");
    expect(String(readFileSync(join(workspace, CONFLICTED)))).toContain("<<<<<<<");
  });

  test("with a failing compile the conflict error carries both", async () => {
    const { mergeInProgress, thrown, message } = await conflictingUpdate(FAILED);

    expect(mergeInProgress).toEqual([true]);
    expect(thrown).toBeInstanceOf(MinskyError);
    expect(message).toContain(`  - ${CONFLICTED}`);
    expect(message).toContain(FAILED.warning ?? "");
  });

  test("the conflict error names the files a successful compile changed in the middle of the merge", async () => {
    const { thrown, message } = await conflictingUpdate({
      status: "compiled",
      changedFiles: [OUTPUT, CONFLICTED],
    });

    expect(thrown).toBeInstanceOf(MinskyError);
    expect(message).toContain(`  - ${CONFLICTED}`);
    expect(message).toContain(`left uncommitted: ${OUTPUT}, ${CONFLICTED}`);
    expect(message).toContain(`conflict markers are gone: ${CONFLICTED}`);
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

  // Expectation changed from ["compile", "refresh", "compile"]: the one compile now runs after
  // the dependency refresh and after the stash is restored, so that it cannot block the restore.
  test("it compiles once, after the dependency refresh", async () => {
    const order: string[] = [];

    const result = await updateSessionImpl(
      params({ noStash: true }),
      deps("/made-up/sessions/updated", new FakeGitService({ defaultBranch: "task" }), {
        snapshotWorktree: async () => new Map(),
        compileCheckout: async () => {
          order.push("compile");
          return { status: "compiled", changedFiles: ["a.md"] };
        },
        refreshDependencies: async () => {
          order.push("refresh");
          return { checked: true, changed: true, installed: true };
        },
      })
    );

    expect(order).toEqual(["refresh", "compile"]);
    expect(result.compile).toEqual({ status: "compiled", changedFiles: ["a.md"] });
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

  const COMPILING_HOOK = "bun run src/cli.ts compile && echo fired >> .git/hook.log\n";

  function installPostMerge(workspace: string, script: string): void {
    const hook = ".git/made-up-hooks/post-merge";
    write(workspace, hook, `#!/bin/sh\n${script}`);
    chmodSync(join(workspace, hook), 0o755);
    git(workspace, `config core.hooksPath "${dirname(join(workspace, hook))}"`);
  }

  test("when git's post-merge hook compiled first, the explicit compile still names the files", async () => {
    const { workspace, advanceMain } = workspaceWithRemote({ staleOutput: true });
    advanceMain("from-main.txt");
    // A real git hook that does what `.husky/post-merge` does, and notes that it ran.
    installPostMerge(workspace, COMPILING_HOOK);

    // The real compile step and the real snapshots: nothing is passed in.
    const result = await updateSessionImpl(params(), deps(workspace, createGitService()));

    expect(String(readFileSync(join(workspace, ".git/hook.log")))).toBe("fired\n");
    expect(result.compile).toEqual({ status: "compiled", changedFiles: [OUTPUT] });
    expect(git(workspace, STATUS)).toBe(` M ${OUTPUT}\n`);
  });

  test("a stash that holds a generated output is restored: the user's work wins over the compile", async () => {
    // The committed output is stale, so a compile of the merged commit modifies it. The user has
    // already regenerated it and has other work, all uncommitted. With the compile before the
    // restore, git refused the pop over the output and all of it stayed parked.
    const { workspace, advanceMain } = workspaceWithRemote({ staleOutput: true });
    advanceMain("from-main.txt");
    write(workspace, OUTPUT, GENERATED);
    write(workspace, CONFLICTED, USER_WORK);

    const result = await updateSessionImpl(params(), deps(workspace, createGitService()));

    expect(result.stashRestore?.restored).toBe(true);
    expect(git(workspace, "stash list")).toBe("");
    expect(String(readFileSync(join(workspace, OUTPUT)))).toBe(GENERATED);
    expect(String(readFileSync(join(workspace, CONFLICTED)))).toBe(USER_WORK);
    expect(existsSync(join(workspace, "from-main.txt"))).toBe(true);
    // The output differs from the commit by the user's own change, which the compile confirmed.
    expect(result.compile).toEqual({ status: "compiled", changedFiles: [] });
  });

  /**
   * A workspace that fires this repository's own `.husky/post-merge` with the real script, whose
   * committed output is stale and whose user has uncommitted work, that output included. Main has
   * changed the source since. The command line notes for each compile whether a stash was held.
   */
  function heldByStash(
    mainChange: (dir: string) => void = () => {},
    { diverged = false }: { diverged?: boolean } = {}
  ) {
    const { workspace, advanceMain } = workspaceWithRemote({
      staleOutput: true,
      seedMore: (dir) => {
        for (const path of HOOK_SCRIPT_FILES) {
          write(dir, path, String(readFileSync(join(REPO, path))));
        }
        write(dir, "src/cli.ts", `${NOTE_STASH}${GENERATING_CLI}`);
      },
    });
    const text = String(readFileSync(join(REPO, ".husky/post-merge")));
    installPostMerge(workspace, `echo fired >> .git/hook.log\n${text}`);
    advanceMain((dir) => {
      write(dir, SOURCE, "two\n");
      mainChange(dir);
    });
    // With a commit of its own the branch cannot fast-forward: the update makes a merge commit.
    if (diverged) {
      write(workspace, "from-task.txt", "from the task\n");
      commitAll(workspace, "task has a commit of its own");
    }
    write(workspace, OUTPUT, GENERATED);
    write(workspace, CONFLICTED, USER_WORK);
    return {
      workspace,
      hookLog: () => String(readFileSync(join(workspace, ".git/hook.log"))),
      compiles: () => String(readFileSync(join(workspace, ".git/compile.log"))),
    };
  }

  test.each([
    { shape: "a fast-forward", diverged: false, merges: "0" },
    { shape: "a merge commit", diverged: true, merges: "1" },
  ])(
    "the real post-merge hook leaves the compile to the update while a stash is held: $shape",
    async (shape) => {
      const { workspace, hookLog, compiles } = heldByStash(undefined, shape);

      const result = await updateSessionImpl(params(), deps(workspace, createGitService()));

      expect(git(workspace, COUNT_MERGES).trim()).toBe(shape.merges);
      expect(hookLog()).toBe("fired\n");
      expect(result.stashRestore).toMatchObject({ restored: true });
      expect(git(workspace, "stash list")).toBe("");
      expect(String(readFileSync(join(workspace, CONFLICTED)))).toBe(USER_WORK);
      expect(compiles()).toBe("no stash\n");
      expect(String(readFileSync(join(workspace, OUTPUT)))).toBe(GENERATED_FROM_MAIN);
      expect(result.compile).toEqual({ status: "compiled", changedFiles: [OUTPUT] });
    }
  );

  test("an update that throws right after git merged still compiles once the work is back", async () => {
    const { workspace, compiles } = heldByStash();
    const gitService = createGitService();
    const update = gitService.smartSessionUpdate.bind(gitService);
    gitService.smartSessionUpdate = async (...args) => {
      await update(...args);
      throw new Error("made-up failure after the merge");
    };

    let thrown: unknown;
    try {
      await updateSessionImpl(params(), deps(workspace, gitService));
    } catch (error) {
      thrown = error;
    }

    expect((thrown as Error).message).toContain("made-up failure after the merge");
    expect(git(workspace, "stash list")).toBe("");
    expect(compiles()).toBe("no stash\n");
    expect(compileOutcomeOfError(thrown)).toEqual({ status: "compiled", changedFiles: [OUTPUT] });
  });

  test("an update that throws before git merged does not compile", async () => {
    const { workspace } = heldByStash();
    const gitService = createGitService();
    gitService.smartSessionUpdate = async () => {
      throw new Error("made-up failure before the merge");
    };

    let thrown: unknown;
    try {
      await updateSessionImpl(params(), deps(workspace, gitService));
    } catch (error) {
      thrown = error;
    }

    expect((thrown as Error).message).toContain("made-up failure before the merge");
    expect(existsSync(join(workspace, ".git/compile.log"))).toBe(false);
    expect(compileOutcomeOfError(thrown)).toBeUndefined();
  });

  // The order the guide describes: the push, and the tests before it, come before the compile.
  test.each([
    { tree: "uncommitted work", clean: false, seen: "stale\n" },
    { tree: "a clean tree", clean: true, seen: GENERATED_FROM_MAIN },
  ])("with $tree, the pre-push hook sees the output as: $seen", async ({ clean, seen }) => {
    const { workspace } = heldByStash();
    if (clean) git(workspace, "checkout -- .");
    // An update pushes only work that main lacks (mt#6396), so the branch gets a commit of its own.
    write(workspace, "own.txt", "made-up\n");
    git(workspace, "add own.txt");
    git(workspace, "commit --quiet -m own");
    git(workspace, PUSH_TASK);
    const hook = join(git(workspace, "config core.hooksPath").trim(), "pre-push");
    writeFileSync(hook, `#!/bin/sh\ncat ${OUTPUT} > .git/pre-push.log\n`);
    chmodSync(hook, 0o755);

    await updateSessionImpl(params({ noPush: false }), deps(workspace, createGitService()));

    expect(String(readFileSync(join(workspace, ".git/pre-push.log")))).toBe(seen);
    expect(String(readFileSync(join(workspace, OUTPUT)))).toBe(GENERATED_FROM_MAIN);
  });

  test("work parked by another writer of generated files comes back as the guide says", async () => {
    const { workspace } = heldByStash();
    // As the background build of `.husky/post-merge`: it writes outputs whatever the update holds.
    installPostMerge(workspace, COMPILING_HOOK);

    const result = await updateSessionImpl(params(), deps(workspace, createGitService()));

    expect(result.stashRestore).toMatchObject({
      restored: false,
      parkedFiles: [OUTPUT, CONFLICTED],
    });
    git(workspace, `checkout -- ${OUTPUT}`);
    git(workspace, "stash pop");
    expect(git(workspace, "stash list")).toBe("");
    expect(String(readFileSync(join(workspace, OUTPUT)))).toBe(GENERATED);
    expect(String(readFileSync(join(workspace, CONFLICTED)))).toBe(USER_WORK);
  });

  test("the install after the merge does not compile either while a stash is held", async () => {
    const { workspace, compiles } = heldByStash((dir) => write(dir, "bun.lock", "made-up\n"));
    // Main's lockfile would make the hook install too. Only the update's own install is looked at.
    git(workspace, "config --unset core.hooksPath");
    let installs = 0;
    const installDeps: DependencyInstallDeps = {
      detectPackageManager: () => "bun",
      // What `bun install` does here: it runs the `prepare` script in the environment it was given.
      installDependencies: async (dir, options) => {
        installs++;
        execSync(`bun run ${HOOK_SCRIPT_FILES[0]} prepare`, {
          cwd: dir,
          stdio: "ignore",
          env: { ...process.env, ...options?.env },
        });
        return { success: true };
      },
      installNestedDependencies: async () => ({
        attempted: 0,
        succeeded: 0,
        failed: 0,
        results: [],
      }),
      cli: () => {},
    };

    const result = await updateSessionImpl(
      params(),
      deps(workspace, createGitService(), {
        refreshDependencies: (dir, gitService, sha, _deps, env) =>
          refreshDependenciesIfLockfileChanged(dir, gitService, sha, installDeps, env),
      })
    );

    expect(installs).toBe(1);
    expect(result.stashRestore).toMatchObject({ restored: true });
    expect(compiles()).toBe("no stash\n");
  });

  test("a push that fails after the merge still compiles, and its error says what the compile did", async () => {
    const gitService = new FakeGitService({ defaultBranch: "task" });
    gitService.push = (async () => ({
      pushed: false,
      pushState: "failed",
      pushError: "made-up push error",
    })) as unknown as GitServiceInterface["push"];
    const order: string[] = [];

    let thrown: unknown;
    try {
      await updateSessionImpl(
        params({ noStash: true, noPush: false, force: true }),
        deps("/made-up/sessions/updated", gitService, {
          compileCheckout: async () => {
            order.push("compile");
            return FAILED;
          },
        })
      );
    } catch (error) {
      thrown = error;
    }

    expect(order).toEqual(["compile"]);
    expect((thrown as Error).message).toContain("made-up push error");
    expect((thrown as Error).message).toContain(FAILED.warning ?? "");
    // For a caller that goes on after the error, as `session_pr_create` can.
    expect(compileOutcomeOfError(thrown)).toEqual(FAILED);
  });
});

describe("session_commit", () => {
  const SESSION = "committed";
  const provider = (workdir: string) =>
    new FakeSessionProvider({ initialSessions: [record(SESSION)], sessionWorkdir: workdir });

  /**
   * A workspace whose merge of main stopped on a conflict that is now resolved, not committed.
   * `resolution` changes the workspace further. The large deletions of the gate tests are made
   * there and not on main: the gate no longer counts what main itself removed (mt#6371).
   */
  async function resolvedMerge(
    options: Parameters<typeof workspaceWithRemote>[0],
    resolution: (dir: string) => void
  ): Promise<string> {
    const { workspace, advanceMain } = workspaceWithRemote(options);
    write(workspace, CONFLICTED, "from the task\n");
    commitAll(workspace, "task changes the shared file");
    git(workspace, PUSH_TASK);
    advanceMain((dir) => write(dir, CONFLICTED, "from main\n"));
    git(workspace, "fetch --quiet origin");
    expect(() => git(workspace, "merge origin/main")).toThrow();
    expect(await isMergeInProgress(workspace, createGitService())).toBe(true);
    write(workspace, CONFLICTED, "resolved\n");
    resolution(workspace);
    return workspace;
  }

  test("the commit that finishes a merge compiles, and its result carries the outcome", async () => {
    const workspace = await resolvedMerge({}, () => {});
    const { mergeInProgress, compile } = notingCompile(FAILED);

    const result = await sessionCommit(
      {
        session: SESSION,
        message: MERGE_MESSAGE,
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
    expect(git(workspace, COUNT_MERGES).trim()).toBe("1");
  });

  test("a gate that throws after the merge commit landed still compiles, and its error says so", async () => {
    const many = DEFAULT_MASS_DELETION_THRESHOLD + 1;
    const workspace = await resolvedMerge({ manyFiles: many }, (dir) =>
      rmSync(join(dir, "many"), { recursive: true })
    );
    const { mergeInProgress, compile } = notingCompile({
      status: "compiled",
      changedFiles: [OUTPUT],
    });

    let thrown: unknown;
    try {
      await sessionCommit(
        {
          session: SESSION,
          message: MERGE_MESSAGE,
          all: true,
          compileCheckout: compile,
        },
        provider(workspace)
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(MassDeletionGuardError);
    expect(git(workspace, COUNT_MERGES).trim()).toBe("1");
    expect(mergeInProgress).toEqual([false]);
    expect((thrown as Error).message).toContain("mass-deletion sanity threshold");
    expect((thrown as Error).message).toContain(`left uncommitted: ${OUTPUT}`);
  });

  /** A workspace whose merge commit has landed and was then refused by the mass-deletion gate. */
  async function refusedMerge(): Promise<string> {
    const many = DEFAULT_MASS_DELETION_THRESHOLD + 1;
    const workspace = await resolvedMerge({ manyFiles: many }, (dir) =>
      rmSync(join(dir, "many"), { recursive: true })
    );
    const refused = sessionCommit(
      {
        session: SESSION,
        message: MERGE_MESSAGE,
        all: true,
        compileCheckout: notingCompile(FAILED).compile,
      },
      provider(workspace)
    );
    await expect(refused).rejects.toBeInstanceOf(MassDeletionGuardError);
    expect(git(workspace, COUNT_MERGES).trim()).toBe("1");
    return workspace;
  }

  const retry = (workspace: string, compile: CompileCheckout) =>
    sessionCommit(
      {
        session: SESSION,
        message: "chore(mt#1): retry after the gate",
        all: true,
        overrideReason: "made-up reason: these files were removed on purpose",
        compileCheckout: compile,
      },
      provider(workspace)
    );

  test("a retry on a clean tree, after a gate refused the merge commit, reports a compile", async () => {
    const workspace = await refusedMerge();
    expect(git(workspace, STATUS)).toBe("");
    const { mergeInProgress, compile } = notingCompile(FAILED);

    const result = await retry(workspace, compile);

    // A failed compile is a warning on the retry too: the push still completes.
    expect(result).toMatchObject({ success: true, resumedPush: true, pushed: true });
    expect(mergeInProgress).toEqual([false]);
    expect(result.compile).toEqual(FAILED);

    // The merge is on the remote now, so there is nothing left to report.
    const again = await retry(workspace, compile);
    expect(again.compile).toBeUndefined();
    expect(mergeInProgress).toHaveLength(1);
  });

  test("a retry that commits what was left changed reports a compile as well", async () => {
    const workspace = await refusedMerge();
    write(workspace, OUTPUT, GENERATED_FROM_MAIN);
    const { mergeInProgress, compile } = notingCompile(COMPILED);

    const result = await retry(workspace, compile);

    expect(result).toMatchObject({ success: true, pushed: true });
    expect(result.resumedPush).toBeUndefined();
    expect(mergeInProgress).toEqual([false]);
    expect(result.compile).toEqual(COMPILED);
  });

  test("a retry that cannot ask the remote pushes nothing, and still reports a compile", async () => {
    const workspace = await refusedMerge();
    git(workspace, `remote set-url origin "${join(workspace, "no-such-remote")}"`);
    const { mergeInProgress, compile } = notingCompile(FAILED);

    const result = await retry(workspace, compile);

    expect(result).toMatchObject({ nothingToCommit: true, pushed: false, pushState: "unknown" });
    expect(mergeInProgress).toEqual([false]);
    expect(result.compile).toEqual(FAILED);
  });

  test("without remote-tracking refs, an old merge does not make an ordinary commit compile", async () => {
    const { workspace } = workspaceWithRemote();
    git(workspace, "checkout --quiet -b side");
    write(workspace, "side.txt", "side\n");
    commitAll(workspace, "side");
    git(workspace, "checkout --quiet task");
    git(workspace, "merge --quiet --no-ff --no-edit side");
    git(workspace, "remote remove origin");
    write(workspace, "ordinary.txt", "ordinary\n");
    const { mergeInProgress, compile } = notingCompile(FAILED);

    const result = await retry(workspace, compile);

    expect(git(workspace, COUNT_MERGES).trim()).toBe("1");
    expect(result.success).toBe(true);
    expect(mergeInProgress).toEqual([]);
    expect(result.compile).toBeUndefined();
  });

  test("an ordinary commit does not compile", async () => {
    const { workspace } = workspaceWithRemote();
    git(workspace, PUSH_TASK);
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
