/**
 * Test for PR Detection Bug Fix
 *
 * Bug: Session PR create command fails to detect existing PRs when invoked with --task parameter
 *
 * Root Cause:
 * checkIfPrCanBeRefreshed() only checked for explicit session ID or current
 * working directory detection, but didn't use the same session resolution
 * logic as the main command (resolveSessionContextWithFeedback).
 */

import { describe, it, expect, beforeEach, mock, test } from "bun:test";
import {
  checkIfPrCanBeRefreshed,
  executeSessionPrCreate,
  buildDebugDetail,
  handlePrError,
  type SessionPrCreateParams,
} from "./pr-create-command";
import { handleOctokitError } from "@minsky/domain/repository/github-error-handler";
import { GitHubApiError } from "@minsky/domain/repository/index";
import { ValidationError } from "@minsky/domain/errors/index";
import { MassDeletionGuardError } from "@minsky/domain/session/mass-deletion-gate";
import type { CommandExecutionContext } from "../../command-registry";
import type { SessionProviderInterface } from "@minsky/domain/session/types";
import type { SessionCommandDependencies } from "./types";

describe("Session PR Create Command - Task Parameter Bug Fix", () => {
  let mockContext: CommandExecutionContext;

  beforeEach(() => {
    mockContext = {
      interface: "cli",
      workingDirectory: "/Users/edobry/Projects/minsky",
    } as CommandExecutionContext;
  });

  describe("Bug: PR Detection with Task Parameter", () => {
    it("should detect existing PR when using --task parameter instead of --name", async () => {
      const taskId = "md#368";
      const sessionId = "test-session-fix-368";

      const sessionRecord = {
        sessionId: sessionId,
        taskId: taskId,
        prState: {
          commitHash: "abc123",
          branchName: `pr/${sessionId}`,
          exists: true,
          lastChecked: new Date().toISOString(),
        },
        prBranch: `pr/${sessionId}`,
        repoName: "local-minsky",
      };

      const mockSessionProvider = {
        getSession: mock(async (name: string) => {
          return name === sessionId ? sessionRecord : null;
        }),
        getSessionByTaskId: mock(async (tId: string) => {
          return tId === taskId ? sessionRecord : null;
        }),
        listSessions: mock(async () => [sessionRecord]),
      };

      const deps = {
        sessionProvider: mockSessionProvider as unknown as SessionProviderInterface,
      } as unknown as SessionCommandDependencies;

      const canRefresh = await checkIfPrCanBeRefreshed(deps, {
        task: taskId,
        title: "fix: Test PR",
      } as SessionPrCreateParams);

      expect(canRefresh).toBe(true);
    });

    it("should still require body for truly new PRs (regression check)", async () => {
      const taskId = "md#999";

      const mockSessionProvider = {
        getSession: mock(async () => null),
        getSessionByTaskId: mock(async () => null),
        listSessions: mock(async () => []),
      };

      const deps = {
        sessionProvider: mockSessionProvider as unknown as SessionProviderInterface,
      } as unknown as SessionCommandDependencies;

      await expect(async () => {
        await executeSessionPrCreate(
          deps,
          {
            task: taskId,
            title: "fix: New PR",
          } as SessionPrCreateParams,
          mockContext
        );
      }).toThrow(/PR description is required/);
    });
  });

  // mt#2821: PR-title create/edit validation parity. Before the fix,
  // session_pr_create performed NO length validation on the description-only
  // --title (composeConventionalTitle had no length check), so an
  // over-budget title was silently accepted at create time and only rejected
  // later by session_pr_edit's separate 80-char validator (conversation
  // bdf8f782: "too long (87 > 80)"). Both commands now route through the
  // same composeConventionalTitle validator, so create rejects up front.
  describe("description-length parity (mt#2821)", () => {
    it("rejects a description-only title over the 80-char budget with the same validator session_pr_edit uses", async () => {
      const taskId = "md#2821";

      const mockSessionProvider = {
        getSession: mock(async () => null),
        getSessionByTaskId: mock(async () => null),
        listSessions: mock(async () => []),
      };

      const deps = {
        sessionProvider: mockSessionProvider as unknown as SessionProviderInterface,
      } as unknown as SessionCommandDependencies;

      await expect(
        executeSessionPrCreate(
          deps,
          {
            task: taskId,
            type: "feat",
            title: "a".repeat(87),
            body: "test body",
          } as SessionPrCreateParams,
          mockContext
        )
      ).rejects.toThrow(/too long|87|80/i);
    });
  });

  describe("Current Implementation Analysis", () => {
    it("should show how checkIfPrCanBeRefreshed currently fails with task parameter", async () => {
      const params = {
        task: "md#368",
        title: "Test PR",
      } as SessionPrCreateParams;

      const deps = {
        sessionProvider: {
          getSession: async () => null,
        } as unknown as SessionProviderInterface,
      } as unknown as SessionCommandDependencies;

      // Returns false because session resolution fails (no mock for resolver)
      const canRefresh = await checkIfPrCanBeRefreshed(deps, params);

      expect(canRefresh).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // mt#3169 — `--debug` has to actually add detail.
  //
  // Originating incident (2026-07-24): session_pr_create failed seven times, its
  // error advised re-running with --debug, and doing so produced BYTE-IDENTICAL
  // output. `debug` was threaded into the domain call and read by nothing on this
  // path. Worse, the upstream payload was already destroyed by then, because
  // handleOctokitError threw a replacement without a `cause`.
  // ---------------------------------------------------------------------------

  describe("mt#3169 — the debug affordance surfaces the upstream payload", () => {
    /** The Octokit error shape GitHub actually produces for a failed create. */
    function octokitError(): Error {
      const err = new Error("Server Error") as Error & Record<string, unknown>;
      err.status = 500;
      err.response = {
        status: 500,
        data: {
          message: "Server Error",
          documentation_url: "https://docs.github.com/rest/pulls/pulls#create-a-pull-request",
          errors: [{ resource: "PullRequest", code: "custom", message: "boom" }],
        },
      };
      err.request = { method: "POST", url: "https://api.github.com/repos/o/r/pulls" };
      return err;
    }

    const CTX = { operation: "create pull request", owner: "o", repo: "r" };
    const BASE_PARAMS = { title: "t" } as unknown as SessionPrCreateParams;

    function thrownFromHandler(): unknown {
      try {
        handleOctokitError(octokitError(), CTX);
      } catch (err) {
        return err;
      }
      throw new Error("expected handleOctokitError to throw");
    }

    test("a refusal of the mass-deletion gate is returned as it is, whatever its text says", () => {
      // The message quotes commit subjects, and the branches of `handlePrError` look for such words.
      const refusal = new MassDeletionGuardError(
        'Deleted by unpushed commit(s): abc1234 "drop conflict and authentication files" (105 file(s))',
        105,
        100,
        []
      );
      expect(handlePrError(refusal, BASE_PARAMS)).toBe(refusal);
    });

    test("AT1: handleOctokitError preserves the original error as `cause`", () => {
      // The precondition for everything below: without this the payload is gone
      // before any caller could render it, which is why --debug had nothing.
      const thrown = thrownFromHandler();

      expect(thrown).toBeInstanceOf(GitHubApiError);
      const cause = (thrown as { cause?: unknown }).cause;
      expect(cause).toBeDefined();
      expect((cause as { status?: number }).status).toBe(500);
    });

    test("AT2: with debug set, the message carries documentation_url, errors[], status and request", () => {
      const err = handlePrError(thrownFromHandler(), { ...BASE_PARAMS, debug: true });

      expect(err.message).toContain("Debug detail");
      expect(err.message).toContain(
        "https://docs.github.com/rest/pulls/pulls#create-a-pull-request"
      );
      expect(err.message).toContain("PullRequest");
      expect(err.message).toContain("http status: 500");
      expect(err.message).toContain("POST https://api.github.com/repos/o/r/pulls");
      // mt#3249's classification rides along — it is the answer the domain
      // already computed, so a debug dump should not omit it.
      expect(err.message).toContain('"kind":"degraded"');
    });

    test("AT3: without debug, the message is unchanged — this is purely additive", () => {
      const withoutDebug = handlePrError(thrownFromHandler(), BASE_PARAMS);
      const withDebugFalse = handlePrError(thrownFromHandler(), {
        ...BASE_PARAMS,
        debug: false,
      });

      expect(withoutDebug.message).toBe(withDebugFalse.message);
      expect(withoutDebug.message).not.toContain("Debug detail");
      // The default message still carries GitHub's own text (mt#3171) — the
      // debug block adds to it rather than replacing what operators already get.
      expect(withoutDebug.message).toContain("Server Error");
    });

    test("the advertised affordance is no longer a no-op (the actual regression)", () => {
      // The precise defect: identical output with and without the flag.
      const plain = handlePrError(thrownFromHandler(), BASE_PARAMS).message;
      const debugged = handlePrError(thrownFromHandler(), { ...BASE_PARAMS, debug: true }).message;

      expect(debugged).not.toBe(plain);
      expect(debugged.length).toBeGreaterThan(plain.length);
    });

    test("buildDebugDetail returns null when there is nothing diagnostic to show", () => {
      // So the caller appends nothing rather than an empty header.
      expect(buildDebugDetail(new Error("plain failure"))).toBeNull();
      expect(buildDebugDetail("not even an error")).toBeNull();
      expect(buildDebugDetail(undefined)).toBeNull();
    });

    test("buildDebugDetail survives an unserializable payload", () => {
      const err = new Error("x") as Error & Record<string, unknown>;
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      err.status = 500;
      err.response = { status: 500, data: { errors: cyclic } };

      const detail = buildDebugDetail(err);
      expect(detail).toContain("http status: 500");
      expect(detail).toContain("<unserializable>");
    });
  });
});

// mt#5897: the title helper refuses a prefix naming another task, but the call
// stood in the same `try` as the session lookup, so a bare `catch` swallowed the
// refusal and built the title again without the task.
describe("title and task of the session (mt#5897)", () => {
  const SESSION_ID = "title-test-session";
  const LOOKUP_FAILURE = "database unavailable";
  const mcpContext = { interface: "mcp" } as CommandExecutionContext;
  const cliContext = { interface: "cli" } as CommandExecutionContext;

  function params(title: string): SessionPrCreateParams {
    return {
      sessionId: SESSION_ID,
      title,
      type: "feat",
      body: "test body",
    } as SessionPrCreateParams;
  }

  function depsWithSession(getSession: () => Promise<unknown>): SessionCommandDependencies {
    return {
      sessionProvider: {
        getSession,
        getRepoPath: async () => "/mock/sessions/title-test-session",
      },
    } as unknown as SessionCommandDependencies;
  }

  function recorder() {
    const titles: unknown[] = [];
    const warnings: unknown[][] = [];
    return {
      titles,
      warnings,
      createPr: (async (input: { title: string }) => {
        titles.push(input.title);
        return {};
      }) as unknown as Parameters<typeof executeSessionPrCreate>[3],
      logger: {
        warn: (...args: unknown[]) => {
          warnings.push(args);
        },
      },
    };
  }

  const ofTask1 = async () => ({ sessionId: SESSION_ID, taskId: "mt#1" });

  for (const prefix of ["md#409:", "mt#2:"]) {
    test(`refuses a title prefixed ${prefix} in a session of mt#1`, async () => {
      const { titles, createPr, logger } = recorder();

      const run = executeSessionPrCreate(
        depsWithSession(ofTask1),
        params(`${prefix} foo`),
        mcpContext,
        createPr,
        logger
      );

      await expect(run).rejects.toBeInstanceOf(ValidationError);
      await expect(run).rejects.toThrow(
        `Title task-ID prefix \`${prefix}\` does not match supplied taskId (mt#1)`
      );
      expect(titles).toEqual([]);
    });
  }

  for (const title of ["foo", "mt#1: foo"]) {
    test(`titles "${title}" with the session's task and logs nothing`, async () => {
      const { titles, warnings, createPr, logger } = recorder();

      await executeSessionPrCreate(
        depsWithSession(ofTask1),
        params(title),
        mcpContext,
        createPr,
        logger
      );

      expect(titles).toEqual(["feat(mt#1): foo"]);
      expect(warnings).toEqual([]);
    });
  }

  test("carries the background review wait for a Claude Code caller (mt#6293)", async () => {
    const { createPr, logger } = recorder();

    const result = await executeSessionPrCreate(
      depsWithSession(ofTask1),
      { ...params("foo"), callerActorId: "com.anthropic.claude-code:conv:made-up" },
      mcpContext,
      createPr,
      logger
    );

    expect(result["waitCommand"]).toContain("minsky session pr drive --");
    expect(result["waitNext"]).toContain("run_in_background:true");
  });

  for (const draft of [false, true]) {
    test(`carries the compile warning of its update on the result (draft: ${draft})`, async () => {
      const compile = {
        status: "failed",
        warning: "Generating the files compiled from .minsky/ failed. made-up detail",
      };
      const createPr = (async () => ({
        prBranch: "task/mt-1",
        url: "https://example.test/pull/1",
        compile,
      })) as unknown as Parameters<typeof executeSessionPrCreate>[3];

      const result = await executeSessionPrCreate(
        depsWithSession(ofTask1),
        { ...params("foo"), ...(draft ? { draft, draftReason: "asked for in the test" } : {}) },
        mcpContext,
        createPr,
        recorder().logger
      );

      expect(result["success"]).toBe(true);
      expect(result["url"]).toBe("https://example.test/pull/1");
      expect(result["compile"]).toEqual(compile);
    });
  }

  test("builds the title without a task and logs why when the session cannot be resolved", async () => {
    const { titles, warnings, createPr, logger } = recorder();
    const deps = depsWithSession(async () => {
      throw new Error(LOOKUP_FAILURE);
    });

    await executeSessionPrCreate(deps, params("foo"), cliContext, createPr, logger);

    expect(titles).toEqual(["feat: foo"]);
    expect(warnings).toHaveLength(1);
    expect(JSON.stringify(warnings[0])).toContain(LOOKUP_FAILURE);
  });

  const unreachable = () =>
    depsWithSession(async () => {
      throw new Error(LOOKUP_FAILURE);
    });

  test("keeps the caller's task when the session cannot be resolved (mt#6055)", async () => {
    const { titles, createPr, logger } = recorder();
    const withTask = { ...params("foo"), task: "mt#1" };

    await executeSessionPrCreate(unreachable(), withTask, cliContext, createPr, logger);

    expect(titles).toEqual(["feat(mt#1): foo"]);
  });

  test("logs a failed lookup also when the caller named the task (mt#6144)", async () => {
    const { warnings, createPr, logger } = recorder();
    const withTask = { ...params("foo"), task: "mt#1" };

    await executeSessionPrCreate(unreachable(), withTask, cliContext, createPr, logger);

    expect(warnings).toHaveLength(1);
    expect(JSON.stringify(warnings[0])).toContain(LOOKUP_FAILURE);
  });

  test("still refuses another task's prefix when the lookup fails (mt#6055)", async () => {
    const { titles, createPr, logger } = recorder();
    const withTask = { ...params("md#409: foo"), task: "mt#1" };

    const run = executeSessionPrCreate(unreachable(), withTask, cliContext, createPr, logger);

    await expect(run).rejects.toBeInstanceOf(ValidationError);
    expect(titles).toEqual([]);
  });

  test("builds the title without a task and logs why when the session has no task", async () => {
    const { titles, warnings, createPr, logger } = recorder();

    await executeSessionPrCreate(
      depsWithSession(async () => ({ sessionId: SESSION_ID })),
      params("foo"),
      mcpContext,
      createPr,
      logger
    );

    expect(titles).toEqual(["feat: foo"]);
    expect(warnings).toHaveLength(1);
  });
});
