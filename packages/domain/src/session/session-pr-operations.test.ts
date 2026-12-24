import { describe, expect, test } from "bun:test";
import { sessionPrImpl } from "./session-pr-operations";
import { FakeGitService } from "../git/fake-git-service";
import { FakeSessionProvider } from "./fake-session-provider";
import type { RepositoryBackend } from "../repository/index";
import {
  compileWarning,
  MANUAL_COMPILE_COMMAND,
  NOT_A_MINSKY_CHECKOUT,
  type CheckoutCompileOutcome,
} from "../compile/run-checkout-compile";

const TITLE = "fix(mt#4747): Keep label lines in PR text";
const SESSION_ID = "test-session";

/** Run the real create flow, keeping the body the repository backend receives. */
async function createPr(
  body: string,
  updateResult?: { compile?: CheckoutCompileOutcome },
  createFailure?: Error
) {
  const sent: string[] = [];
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
      skipConflictCheck: false,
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
      updateSession: async () => updateResult as never,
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

  return { result, sent };
}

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
      warning: compileWarning("exit code 1\nmade-up compiler error"),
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
      warning: compileWarning("exit code 1\nmade-up compiler error"),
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

  test("an update that compiled nothing adds no field", async () => {
    const { result } = await createPr("Text", {});

    expect("compile" in result).toBe(false);
  });
});
