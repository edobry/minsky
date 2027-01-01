/**
 * Tests for refreshDependenciesIfLockfileChanged (mt#2821).
 *
 * Simulates a lockfile-changing rebase by diffing two commit SHAs whose
 * changed-file set includes bun.lock / package.json, and verifies the
 * install functions are invoked with the session workdir — closing the
 * "3 parallel sessions failed with Cannot find module ... until manual bun
 * install" gap (conversation c01f89af) without requiring a live git repo or
 * a real package-manager install.
 */
import { describe, expect, test, mock } from "bun:test";
import {
  refreshDependenciesIfLockfileChanged,
  buildInstallCommandLabel,
  type DependencyInstallDeps,
  updateSessionImpl,
  type UpdateSessionDependencies,
} from "./session-update-operations";
import { beginFallback, readFallbackSetup, type FallbackFiles } from "./clove/fallback";
import { confirmRevision } from "./clove/completion";
import type { GitServiceInterface } from "../git";
import { ConflictSeverity, ConflictType } from "../git/conflict-detection-types";
import { ConflictDetectionService } from "../git/conflict-detection";
import { FakeGitService } from "../git/fake-git-service";
import { FakeSessionProvider } from "./fake-session-provider";
import { SessionUpdateParametersSchema } from "../schemas/session-schemas";

const NEEDS_INSTALL = "needs-install";
const NEEDS_VERIFICATION = "needs-verification";
const WORKDIR = "/tmp/session-workdir";
const PRE_SHA = "aaaaaaa1111111111111111111111111111111";
const POST_SHA = "bbbbbbb2222222222222222222222222222222";
const NESTED_REVIEWER_PATH = "services/reviewer";

function makeGitService(opts: {
  postSha?: string;
  diffFiles?: string[];
  rejectRevParse?: boolean;
  rejectDiff?: boolean;
}): GitServiceInterface {
  const execInRepository = mock(async (_workdir: string, command: string): Promise<string> => {
    if (command === "git rev-parse HEAD") {
      if (opts.rejectRevParse) {
        throw new Error("git rev-parse failed");
      }
      return `${opts.postSha ?? POST_SHA}\n`;
    }
    if (command.startsWith("git diff --name-only")) {
      if (opts.rejectDiff) {
        throw new Error("git diff failed");
      }
      return `${(opts.diffFiles ?? []).join("\n")}\n`;
    }
    throw new Error(`Unexpected command in test fake: ${command}`);
  });

  return { execInRepository } as unknown as GitServiceInterface;
}

function makeInstallDeps(opts: {
  installSuccess?: boolean;
  installError?: string;
  nestedResults?: Array<{ path: string; success: boolean; error?: string }>;
  detectedManager?: "bun" | "npm" | "yarn" | "pnpm" | undefined;
}): {
  deps: DependencyInstallDeps;
  installDependencies: ReturnType<typeof mock>;
  detectPackageManager: ReturnType<typeof mock>;
  cli: ReturnType<typeof mock>;
} {
  const installDependencies = mock(async (_repoPath: string, _options?: unknown) => {
    if (opts.installSuccess === false) {
      return { success: false, error: opts.installError ?? "install failed" };
    }
    return { success: true, output: "" };
  });

  const installNestedDependencies = mock(async (_repoPath: string, _options?: unknown) => {
    const results = opts.nestedResults ?? [];
    return {
      attempted: results.length,
      succeeded: results.filter((r) => r.success).length,
      failed: results.filter((r) => !r.success).length,
      results,
    };
  });

  const detectPackageManager = mock((_repoPath: string) => opts.detectedManager ?? "bun");
  const cli = mock((_message: string) => {});

  return {
    deps: {
      installDependencies,
      installNestedDependencies,
      detectPackageManager,
      cli,
    } as unknown as DependencyInstallDeps,
    installDependencies,
    detectPackageManager,
    cli,
  };
}

describe("managed workspace dependency refresh", () => {
  const before = "a".repeat(40);
  const after = "b".repeat(40);
  const git = () => makeGitService({ postSha: after });

  const sessionId = "0db45206-9982-4e04-87fb-e8a3fc1f3052";
  const branch = "task/mt-999";
  const repository = "https://github.com/edobry/minsky.git";
  const params = SessionUpdateParametersSchema.parse({ sessionId, noPush: true });

  function workspace() {
    const sessionDB = new FakeSessionProvider({
      initialSessions: [
        {
          sessionId,
          repoUrl: repository,
          repoName: "minsky",
          branch,
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    });
    sessionDB.getSessionWorkdir = async () => WORKDIR;
    const gitService = new FakeGitService({ defaultBranch: branch });
    let head = before;
    const read = gitService.execInRepository.bind(gitService);
    gitService.execInRepository = async (path, command) => {
      if (command === "git rev-parse HEAD") return head;
      if (command === "git rev-parse stash@{0}") return "";
      return read(path, command);
    };
    const merge = mock(async () => {
      head = after;
      return {
        updated: true,
        skipped: false,
        workdir: WORKDIR,
        integrationCommit: FakeGitService.originCommit,
      };
    });
    gitService.smartSessionUpdate = merge;
    const verifyTarget = mock(
      async (
        _identity: Parameters<NonNullable<UpdateSessionDependencies["clove"]>["verifyTarget"]>[0]
      ) => {}
    );
    const verify = mock(async (_identity: Parameters<typeof verifyTarget>[0]) => {});
    const complete = mock(async (_commit: string) => {});
    const finishUnready = mock(async (_commit: string) => {});
    const claim = {
      installedCommit: before,
      wasReady: true,
      complete,
      finishUnready,
      confirmOwner: (): Promise<string | undefined> => clove.resume(sessionId, WORKDIR),
      verifyInputs: (identity: Parameters<typeof clove.verifyInputs>[0]) =>
        clove.verifyInputs(identity),
      verify: (identity: Parameters<typeof clove.verifyInputs>[0]) => verify(identity),
      release: mock(() => {}),
    };
    const begin = mock(async () => ({ ...claim }));
    const refresh = mock(
      async (..._args: Parameters<typeof refreshDependenciesIfLockfileChanged>) => ({
        checked: true,
        changed: true,
        installed: true,
      })
    );
    const clove: NonNullable<UpdateSessionDependencies["clove"]> = {
      resume: async () => WORKDIR,
      begin,
      verifyTarget,
      verifyInputs: verify,
      compare: async () => "inputs-changed",
    };
    const deps: UpdateSessionDependencies = {
      sessionDB,
      gitService,
      getCurrentSession: async () => sessionId,
      isManaged: () => true,
      clove,
      refreshDependencies: refresh,
      compileCheckout: async () => ({ status: "compiled" }),
      snapshotWorktree: async () => new Map(),
    };
    const moveHead = (commit: string) => {
      head = commit;
    };
    return {
      deps,
      gitService,
      moveHead,
      clove,
      merge,
      verifyTarget,
      verify,
      refresh,
      begin,
      complete,
      claim,
    };
  }

  test("invalidates before the first mutation and republishes only after successful update", async () => {
    const { deps, begin, complete } = workspace();
    deps.gitService.hasUncommittedChanges = async () => true;
    deps.gitService.stashChanges = async () => {
      expect(begin).toHaveBeenCalledTimes(1);
      expect(complete).not.toHaveBeenCalled();
      return { stashed: false, workdir: WORKDIR };
    };
    await updateSessionImpl(params, deps);
    expect(complete).toHaveBeenCalledWith(after);
  });

  test.each(["fetch", "remote ahead"])(
    "leaves readiness and local edits untouched on %s refusal",
    async (reason) => {
      const { deps, begin, merge } = workspace();
      const stash = mock(async () => ({ stashed: true, workdir: WORKDIR }));
      deps.gitService.hasUncommittedChanges = async () => true;
      deps.gitService.stashChanges = stash;
      if (reason === "fetch") {
        deps.gitService.fetchLatest = async () => {
          throw new Error("fetch refused");
        };
      } else {
        const run = deps.gitService.execInRepository.bind(deps.gitService);
        deps.gitService.execInRepository = async (path, command) => {
          if (command.includes("%(upstream)")) return "refs/remotes/origin/example";
          if (command.startsWith("git rev-list --left-right --count")) return "0 1";
          return run(path, command);
        };
      }

      await expect(updateSessionImpl({ ...params, noPush: false }, deps)).rejects.toThrow(
        reason === "fetch" ? /fetch refused/ : /would orphan/
      );
      expect(begin).not.toHaveBeenCalled();
      expect(stash).not.toHaveBeenCalled();
      expect(merge).not.toHaveBeenCalled();
    }
  );

  test("rechecks an untouched checkout before releasing a failed pre-merge claim", async () => {
    const { deps, verifyTarget, verify, begin, complete, merge } = workspace();
    deps.gitService.hasUncommittedChanges = async () => {
      expect(begin).toHaveBeenCalledTimes(1);
      throw new Error("status failed");
    };

    await expect(updateSessionImpl(params, deps)).rejects.toThrow("status failed");
    expect(merge).not.toHaveBeenCalled();
    // The initial proof checks identity. Only releasing the untouched claim proves the install.
    expect(verifyTarget).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith(before);
  });

  test("an interrupted retry cannot publish readiness through the untouched path", async () => {
    const { deps, claim, complete, merge } = workspace();
    claim.wasReady = false;
    deps.gitService.hasUncommittedChanges = async () => {
      throw new Error("status failed");
    };

    await expect(updateSessionImpl(params, deps)).rejects.toThrow("status failed");
    expect(merge).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(claim.finishUnready).toHaveBeenCalledWith(before);
  });

  test("releases the failed claim after proving a manual commit preserved the install", async () => {
    const { deps, clove, complete, claim } = workspace();
    const installedCommit = "c".repeat(40);
    const compare = mock(async () => "matching-inputs");
    clove.begin = async () => ({ ...claim, installedCommit });
    clove.compare = compare;
    deps.gitService.hasUncommittedChanges = async () => {
      throw new Error("status failed");
    };

    await expect(updateSessionImpl(params, deps)).rejects.toThrow("status failed");
    expect(compare).toHaveBeenCalledWith(WORKDIR, installedCommit, before);
    expect(complete).toHaveBeenCalledWith(before);
  });

  test.each(["verification", "different install", "stash", "merge"])(
    "leaves the claim invalid on an uncertain %s failure",
    async (failure) => {
      const { deps, clove, verify, complete, claim, moveHead } = workspace();
      if (failure === "verification") {
        verify.mockImplementationOnce(async () => {
          throw new Error("edited inputs");
        });
      } else if (failure === "different install") {
        clove.begin = async () => ({ ...claim, installedCommit: after });
      }
      deps.gitService.hasUncommittedChanges = async () => {
        if (failure === "stash") return true;
        if (failure === "merge") return false;
        throw new Error("status failed");
      };
      deps.gitService.stashChanges = async () => {
        throw new Error("stash failed");
      };
      deps.gitService.smartSessionUpdate = async () => {
        // A throw with unchanged HEAD is retryable. Keep this refusal for a moved checkout.
        moveHead(after);
        throw new Error("merge failed");
      };

      await expect(updateSessionImpl(params, deps)).rejects.toThrow(/failed/);
      expect(complete).not.toHaveBeenCalled();
      expect(claim.finishUnready).not.toHaveBeenCalled();
    }
  );

  // mt#6583: a completed error used to strand the copy. Reject re-entry until the claim finishes.
  test.each(["ready", "compile", "lost owner", "merge"])(
    "keeps the profile through restore and releases it on %s",
    async (outcome) => {
      const { deps, clove, claim, gitService, verify } = workspace();
      const pop = localEdit(gitService, true);
      let held = false;
      const release = mock(() => {
        expect(held).toBe(true);
        held = false;
      });
      const check = mock(async () => {
        expect(held).toBe(true);
        return outcome === "lost owner" ? undefined : WORKDIR;
      });
      const publish = mock(async () => {
        expect(held).toBe(true);
        expect(pop).toHaveBeenCalledTimes(1);
      });
      clove.begin = async () => {
        held = true;
        return {
          ...claim,
          confirmOwner: check,
          verifyInputs: verify,
          verify,
          release,
          complete: publish,
          finishUnready: publish,
        };
      };
      clove.verifyInputs = async () => {
        if (held) throw new Error("Clove profile busy");
      };
      clove.resume = async () => {
        if (held) throw new Error("Clove profile busy");
        return WORKDIR;
      };
      if (outcome === "compile") deps.compileCheckout = async () => ({ status: "failed" });
      if (outcome === "merge") {
        gitService.smartSessionUpdate = async () => {
          throw new Error("merge unavailable");
        };
      }
      if (outcome === "merge" || outcome === "lost owner") {
        await expect(updateSessionImpl(params, deps)).rejects.toThrow(
          outcome === "merge" ? /merge unavailable/ : /managed workspace/
        );
      } else {
        const result = await updateSessionImpl(params, deps);
        expect(result.setup?.ready).toBe(outcome === "ready");
        expect(result.stashRestore?.restored).toBe(true);
      }
      expect(check).toHaveBeenCalled();
      expect(pop).toHaveBeenCalledTimes(outcome === "lost owner" ? 0 : 1);
      expect(publish).toHaveBeenCalledTimes(outcome === "lost owner" ? 0 : 1);
      expect(release).toHaveBeenCalledTimes(1);
      expect(held).toBe(false);
    }
  );

  const alreadyMerged = async () => ({
    workdir: WORKDIR,
    updated: false,
    skipped: true,
    reason: "already in base",
  });

  function failedFallback(reason: string, end = true, checkTarget = async () => {}) {
    const { gitService, deps, merge } = workspace();
    let stored: string | undefined;
    const files: FallbackFiles = {
      read: () => stored,
      create: (_, raw) => {
        stored = raw;
      },
      replace: (_, expected, next) => {
        if (stored !== JSON.stringify(expected)) throw new Error("Unexpected receipt");
        stored = JSON.stringify(next);
      },
    };
    const finish = beginFallback(sessionId, WORKDIR, files);
    if (end) finish({ source: "ordinary", ready: reason === "image", reason });
    const target = mock(checkTarget);
    const verify = mock(async () => {});
    deps.isManaged = () => false;
    const verifyHead = mock(async () => {});
    deps.fallback = { files, verifyHead, verifyTarget: target, verify };
    gitService.smartSessionUpdate = alreadyMerged;
    const installer = makeInstallDeps({});
    deps.refreshDependencies = (dir, git, initial, _, env, compare, repair) =>
      refreshDependenciesIfLockfileChanged(dir, git, initial, installer.deps, env, compare, repair);
    return {
      deps,
      gitService,
      merge,
      target,
      verifyHead,
      verify,
      installer,
      status: () => readFallbackSetup(sessionId, WORKDIR, files),
    };
  }

  test.each(["install", "nested", "compile"])(
    "repairs an ordinary fallback after %s failure even on unchanged HEAD",
    async (reason) => {
      const { deps, target, verify, installer, status } = failedFallback(reason);
      deps.compileCheckout = async () => {
        expect(status()?.ready).toBe(false);
        return { status: "compiled" };
      };
      const result = await updateSessionImpl(params, deps);
      expect(result.setup).toMatchObject({ source: "ordinary", ready: true });
      expect(status()).toMatchObject({ source: "ordinary", ready: true });
      expect(installer.installDependencies).toHaveBeenCalledTimes(1);
      expect(installer.deps.installNestedDependencies).toHaveBeenCalledTimes(1);
      expect(target).toHaveBeenCalled();
      expect(verify).toHaveBeenCalled();
    }
  );

  test.each(["pending", "target", "verification"])(
    "an update never certifies a fallback with %s state",
    async (reason) => {
      const { deps, installer, status } = failedFallback(reason, reason !== "pending");
      await expect(updateSessionImpl(params, deps)).rejects.toThrow(/fallback/i);
      expect(installer.installDependencies).not.toHaveBeenCalled();
      expect(status()).toMatchObject({ ready: false, reason });
    }
  );

  test("an ordinary repair stays retryable across a reported merge conflict", async () => {
    let merging = false;
    const checkTarget = async () => {
      if (merging) throw new Error("Resolve and commit the pending merge");
    };
    const { deps, gitService, target, verifyHead, status, installer } = failedFallback(
      "install",
      true,
      checkTarget
    );
    const healthy = gitService.smartSessionUpdate;
    gitService.smartSessionUpdate = async () => {
      merging = true;
      return {
        workdir: WORKDIR,
        updated: false,
        skipped: false,
        conflictedFiles: ["package.json"],
        conflictDetails: "merge conflict",
      };
    };
    await expect(updateSessionImpl(params, deps)).rejects.toThrow(/conflict/i);
    expect(status()).toMatchObject({ ready: false, reason: "install" });
    expect(verifyHead).toHaveBeenCalledTimes(1);
    // The update reports a public verification error when the target rejects the open merge.
    const priorChecks = target.mock.calls.length;
    await expect(updateSessionImpl(params, deps)).rejects.toThrow(
      /Cannot verify managed workspace/
    );
    expect(target).toHaveBeenCalledTimes(priorChecks + 1);
    expect(status()).toMatchObject({ ready: false, reason: "install" });
    expect(installer.installDependencies).not.toHaveBeenCalled();

    merging = false;
    gitService.smartSessionUpdate = healthy;
    expect((await updateSessionImpl(params, deps)).setup?.ready).toBe(true);
    expect(status()?.ready).toBe(true);
  });

  test.each(["install", "nested", "compile", "refresh", "verification"])(
    "a ready fallback with a later %s failure stays unavailable until repaired",
    async (failure) => {
      const { deps, status, installer } = failedFallback("image");
      expect(status()?.ready).toBe(true);
      const refresh = deps.refreshDependencies;
      const verify = deps.fallback?.verify;
      let during: boolean | undefined;
      deps.refreshDependencies = async () => {
        during = status()?.ready;
        if (failure === "refresh") throw new Error("Refresh failed");
        return {
          checked: true,
          changed: true,
          installed: failure !== "install",
          nestedFailedPaths: failure === "nested" ? [NESTED_REVIEWER_PATH] : undefined,
        };
      };
      if (failure === "verification" && deps.fallback) {
        deps.fallback.verify = async (...args) => {
          if (during === false) throw new Error("Verification failed");
          await verify?.(...args);
        };
      }
      deps.compileCheckout = async () =>
        failure === "compile" ? { status: "failed" } : { status: "compiled" };
      const result = await updateSessionImpl(params, deps);
      expect(during).toBe(false);
      expect(result.setup).toMatchObject({ source: "ordinary", ready: false, reason: failure });
      expect(status()?.ready).toBe(false);

      deps.refreshDependencies = refresh;
      if (verify && deps.fallback) deps.fallback.verify = verify;
      deps.compileCheckout = async () => ({ status: "compiled" });
      expect((await updateSessionImpl(params, deps)).setup?.ready).toBe(true);
      expect(installer.installDependencies).toHaveBeenCalledTimes(1);
      expect(status()?.ready).toBe(true);
    }
  );

  test("a failed repair stays unavailable and can be repaired later", async () => {
    const { deps, status } = failedFallback("compile");
    deps.compileCheckout = async () => ({ status: "failed" });
    const failed = await updateSessionImpl(params, deps);
    expect(failed.setup).toMatchObject({ ready: false, reason: "compile" });
    expect(status()?.ready).toBe(false);
    deps.compileCheckout = async () => ({ status: "compiled" });
    expect((await updateSessionImpl(params, deps)).setup?.ready).toBe(true);
    expect(status()?.ready).toBe(true);
  });

  function retryableWorkspace() {
    const fixture = workspace();
    const { clove, deps } = fixture;
    let state = "ready";
    let incomplete = false;
    let installedCommit = before;
    const complete = mock(async (commit: string) => {
      installedCommit = commit;
      incomplete = false;
      state = "ready";
    });
    const finishUnready = mock(async (commit: string, outcome = "verified") => {
      if (outcome === "verified") installedCommit = commit;
      if (outcome !== "preserve") incomplete = outcome === "incomplete";
      state = incomplete ? NEEDS_INSTALL : NEEDS_VERIFICATION;
    });
    const begin = mock(async () => {
      if (state === "updating") throw new Error("Previous update still owns the copy");
      const wasReady = state === "ready";
      const needsInstall = state === NEEDS_INSTALL;
      state = "updating";
      return {
        ...fixture.claim,
        installedCommit,
        wasReady,
        ...(needsInstall && { needsInstall }),
        finishUnready,
        complete,
      };
    });
    clove.begin = begin;
    const retry = async () => {
      deps.gitService.smartSessionUpdate = alreadyMerged;
      const result = await updateSessionImpl(params, deps);
      expect(result.setup?.ready).toBe(true);
      expect(state).toBe("ready");
      expect(begin).toHaveBeenCalledTimes(2);
    };
    return { ...fixture, begin, state: () => state, finishUnready, complete, retry };
  }

  // mt#6583: all of these failures used to strand a ready copy in "updating".
  // A failed call can record a retry only on its original checkout, after a safe restore.
  function localEdit(gitService: FakeGitService, stashed: boolean) {
    gitService.hasUncommittedChanges = async () => stashed;
    gitService.stashChanges = async () => ({ workdir: WORKDIR, stashed: true });
    const pop = mock(async () => ({ workdir: WORKDIR, stashed: true }));
    gitService.popStash = pop;
    return pop;
  }

  const failOnce = (message: string) => async (): Promise<never> => {
    throw new Error(message);
  };

  test.each(["merged", "fetch", "install", "drift"])(
    "a failed fallback restore after %s permits retry only on the verified checkout",
    async (phase) => {
      const { deps, gitService, merge, verifyHead, status } = failedFallback("image");
      localEdit(gitService, true).mockImplementationOnce(failOnce("conflict"));
      const read = gitService.execInRepository.bind(gitService);
      const conflicts = ["local.ts", ""];
      gitService.execInRepository = async (dir, cmd) => {
        if (cmd === "git rev-parse stash@{0}") return after;
        if (cmd.startsWith("git stash list")) return `stash@{0} ${after} saved`;
        if (cmd.includes("--diff-filter=U")) return conflicts.shift() ?? "";
        if (cmd.startsWith("git reset")) return "";
        return read(dir, cmd);
      };
      if (phase === "drift") verifyHead.mockImplementationOnce(failOnce("changed HEAD"));
      const refresh = deps.refreshDependencies;
      if (phase === "install")
        deps.refreshDependencies = async () => ({ checked: true, changed: true, installed: false });
      gitService.smartSessionUpdate = merge;
      if (phase === "fetch") merge.mockImplementationOnce(failOnce("fetch failed"));
      const update = updateSessionImpl(params, deps);
      if (phase === "fetch") await expect(update).rejects.toThrow("fetch failed");
      else expect((await update).stashRestore).toMatchObject({ restored: false, rolledBack: true });
      expect(status()).toMatchObject({
        ready: false,
        reason: phase === "drift" ? "pending" : "install",
      });
      expect(verifyHead).toHaveBeenCalledTimes(1);
      if (phase === "drift") return;
      // The worker has resolved the saved edits. No additional merge is required.
      localEdit(gitService, false);
      gitService.smartSessionUpdate = alreadyMerged;
      deps.refreshDependencies = refresh;
      expect((await updateSessionImpl(params, deps)).setup?.ready).toBe(true);
    }
  );

  test.each([
    ["verify", false],
    ["verify", true],
    ["fetch", false],
    ["fetch", true],
    ["force", false],
  ] as const)(
    "a failed %s before merge permits repair and retry (stash %s)",
    async (phase, stashed) => {
      const { deps, clove, gitService, merge, state, retry, refresh, finishUnready, complete } =
        retryableWorkspace();
      const pop = localEdit(gitService, stashed);
      const verify = clove.verifyInputs;
      const error = new Error(`failed ${phase} before merge`);
      const fetchBase = mock(async () => {
        throw error;
      });
      if (phase === "verify") {
        clove.verifyInputs = async () => {
          throw error;
        };
      } else if (phase === "fetch") {
        // smartSessionUpdate fetches the base again, after the update claimed the copy.
        const ignoreLog = () => {};
        const detector = new ConflictDetectionService({
          gitFetchWithTimeout: fetchBase,
          execAsync: async () => {
            throw new Error("Unexpected Git command after the failed fetch");
          },
          log: { debug: ignoreLog, warn: ignoreLog, error: ignoreLog },
        });
        gitService.smartSessionUpdate = detector.smartSessionUpdate.bind(detector);
      } else {
        gitService.mergeBranch = async () => {
          throw error;
        };
      }
      await expect(
        updateSessionImpl({ ...params, force: phase === "force" }, deps)
      ).rejects.toThrow(phase === "force" ? "Forced merge failed" : error.message);
      expect(fetchBase).toHaveBeenCalledTimes(phase === "fetch" ? 1 : 0);
      expect(merge).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
      expect(pop).toHaveBeenCalledTimes(stashed ? 1 : 0);
      expect(complete).not.toHaveBeenCalled();
      expect(state()).toBe(NEEDS_VERIFICATION);
      expect(finishUnready).toHaveBeenCalledTimes(1);
      expect(finishUnready).toHaveBeenCalledWith(before, "preserve");

      clove.verifyInputs = verify;
      gitService.hasUncommittedChanges = async () => false;
      await retry();
      expect(refresh.mock.calls[0]?.[2]).toBe(before);
      expect(pop).toHaveBeenCalledTimes(stashed ? 1 : 0);
    }
  );

  test.each(["clean", "stashed", "noStash", "force"])(
    "retry reinstalls after verification rejects the merged install (%s)",
    async (mode) => {
      const { deps, gitService, state, retry, verify, refresh, finishUnready, complete, moveHead } =
        retryableWorkspace();
      const stashed = mode === "stashed";
      const pop = localEdit(gitService, stashed);
      gitService.mergeBranch = async () => {
        moveHead(after);
        return { workdir: WORKDIR, merged: true, conflicts: false };
      };
      verify
        .mockImplementationOnce(async () => {})
        .mockImplementationOnce(async () => {
          throw new Error("Dependency probe failed");
        });
      const result = await updateSessionImpl(
        { ...params, force: mode === "force", noStash: mode === "noStash" },
        deps
      );
      expect(result.setup).toEqual({ source: "clove", ready: false, reason: "verification" });
      expect(complete).not.toHaveBeenCalled();
      expect(pop).toHaveBeenCalledTimes(stashed ? 1 : 0);
      expect(state()).toBe(NEEDS_INSTALL);
      expect(finishUnready).toHaveBeenCalledTimes(1);
      expect(finishUnready).toHaveBeenCalledWith(after, "incomplete");

      gitService.hasUncommittedChanges = async () => false;
      refresh.mockClear();
      await retry();
      expect(refresh.mock.calls[0]?.[2]).toBe(before);
      expect(refresh.mock.calls[0]?.[6]).toBe(true);
    }
  );

  test("a lost mount before restore leaves both the claim and the saved edit alone", async () => {
    const { deps, clove, gitService, state, verify, finishUnready, complete } =
      retryableWorkspace();
    const pop = localEdit(gitService, true);
    const compile = mock(async () => ({ status: "compiled" as const }));
    deps.compileCheckout = compile;
    verify
      .mockImplementationOnce(async () => {})
      .mockImplementationOnce(async () => {
        clove.resume = async () => undefined;
        throw new Error("The allocation changed");
      });

    await expect(updateSessionImpl(params, deps)).rejects.toThrow(
      /Cannot confirm managed workspace/
    );
    expect(pop).not.toHaveBeenCalled();
    expect(compile).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(finishUnready).not.toHaveBeenCalled();
    expect(state()).toBe("updating");
  });

  test("a failed restore after the second fetch fails cannot release a claim", async () => {
    const { deps, gitService, state, finishUnready, complete } = retryableWorkspace();
    const pop = localEdit(gitService, true);
    pop.mockImplementationOnce(failOnce("Failed to restore saved edits"));
    gitService.smartSessionUpdate = async () => {
      throw new Error("Failed to fetch the base");
    };

    await expect(updateSessionImpl(params, deps)).rejects.toThrow("Failed to fetch the base");
    expect(pop).toHaveBeenCalledTimes(1);
    expect(complete).not.toHaveBeenCalled();
    expect(finishUnready).not.toHaveBeenCalled();
    expect(state()).toBe("updating");
  });

  test.each(["reported", "forced", "predicted"])(
    "rechecks the original install after a %s conflict is resolved and committed",
    async (kind) => {
      const { deps, state, retry, refresh, moveHead, finishUnready } = retryableWorkspace();
      deps.gitService.smartSessionUpdate = async () => ({
        updated: false,
        skipped: false,
        workdir: WORKDIR,
        conflictDetails: "merge conflict",
        conflictedFiles: kind === "reported" ? ["package.json"] : [],
      });
      deps.gitService.mergeBranch = async () => ({
        workdir: WORKDIR,
        merged: false,
        conflicts: true,
      });
      await expect(
        updateSessionImpl({ ...params, force: kind === "forced" }, deps)
      ).rejects.toThrow(/conflict/i);
      expect(state()).toBe(NEEDS_VERIFICATION);
      expect(finishUnready).toHaveBeenCalledWith(before, "preserve");
      expect(refresh).not.toHaveBeenCalled();

      moveHead(after);
      await retry();
      expect(refresh.mock.calls[0]?.[2]).toBe(before);
    }
  );

  test("a failed publication restores once and permits another update without repeating the push", async () => {
    const { deps, state, retry, gitService, complete } = retryableWorkspace();
    const pop = localEdit(gitService, true);
    gitService.setPushOutcomes([
      { pushed: false, pushState: "unknown", pushUnconfirmed: true, pushDetail: "unconfirmed" },
    ]);
    const compile = mock(async () => ({ status: "compiled" as const }));
    deps.compileCheckout = compile;
    await expect(updateSessionImpl({ ...params, noPush: false }, deps)).rejects.toThrow(
      /pushState: unknown/
    );
    expect(pop).toHaveBeenCalledTimes(1);
    expect(compile).toHaveBeenCalledTimes(1);
    expect(state()).toBe("ready");
    expect(complete).toHaveBeenCalledWith(after);
    gitService.hasUncommittedChanges = async () => false;
    await retry();
    expect(gitService.pushedCalls).toHaveLength(1);
  });

  test("a failed restore still blocks retry after a failed push", async () => {
    const { deps, gitService, state, finishUnready, complete } = retryableWorkspace();
    localEdit(gitService, true);
    gitService.popStash = async () => {
      throw new Error("Cannot restore");
    };
    gitService.setPushOutcomes([
      { pushed: false, pushState: "unknown", pushUnconfirmed: true, pushDetail: "unconfirmed" },
    ]);
    await expect(updateSessionImpl({ ...params, noPush: false }, deps)).rejects.toThrow(
      /pushState: unknown/
    );
    expect(gitService.pushedCalls).toHaveLength(1);
    expect(state()).toBe("updating");
    expect(finishUnready).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  test.each(["compile", "skipped", "install", "nested", "comparison", "refresh"])(
    "an update that failed at %s can retry without a new merge",
    async (reason) => {
      const { deps, state, retry, refresh, finishUnready } = retryableWorkspace();
      const compile = reason === "compile" || reason === "skipped";
      if (compile) {
        deps.compileCheckout = async () =>
          reason === "compile"
            ? { status: "failed" }
            : {
                status: "compiled",
                skippedSources: [{ kind: "rule", name: "local", reason: "unreadable" }],
              };
      } else {
        deps.refreshDependencies = async () => {
          if (reason === "refresh") throw new Error("temporary registry failure");
          return {
            checked: reason !== "comparison",
            changed: reason !== "comparison",
            installed: reason === "nested",
            nestedFailedPaths: reason === "nested" ? [NESTED_REVIEWER_PATH] : undefined,
          };
        };
      }
      const result = await updateSessionImpl(params, deps);
      expect(result.setup).toEqual({
        source: "clove",
        ready: false,
        reason: compile ? "compile" : reason,
      });
      const incomplete = !compile && reason !== "comparison";
      expect(state()).toBe(incomplete ? NEEDS_INSTALL : NEEDS_VERIFICATION);
      if (compile) expect(finishUnready).toHaveBeenCalledWith(after);
      else
        expect(finishUnready).toHaveBeenCalledWith(after, incomplete ? "incomplete" : "preserve");

      deps.compileCheckout = async () => ({ status: "compiled" });
      refresh.mockClear();
      deps.refreshDependencies = refresh;
      await retry();
      expect(refresh.mock.calls[0]?.[2]).toBe(compile ? after : before);
    }
  );

  test.each([before, after])(
    "repairs a partial install even with matching inputs at %s",
    async (head) => {
      const { deps, state, retry, moveHead, clove } = retryableWorkspace();
      deps.refreshDependencies = async () => ({ checked: true, changed: true, installed: false });
      await updateSessionImpl(params, deps);
      expect(state()).toBe(NEEDS_INSTALL);
      moveHead(head);
      const installer = makeInstallDeps({});
      const compare = mock(async () => "matching-inputs");
      clove.compare = compare;
      deps.refreshDependencies = (dir, service, from, _install, env, compareInputs, reinstall) =>
        refreshDependenciesIfLockfileChanged(
          dir,
          service,
          from,
          installer.deps,
          env,
          compareInputs,
          reinstall
        );
      await retry();
      expect(compare).toHaveBeenCalledWith(WORKDIR, before, head);
      expect(installer.installDependencies).toHaveBeenCalledTimes(1);
    }
  );

  test.each([false, true])(
    "a damaged install stays repairable if pre-merge verification refuses it (stash %s)",
    async (stashed) => {
      const { deps, gitService, clove, merge, refresh, state, finishUnready } =
        retryableWorkspace();
      deps.refreshDependencies = async () => ({ checked: true, changed: true, installed: false });
      await updateSessionImpl(params, deps);
      expect(state()).toBe(NEEDS_INSTALL);
      const installed = clove.verifyInputs;
      clove.verifyInputs = async () => {
        throw new Error("missing dependency");
      };
      deps.refreshDependencies = refresh;
      const pop = localEdit(gitService, stashed);
      await expect(updateSessionImpl(params, deps)).rejects.toThrow("missing dependency");
      expect(pop).toHaveBeenCalledTimes(stashed ? 1 : 0);
      expect(merge).toHaveBeenCalledTimes(1);
      expect(refresh).not.toHaveBeenCalled();
      expect(finishUnready).toHaveBeenLastCalledWith(after, "preserve");
      expect(state()).toBe(NEEDS_INSTALL);

      // The worker repaired the unsafe path. A verified refresh is still mandatory.
      clove.verifyInputs = installed;
      deps.gitService.hasUncommittedChanges = async () => false;
      const result = await updateSessionImpl(params, deps);
      expect(result.setup?.ready).toBe(true);
      expect(refresh.mock.calls[0]?.[6]).toBe(true);
      expect(state()).toBe("ready");
    }
  );

  const manifest = "package.json";
  const source = "source.ts";
  test.each([
    [manifest, false],
    [manifest, true],
    [source, false],
  ] as const)(
    "stashes the initial %s edit (staged %s) and verifies it after a source-only merge",
    async (editedPath, staged) => {
      const { deps, clove, merge, begin, finishUnready, complete, state } = retryableWorkspace();
      const files = [manifest, "bun.lock", "bunfig.toml"];
      const emptyBlob = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
      const edit = JSON.stringify({ dependencies: { missing: "1.0.0" } });
      const restored = new Map<string, string>([[editedPath, edit]]);
      let inIndex = staged;
      let saved: string | undefined;
      deps.gitService.hasUncommittedChanges = async () => restored.has(editedPath);
      deps.gitService.stashChanges = async () => {
        expect(begin).toHaveBeenCalledTimes(1);
        saved = restored.get(editedPath);
        restored.delete(editedPath);
        inIndex = false;
        return { workdir: WORKDIR, stashed: true };
      };
      deps.gitService.popStash = async () => {
        if (saved === undefined) throw new Error("No saved edit");
        restored.set(editedPath, saved);
        return { workdir: WORKDIR, stashed: true };
      };
      deps.refreshDependencies = async () => ({ checked: true, changed: false, installed: false });
      clove.verifyInputs = async (input) => {
        const git = async (verb: string) => {
          if (verb === "rev-parse") return input.commit;
          if (verb === "symbolic-ref") return `refs/heads/${branch}\n`;
          if (verb === "remote") return `${repository}\n`;
          if (verb === "ls-tree")
            return files.map((name) => `100644 blob ${emptyBlob}\t${name}\0`).join("");
          if (verb === "ls-files")
            return files
              .map(
                (name) =>
                  `100644 ${inIndex && name === editedPath ? before : emptyBlob} 0\t${name}\0`
              )
              .join("");
          throw new Error("Unexpected repository read");
        };
        await confirmRevision(WORKDIR, input, false, git, undefined, {
          entries: async () => [...files, source].map((name) => ({ name, kind: "file" })),
          read: async (path) => ({
            mode: 0o644,
            bytes: new TextEncoder().encode(restored.get(path.slice(WORKDIR.length + 1)) ?? ""),
          }),
        });
      };

      // The restored edit must pass the same file proof after full output verification.
      const beginUpdate = clove.begin;
      clove.begin = async (input) => ({
        ...(await beginUpdate(input)),
        verify: clove.verifyInputs,
      });
      const result = await updateSessionImpl(params, deps);
      expect(result.stashRestore?.restored).toBe(true);
      expect(merge).toHaveBeenCalledTimes(1);
      expect(saved).toBe(edit);
      expect(restored.get(editedPath)).toBe(edit);
      if (editedPath === manifest) {
        expect(result.setup).toEqual({ source: "clove", ready: false, reason: "verification" });
        expect(complete).not.toHaveBeenCalled();
        expect(state()).toBe(NEEDS_VERIFICATION);
        expect(finishUnready).toHaveBeenCalledWith(after);

        // The worker put back the installed manifest. A no-op update can now recheck it.
        restored.delete(editedPath);
        deps.gitService.smartSessionUpdate = alreadyMerged;
        const retry = await updateSessionImpl(params, deps);
        expect(retry.setup).toEqual({ source: "clove", ready: true, reason: "unchanged" });
        expect(state()).toBe("ready");
        expect(complete).toHaveBeenCalledWith(after);
        expect(begin).toHaveBeenCalledTimes(2);
      } else {
        expect(finishUnready).not.toHaveBeenCalled();
        expect(result.setup).toEqual({ source: "clove", ready: true, reason: "unchanged" });
        expect(complete).toHaveBeenCalledWith(after);
      }
    }
  );

  test("refuses a second or interrupted update before a merge", async () => {
    const { deps, clove, merge } = workspace();
    clove.begin = async () => {
      throw new Error("in progress");
    };
    await expect(updateSessionImpl(params, deps)).rejects.toThrow();
    expect(merge).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    "refreshes changed committed inputs before verifying installed outputs (noStash %s)",
    async (noStash) => {
      const { deps, clove, claim, complete, gitService } = workspace();
      const installedCommit = "d".repeat(40);
      const inputs = mock(async () => {});
      const installer = makeInstallDeps({});
      const outputs = mock(async () => {
        if (!installer.installDependencies.mock.calls.length)
          throw new Error("New workspace member has no link before reinstall");
      });
      clove.verifyInputs = inputs;
      clove.begin = async () => ({
        ...claim,
        installedCommit,
        verifyInputs: inputs,
        verify: outputs,
      });
      // A previous conflict is already committed. Nothing further needs to merge.
      gitService.smartSessionUpdate = alreadyMerged;
      const compare = mock(async () => "inputs-changed");
      clove.compare = compare;
      deps.refreshDependencies = (dir, git, initial, _, env, compareInputs, repair) =>
        refreshDependenciesIfLockfileChanged(
          dir,
          git,
          initial,
          installer.deps,
          env,
          compareInputs,
          repair
        );
      const result = await updateSessionImpl({ ...params, noStash }, deps);
      expect(inputs).toHaveBeenCalled();
      expect(compare).toHaveBeenCalledWith(WORKDIR, installedCommit, before);
      expect(installer.installDependencies).toHaveBeenCalledTimes(1);
      expect(installer.deps.installNestedDependencies).toHaveBeenCalledTimes(1);
      expect(outputs).toHaveBeenCalledTimes(1);
      expect(result.setup).toEqual({ source: "clove", ready: true, reason: "refreshed" });
      expect(complete).toHaveBeenCalledWith(before);
    }
  );

  test("uses the completed install as baseline after a manual commit", async () => {
    const { deps, clove, refresh, claim } = workspace();
    const installedCommit = "d".repeat(40);
    clove.begin = async () => ({ ...claim, installedCommit });
    await updateSessionImpl(params, deps);
    expect(refresh).toHaveBeenCalledWith(
      WORKDIR,
      deps.gitService,
      installedCommit,
      undefined,
      undefined,
      deps.clove?.compare
    );
  });

  test("does not invalidate a preview", async () => {
    const { deps, begin, complete } = workspace();
    deps.fetchUpdateBase = async () => "origin/main";
    deps.predictConflicts = async () => ({
      hasConflicts: false,
      conflictType: ConflictType.NONE,
      severity: ConflictSeverity.NONE,
      affectedFiles: [],
      resolutionStrategies: [],
      recoveryCommands: [],
      userGuidance: "",
    });
    await updateSessionImpl({ ...params, dryRun: true }, deps);
    expect(begin).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  test("revalidates a no-op merge before releasing the update", async () => {
    const { deps, complete } = workspace();
    deps.gitService.smartSessionUpdate = alreadyMerged;
    const result = await updateSessionImpl(params, deps);
    expect(result.setup?.ready).toBe(true);
    expect(complete).toHaveBeenCalledWith(before);
  });

  test("checks the owner before mutation and verifies the merged HEAD on the same volume", async () => {
    const { deps, verify, refresh } = workspace();
    const result = await updateSessionImpl(params, deps);
    const expected = { id: sessionId, repository, logicalPath: WORKDIR, branchName: branch };

    expect(verify).toHaveBeenCalledWith({ ...expected, commit: before });
    expect(verify).toHaveBeenCalledWith({ ...expected, commit: after });
    expect(refresh).toHaveBeenCalledWith(
      WORKDIR,
      deps.gitService,
      before,
      undefined,
      undefined,
      deps.clove?.compare
    );
    expect(result.setup).toEqual({ source: "clove", ready: true, reason: "refreshed" });
  });

  test("withholds readiness when an update compiled only some sources", async () => {
    const { deps } = workspace();
    deps.compileCheckout = async () => ({
      status: "compiled",
      skippedSources: [{ kind: "rule", name: "incomplete", reason: "unreadable" }],
    });

    const result = await updateSessionImpl(params, deps);

    expect(result.compile?.skippedSources).toHaveLength(1);
    expect(result.setup).toEqual({ source: "clove", ready: false, reason: "compile" });
  });

  test("never merges into an unconfirmed owner", async () => {
    const { deps, clove, merge, begin } = workspace();
    const fetch = mock(async () => ({ updated: true, workdir: WORKDIR }));
    deps.gitService.fetchLatest = fetch;
    clove.verifyTarget = async () => {
      throw new Error("incomplete");
    };

    await expect(updateSessionImpl(params, deps)).rejects.toThrow(/workspace/i);
    expect(fetch).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(merge).not.toHaveBeenCalled();
  });

  test.each(["force", "noStash"])(
    "requires verified inputs before claiming an update without a stash (%s)",
    async (flag) => {
      const { deps, clove, merge, begin } = workspace();
      clove.verifyInputs = async () => {
        throw new Error("dirty manifest");
      };

      await expect(updateSessionImpl({ ...params, [flag]: true }, deps)).rejects.toThrow(
        /workspace/i
      );
      expect(begin).not.toHaveBeenCalled();
      expect(merge).not.toHaveBeenCalled();
    }
  );

  test("stops if ownership is lost after the merge, before installation or compilation", async () => {
    const { deps, refresh } = workspace();
    if (!deps.clove) throw new Error("Missing workspace checks");
    const compile = mock(async () => ({ status: "compiled" as const }));
    deps.compileCheckout = compile;
    const resume = mock(async () => undefined as string | undefined);
    resume.mockImplementationOnce(async () => WORKDIR);
    deps.clove.resume = resume;

    await expect(updateSessionImpl(params, deps)).rejects.toThrow(/managed workspace/);
    expect(refresh).not.toHaveBeenCalled();
    expect(compile).not.toHaveBeenCalled();
  });

  test.each(["compile", "verification", "install", "nested"])(
    "retains the update and reports a failed %s check",
    async (reason) => {
      const { deps, verify, complete, claim, clove } = workspace();
      if (reason === "compile") deps.compileCheckout = async () => ({ status: "failed" });
      if (reason === "verification") {
        verify
          .mockImplementationOnce(async () => {})
          .mockImplementationOnce(async () => {
            // The ownership check also fails here. A dependency failure alone can be repaired.
            clove.resume = async () => undefined;
            throw new Error("wrong mount");
          });
      }
      if (reason === "install" || reason === "nested") {
        deps.refreshDependencies = async () => ({
          checked: true,
          changed: true,
          installed: reason === "nested",
          nestedFailedPaths: reason === "nested" ? [NESTED_REVIEWER_PATH] : undefined,
        });
      }
      const result = await updateSessionImpl(params, deps);

      expect(complete).not.toHaveBeenCalled();
      // A known setup failure permits a retry. An unverified mount still keeps the claim.
      if (reason === "verification") expect(claim.finishUnready).not.toHaveBeenCalled();
      else if (reason === "compile") expect(claim.finishUnready).toHaveBeenCalledWith(after);
      else expect(claim.finishUnready).toHaveBeenCalledWith(after, "incomplete");
      expect(result.setup).toEqual({ source: "clove", ready: false, reason });
      expect(result.compile?.status).toBe(reason === "compile" ? "failed" : "compiled");
    }
  );

  test("returns the explicit compile result alongside an inconclusive refresh", async () => {
    const { deps } = workspace();
    deps.refreshDependencies = async () => ({ checked: false, changed: false, installed: false });

    const result = await updateSessionImpl(params, deps);

    expect(result.setup).toEqual({ source: "clove", ready: false, reason: "comparison" });
    expect(result.compile?.status).toBe("compiled");
  });

  test("reuses a verified source-only change in place", async () => {
    const { deps, installDependencies } = makeInstallDeps({});
    const compare = mock(async () => "matching-inputs");
    const result = await refreshDependenciesIfLockfileChanged(
      WORKDIR,
      git(),
      before,
      deps,
      undefined,
      compare
    );

    expect(compare).toHaveBeenCalledWith(WORKDIR, before, after);
    expect(result).toEqual({ checked: true, changed: false, installed: false });
    expect(installDependencies).not.toHaveBeenCalled();
  });

  test.each(["inputs-changed", "unsupported-install", "unsupported-tree"])(
    "runs the normal install on the live path for %s and preserves the held compile",
    async (reason) => {
      const { deps, installDependencies } = makeInstallDeps({});
      const env = { HELD: "1" };
      const result = await refreshDependenciesIfLockfileChanged(
        WORKDIR,
        git(),
        before,
        deps,
        env,
        async () => reason
      );

      expect(result).toMatchObject({ checked: true, changed: true, installed: true });
      expect(installDependencies).toHaveBeenCalledTimes(1);
      expect(installDependencies).toHaveBeenCalledWith(WORKDIR, {
        packageManager: "bun",
        quiet: false,
        env,
      });
    }
  );

  test.each(["git-read-failed", "invalid-revision", "profile-mismatch"])(
    "never treats %s as a successful comparison",
    async (reason) => {
      const { deps, installDependencies } = makeInstallDeps({});
      const result = await refreshDependenciesIfLockfileChanged(
        WORKDIR,
        git(),
        before,
        deps,
        undefined,
        async () => reason
      );

      expect(result.checked).toBe(false);
      expect(installDependencies).not.toHaveBeenCalled();
    }
  );
});

describe("refreshDependenciesIfLockfileChanged", () => {
  test("no-op when preUpdateSha is undefined (could not be captured)", async () => {
    const gitService = makeGitService({});
    const { deps, installDependencies } = makeInstallDeps({});

    const result = await refreshDependenciesIfLockfileChanged(WORKDIR, gitService, undefined, deps);

    expect(result).toEqual({ checked: false, changed: false, installed: false });
    expect(installDependencies).not.toHaveBeenCalled();
  });

  test("no-op when HEAD did not move (nothing was pulled)", async () => {
    const gitService = makeGitService({ postSha: PRE_SHA });
    const { deps, installDependencies } = makeInstallDeps({});

    const result = await refreshDependenciesIfLockfileChanged(WORKDIR, gitService, PRE_SHA, deps);

    expect(result.checked).toBe(true);
    expect(result.changed).toBe(false);
    expect(installDependencies).not.toHaveBeenCalled();
  });

  test("no-op when the pulled range changed unrelated files only", async () => {
    const gitService = makeGitService({ diffFiles: ["src/foo.ts", "docs/readme.md"] });
    const { deps, installDependencies } = makeInstallDeps({});

    const result = await refreshDependenciesIfLockfileChanged(WORKDIR, gitService, PRE_SHA, deps);

    expect(result.changed).toBe(false);
    expect(installDependencies).not.toHaveBeenCalled();
  });

  test("simulated lockfile-changing rebase: bun.lock in the pulled range triggers install", async () => {
    const gitService = makeGitService({ diffFiles: ["bun.lock", "src/foo.ts"] });
    const { deps, installDependencies } = makeInstallDeps({
      nestedResults: [{ path: NESTED_REVIEWER_PATH, success: true }],
    });

    const result = await refreshDependenciesIfLockfileChanged(WORKDIR, gitService, PRE_SHA, deps);

    expect(result.checked).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.installed).toBe(true);
    expect(installDependencies).toHaveBeenCalledTimes(1);
    expect(installDependencies).toHaveBeenCalledWith(WORKDIR, {
      quiet: false,
      packageManager: "bun",
    });
  });

  describe("package-manager-agnostic messaging (mt#2821 PR #1976 R1)", () => {
    test("detects the package manager once and threads it into installDependencies (npm project)", async () => {
      const gitService = makeGitService({ diffFiles: ["bun.lock"] });
      const { deps, installDependencies, detectPackageManager } = makeInstallDeps({
        detectedManager: "npm",
      });

      await refreshDependenciesIfLockfileChanged(WORKDIR, gitService, PRE_SHA, deps);

      expect(detectPackageManager).toHaveBeenCalledWith(WORKDIR);
      expect(installDependencies).toHaveBeenCalledWith(WORKDIR, {
        quiet: false,
        packageManager: "npm",
      });
    });

    test("wiring: the running-message and failure-notice both route through the injected cli sink using the pure label (mt#3628)", async () => {
      const gitService1 = makeGitService({ diffFiles: ["bun.lock"] });
      const { deps: runningDeps, cli: runningCli } = makeInstallDeps({ detectedManager: "npm" });
      await refreshDependenciesIfLockfileChanged(WORKDIR, gitService1, PRE_SHA, runningDeps);
      const runningText = runningCli.mock.calls
        .map((call: unknown[]) => String(call[0]))
        .join("\n");
      expect(runningText).toContain("npm install");
      expect(runningText).not.toContain("bun install");

      const gitService2 = makeGitService({ diffFiles: ["bun.lock"] });
      const { deps: failureDeps, cli: failureCli } = makeInstallDeps({
        detectedManager: "npm",
        installSuccess: false,
        installError: "network error",
      });
      await refreshDependenciesIfLockfileChanged(WORKDIR, gitService2, PRE_SHA, failureDeps);
      const failureText = failureCli.mock.calls
        .map((call: unknown[]) => String(call[0]))
        .join("\n");
      expect(failureText).toContain("npm install");
      expect(failureText).not.toContain("bun install");
    });
  });

  describe("buildInstallCommandLabel (pure core, mt#3628 / mt#2821 PR #1976 R1)", () => {
    test("names the detected manager's actual install command (npm)", () => {
      expect(buildInstallCommandLabel("npm")).toBe("`npm install`");
    });

    test("names the detected manager's actual install command (bun)", () => {
      expect(buildInstallCommandLabel("bun")).toBe("`bun install`");
    });

    test("falls back to a generic label when no package manager could be detected", () => {
      const label = buildInstallCommandLabel(undefined);
      expect(label).not.toContain("bun install");
      expect(label.toLowerCase()).toContain("install");
    });
  });

  test("a nested package.json change (not just root) also triggers install", async () => {
    const gitService = makeGitService({ diffFiles: [`${NESTED_REVIEWER_PATH}/package.json`] });
    const { deps, installDependencies } = makeInstallDeps({});

    const result = await refreshDependenciesIfLockfileChanged(WORKDIR, gitService, PRE_SHA, deps);

    expect(result.changed).toBe(true);
    expect(installDependencies).toHaveBeenCalledTimes(1);
  });

  test("root package.json change also triggers install", async () => {
    const gitService = makeGitService({ diffFiles: ["package.json"] });
    const { deps, installDependencies } = makeInstallDeps({});

    const result = await refreshDependenciesIfLockfileChanged(WORKDIR, gitService, PRE_SHA, deps);

    expect(result.changed).toBe(true);
    expect(installDependencies).toHaveBeenCalledTimes(1);
  });

  test("reports install failure without throwing (actionable-notice path)", async () => {
    const gitService = makeGitService({ diffFiles: ["bun.lock"] });
    const { deps } = makeInstallDeps({ installSuccess: false, installError: "network error" });

    const result = await refreshDependenciesIfLockfileChanged(WORKDIR, gitService, PRE_SHA, deps);

    expect(result.changed).toBe(true);
    expect(result.installed).toBe(false);
    expect(result.installError).toBe("network error");
  });

  test("does not attempt nested installs when the root install fails", async () => {
    const gitService = makeGitService({ diffFiles: ["bun.lock"] });
    const installNestedDependencies = mock(async () => ({
      attempted: 0,
      succeeded: 0,
      failed: 0,
      results: [],
    }));
    const failingInstallDependencies = mock(async () => ({
      success: false,
      error: "boom",
    }));
    const deps: DependencyInstallDeps = {
      installDependencies:
        failingInstallDependencies as unknown as DependencyInstallDeps["installDependencies"],
      installNestedDependencies:
        installNestedDependencies as unknown as DependencyInstallDeps["installNestedDependencies"],
      detectPackageManager: mock(
        () => "bun"
      ) as unknown as DependencyInstallDeps["detectPackageManager"],
      cli: () => {},
    };

    await refreshDependenciesIfLockfileChanged(WORKDIR, gitService, PRE_SHA, deps);

    expect(installNestedDependencies).not.toHaveBeenCalled();
  });

  test("reports nested install failures alongside a successful root install", async () => {
    const gitService = makeGitService({ diffFiles: ["bun.lock"] });
    const { deps } = makeInstallDeps({
      nestedResults: [
        { path: NESTED_REVIEWER_PATH, success: false, error: "nested boom" },
        { path: "services/site", success: true },
      ],
    });

    const result = await refreshDependenciesIfLockfileChanged(WORKDIR, gitService, PRE_SHA, deps);

    expect(result.installed).toBe(true);
    expect(result.nestedFailedPaths).toEqual([NESTED_REVIEWER_PATH]);
  });

  test("does not throw when git rev-parse fails (best-effort)", async () => {
    const gitService = makeGitService({ rejectRevParse: true });
    const { deps, installDependencies } = makeInstallDeps({});

    const result = await refreshDependenciesIfLockfileChanged(WORKDIR, gitService, PRE_SHA, deps);

    expect(result.checked).toBe(false);
    expect(installDependencies).not.toHaveBeenCalled();
  });

  test("does not throw when git diff fails (best-effort)", async () => {
    const gitService = makeGitService({ rejectDiff: true });
    const { deps, installDependencies } = makeInstallDeps({});

    const result = await refreshDependenciesIfLockfileChanged(WORKDIR, gitService, PRE_SHA, deps);

    expect(result.checked).toBe(true);
    expect(result.changed).toBe(false);
    expect(installDependencies).not.toHaveBeenCalled();
  });
});
