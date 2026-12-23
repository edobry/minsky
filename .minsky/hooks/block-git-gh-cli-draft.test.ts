import { describe, expect, it } from "bun:test";
import { checkDenial, parseCommands } from "./block-git-gh-cli";

// ---------------------------------------------------------------------------
// Draft and PR-creation routes through gh (mt#5793)
// ---------------------------------------------------------------------------

describe("gh routes that create a PR or turn one into a draft (mt#5793)", () => {
  const verdicts = (command: string) =>
    parseCommands(command).map((parsed) => checkDenial(parsed, "bash"));
  const isDenied = (command: string) => verdicts(command).some((reason) => reason !== null);

  it.each([
    "gh pr new --draft",
    "gh pr ready --undo",
    "gh pr ready 12 --undo",
    "gh pr ready --undo=true 12",
    "gh api graphql -f query='mutation { convertPullRequestToDraft(input: {pullRequestId: \"x\"}) { clientMutationId } }'",
    "gh api graphql -f query='mutation {\n  createPullRequest(input: {draft: true}) { clientMutationId }\n}'",
    "gh api /graphql -f query='mutation { createPullRequest(input: {}) { clientMutationId } }'",
    "gh api https://api.github.com/graphql -f query='mutation { createPullRequest(input: {}) { clientMutationId } }'",
    "gh api -H 'X-Test: 1' \"graphql\" -f query='mutation { createPullRequest(input: {}) { clientMutationId } }'",
    "gh api repos/o/r/pulls -f title=x -f head=b -f base=main -F draft=true",
    "gh api -X POST /repos/o/r/pulls --input body.json",
    "gh api https://api.github.com/repos/o/r/pulls -f title=x -F draft=true",
  ])("denies %s", (command) => {
    expect(isDenied(command)).toBe(true);
  });

  it.each([
    "gh pr ready",
    "gh pr ready 12",
    "gh api repos/o/r/pulls",
    "gh api -X GET repos/o/r/pulls -f state=open",
    "gh api repos/o/r/pulls/12",
    "gh api graphql -f query='query { viewer { login } }'",
    // The mutation's name in an argument of another endpoint (mt#6067).
    'gh api "search/code?q=createPullRequest+repo:o/r"',
    'gh api repos/o/r/issues/1/comments -f body="see createPullRequest"',
    'gh api -X PUT repos/o/r/pulls/9/merge -f merge_method=merge -f commit_title="Wrap createPullRequest"',
  ])("allows %s", (command) => {
    expect(isDenied(command)).toBe(false);
  });
});
