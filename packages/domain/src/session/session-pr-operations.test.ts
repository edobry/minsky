import { describe, expect, test } from "bun:test";
import { sessionPrImpl } from "./session-pr-operations";
import { FakeGitService } from "../git/fake-git-service";
import { FakeSessionProvider } from "./fake-session-provider";
import type { RepositoryBackend } from "../repository/index";
import { MinskyError } from "../errors/index";
import {
  addCompileOutcomeToError,
  compileWarning,
  MANUAL_COMPILE_COMMAND,
  NOT_A_MINSKY_CHECKOUT,
  type CheckoutCompileOutcome,
} from "../compile/run-checkout-compile";

const TITLE = "fix(mt#4747): Keep label lines in PR text";
const SESSION_ID = "test-session";
const COMPILE_FAILURE = "exit code 1\nmade-up compiler error";

/** Run the real create flow, keeping the body the repository backend receives. */
async function createPr(
  body: string,
  updateResult?: { compile?: CheckoutCompileOutcome },
  createFailure?: Error,
  updateFailure?: Error,
  skipConflictCheck = false,
  persistenceProvider?: Parameters<typeof sessionPrImpl>[1]["persistenceProvider"]
) {
  const sent: string[] = [];
  const updates: Array<{ skipConflictCheck?: boolean; skipIfAlreadyMerged?: boolean }> = [];
  const gitService = new FakeGitService();
  gitService.getCurrentBranch = async () => "task/mt-4747";
  gitService.hasUncommittedChanges = async () => false;

  const result = await sessionPrImpl(
    {
      sessionId: SESSION_ID,
      title: TITLE,
      body,
      debug: false,
      noStatusUpdate: true,
      autoResolveDeleteConflicts: false,
      skipConflictCheck,
    } as Parameters<typeof sessionPrImpl>[0],
    {
      sessionDB: new FakeSessionProvider({
        initialSessions: [
          {
            sessionId: SESSION_ID,
            repoName: "test-repo",
            repoUrl: "https://github.com/test/repo.git",
            createdAt: new Date().toISOString(),
          },
        ],
      }),
      gitService,
      persistenceProvider,
      updateSession: async (params) => {
        updates.push(params);
        if (updateFailure) throw updateFailure;
        return updateResult as never;
      },
      createRepositoryBackend: async () =>
        ({
          pr: {
            create: async (options: { body: string }) => {
              if (createFailure) throw createFailure;
              sent.push(options.body);
              return { number: 1, url: "https://github.com/test/repo/pull/1" };
            },
          },
        }) as unknown as RepositoryBackend,
    },
    { interface: "mcp", workingDirectory: "/fake/sessions/test-session" }
  );

  return { result, sent, updates };
}

test("PR creation forwards the prediction opt-out without skipping a stale base", async () => {
  const { updates } = await createPr("Text", {}, undefined, undefined, true);

  expect(updates).toMatchObject([{ skipConflictCheck: true, skipIfAlreadyMerged: false }]);
});

describe("sessionPrImpl PR text (mt#4747)", () => {
  test("sends label lines to the repository backend as complete lines", async () => {
    const body = [
      "## Testing",
      "",
      "pass:",
      "Negative control:",
      "Negative control: reverted the fix and the test failed",
    ].join("\n");

    const { sent } = await createPr(body);

    expect(sent).toHaveLength(1);
    const lines = sent[0]?.split("\n");
    expect(lines).toContain("pass:");
    expect(lines).toContain("Negative control:");
    expect(lines).toContain("Negative control: reverted the fix and the test failed");
  });

  test("returns the text that was sent, not the text that was submitted", async () => {
    const { result, sent } = await createPr(`# ${TITLE}\nText`);

    expect(sent).toEqual(["Text"]);
    expect(result.body).toBe("Text");
  });
});

describe("sessionPrImpl and the compile inside its update", () => {
  test("a compile that failed in the update is a warning, and the PR is created", async () => {
    const compile: CheckoutCompileOutcome = {
      status: "failed",
      warning: compileWarning(COMPILE_FAILURE),
    };

    const { result, sent } = await createPr("Text", { compile });

    expect(sent).toEqual(["Text"]);
    expect(result.url).toBe("https://github.com/test/repo/pull/1");
    expect(result.compile).toEqual(compile);
    expect(result.compile?.warning).toContain(MANUAL_COMPILE_COMMAND);
  });

  test("a create that fails after a failed compile says both", async () => {
    const compile: CheckoutCompileOutcome = {
      status: "failed",
      warning: compileWarning(COMPILE_FAILURE),
    };

    const run = createPr("Text", { compile }, new Error("made-up forge failure"));

    await expect(run).rejects.toThrow("Failed to create pull request: made-up forge failure");
    await expect(run).rejects.toThrow(MANUAL_COMPILE_COMMAND);
  });

  test("a create that fails after a compile that worked says only its own failure", async () => {
    const compile: CheckoutCompileOutcome = { status: "compiled", changedFiles: [] };

    const run = createPr("Text", { compile }, new Error("made-up forge failure"));

    await expect(run).rejects.toThrow("Failed to create pull request: made-up forge failure");
    await expect(run).rejects.not.toThrow(MANUAL_COMPILE_COMMAND);
  });

  test("a skipped compile is carried with its reason", async () => {
    const compile: CheckoutCompileOutcome = { status: "skipped", reason: NOT_A_MINSKY_CHECKOUT };

    const { result } = await createPr("Text", { compile });

    expect(result.compile).toEqual(compile);
  });

  /** What `session_update` throws: its own error, made from the one that got the outcome. */
  function alreadyInBase(compile?: CheckoutCompileOutcome): Error {
    const inner = new Error("made-up: session changes already in base branch");
    addCompileOutcomeToError(inner, compile);
    return new MinskyError(`Failed to update session: ${inner.message}`, inner);
  }

  test.each<CheckoutCompileOutcome>([
    { status: "failed", warning: compileWarning(COMPILE_FAILURE) },
    { status: "compiled", changedFiles: [] },
  ])(
    'an update that ends in "already in base" still hands over its compile: %j',
    async (compile) => {
      const { result, sent } = await createPr("Text", undefined, undefined, alreadyInBase(compile));

      expect(sent).toEqual(["Text"]);
      expect(result.compile).toEqual(compile);
    }
  );

  test('an "already in base" error without a compile adds no field', async () => {
    const { result } = await createPr("Text", undefined, undefined, alreadyInBase());

    expect("compile" in result).toBe(false);
  });

  test("an update that compiled nothing adds no field", async () => {
    const { result } = await createPr("Text", {});

    expect("compile" in result).toBe(false);
  });
});

test("records the created pull request under the base repository and number", async () => {
  const keys: string[] = [];
  const db = {
    insert: () => ({
      values: (row: { artifactId?: string }) => {
        if (row.artifactId) keys.push(row.artifactId);
        return { returning: async () => [row] };
      },
    }),
  };
  const provider = { getDatabaseConnection: async () => db } as unknown as Parameters<
    typeof sessionPrImpl
  >[1]["persistenceProvider"];

  await createPr("Scope", {}, undefined, undefined, false, provider);

  expect(keys).toEqual(["github.com/test/repo#1"]);
});
