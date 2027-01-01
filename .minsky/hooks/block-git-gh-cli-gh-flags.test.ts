import { describe, expect, it } from "bun:test";
import {
  GitHubApiError,
  handleOctokitError,
} from "../../packages/domain/src/repository/github-error-handler";
import {
  checkDenial,
  findGhApiEndpoint,
  findGhApiMethod,
  parseCommands,
  resolveQueryBaseDir,
  stripGhTargetFlags,
} from "./block-git-gh-cli";

/** Verdict over every git/gh invocation, reading query files from `files`. */
function denied(
  command: string,
  files: Record<string, string> = {},
  baseDir: string | null = null
) {
  const read = (path: string) => files[path] ?? null;
  return parseCommands(command).some(
    (parsed) => checkDenial(parsed, "bash", undefined, { baseDir, read }) !== null
  );
}

describe("gh target flags are ignored before rules are matched (mt#5793)", () => {
  it.each([
    "gh -R o/r pr ready 12 --undo",
    "gh -Ro/r pr ready --undo",
    "gh pr -R o/r ready --undo",
    "gh --repo o/r pr new",
    "gh --repo=o/r pr merge 1",
    "gh -R o/r pr merge 1",
    "gh pr --repo o/r merge 1",
    "gh --hostname github.com api repos/o/r/pulls -f title=x",
    "gh --hostname=github.com pr create",
  ])("denies %s", (command) => {
    expect(denied(command)).toBe(true);
  });

  it.each(["gh -R o/r pr ready 12", "gh -R o/r release list"])("allows %s", (command) => {
    expect(denied(command)).toBe(false);
  });

  it("leaves a gh api endpoint and method findable", () => {
    const args = stripGhTargetFlags(["api", "--hostname", "h", "-X", "PUT", "repos/o/r"]);
    expect(findGhApiEndpoint(args)).toBe("repos/o/r");
    expect(findGhApiMethod(args)).toBe("PUT");
  });
});

// mt#3532: a branch name can look like a mutation to the hook even in a read-only query.
it.each(["team/createPullRequest", "team/convertPullRequestToDraft"])(
  "allows the emitted classic protection read for %s",
  (branch) => {
    let command: string | undefined;
    try {
      handleOctokitError(Object.assign(new Error("Forbidden"), { status: 403 }), {
        operation: "read branch protection",
        owner: "owner",
        repo: "repo",
        protectionReadBranch: branch,
      });
    } catch (error) {
      if (!(error instanceof GitHubApiError)) throw error;
      command = error.message.split("\n").find((line) => line.includes("gh api graphql -f"));
    }
    if (!command) throw new Error("Expected a runnable GraphQL read");
    expect(command).toContain(`refs/heads/${branch}`);
    expect(parseCommands(command)).toMatchObject([
      { binary: "gh", args: expect.arrayContaining(["api", "graphql"]) },
    ]);
    expect(denied(command)).toBe(false);
  }
);

describe("gh api graphql with the query in a file (mt#5793)", () => {
  const CREATE = "mutation { createPullRequest(input: {}) { clientMutationId } }";
  const DRAFT = "mutation { convertPullRequestToDraft(input: {}) { clientMutationId } }";
  const files = {
    "/work/create.graphql": CREATE,
    "/work/draft.json": JSON.stringify({ query: DRAFT }),
    "/work/read.graphql": "query { viewer { login } }",
  };

  it.each([
    "gh api graphql -F query=@create.graphql",
    "gh api graphql -Fquery=@create.graphql",
    "gh api graphql --field query=@/work/create.graphql",
    "gh api graphql --field=query=@create.graphql",
    "gh api graphql -F query='@create.graphql'",
    "gh api graphql --input draft.json",
    "gh api graphql --input=/work/draft.json",
    "gh api --hostname github.com graphql -F query=@create.graphql",
    "cd /work && gh api graphql -F query=@create.graphql",
  ])("denies %s", (command) => {
    expect(denied(command, files, "/work")).toBe(true);
  });

  it.each([
    "gh api graphql -F query=@read.graphql",
    "gh api graphql -F query=@missing.graphql",
    "gh api graphql -F query=@-",
    "gh api graphql --input -",
    // `-f` sends the literal text "@create.graphql"; gh reads no file.
    "gh api graphql -f query=@create.graphql",
  ])("allows %s", (command) => {
    expect(denied(command, files, "/work")).toBe(false);
  });

  it("does not guess a relative path when the directory is unknown", () => {
    expect(denied("gh api graphql -F query=@create.graphql", files, null)).toBe(false);
  });
});

describe("resolveQueryBaseDir (mt#5793)", () => {
  it("is the reported cwd for Bash, or a leading cd target", () => {
    expect(resolveQueryBaseDir("gh api graphql", "bash", "/work")).toBe("/work");
    expect(resolveQueryBaseDir("cd sub && gh api graphql", "bash", "/work")).toBe("/work/sub");
  });

  it("is unknown when the command relocates in a way the guard cannot read", () => {
    expect(resolveQueryBaseDir("true && cd /x && gh api graphql", "bash", "/work")).toBeNull();
  });

  it("is the session workspace for session_exec, not the harness cwd", () => {
    const dir = resolveQueryBaseDir("gh api graphql", "session_exec", "/work", "abc-123");
    expect(dir?.endsWith("/sessions/abc-123")).toBe(true);
    expect(resolveQueryBaseDir("gh api graphql", "session_exec", "/work")).toBeNull();
  });
});
