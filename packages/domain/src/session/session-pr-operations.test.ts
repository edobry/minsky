import { describe, expect, test } from "bun:test";
import { sessionPrImpl } from "./session-pr-operations";
import { FakeGitService } from "../git/fake-git-service";
import { FakeSessionProvider } from "./fake-session-provider";
import type { RepositoryBackend } from "../repository/index";

const TITLE = "fix(mt#4747): Keep label lines in PR text";
const SESSION_ID = "test-session";

/** Run the real create flow, keeping the body the repository backend receives. */
async function createPr(body: string) {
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
      updateSession: async () => undefined as never,
      createRepositoryBackend: async () =>
        ({
          pr: {
            create: async (options: { body: string }) => {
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
