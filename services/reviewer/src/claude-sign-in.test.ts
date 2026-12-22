import { describe, expect, test } from "bun:test";
import { claudeSignIn } from "./claude-sign-in";

const TOKEN = "not-a-real-token";
const pod = {
  REVIEWER_EXCLUSIVE_SUBSCRIPTION: "true",
  REVIEWER_ANTHROPIC_AUTH: "subscription",
  CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
};
const installed = () => "/usr/local/bin/claude";

describe("Claude's sign-in at the start of the Reviewer", () => {
  test("names what is missing and says that reviews go on", () => {
    const token = claudeSignIn({ ...pod, CLAUDE_CODE_OAUTH_TOKEN: undefined }, installed);
    expect(token).toMatchObject({ usable: false, event: "claude_sign_in.missing" });
    expect(token?.message).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(token?.message).toContain("claude setup-token");
    expect(token?.message).toContain("ChatGPT");

    const program = claudeSignIn(pod, () => null);
    expect(program).toMatchObject({ usable: false, event: "claude_sign_in.no_program" });
    expect(program?.message).toContain("ChatGPT");
  });

  test("a present token is not called valid, and paid credits are mentioned", () => {
    const present = claudeSignIn(pod, installed);
    expect(present).toMatchObject({ usable: true, event: "claude_sign_in.present" });
    expect(present?.message).toContain("first review");
    expect(present?.message).toContain("usage credits");
  });

  test("the token is in no message", () => {
    for (const which of [installed, () => null])
      expect(JSON.stringify(claudeSignIn(pod, which))).not.toContain(TOKEN);
  });

  test("says nothing where Claude is not set up, or has the machine's own sign-in", () => {
    expect(claudeSignIn({ ...pod, REVIEWER_ANTHROPIC_AUTH: undefined }, installed)).toBeNull();
    expect(claudeSignIn({ REVIEWER_ANTHROPIC_AUTH: "subscription" }, installed)).toBeNull();
  });
});
