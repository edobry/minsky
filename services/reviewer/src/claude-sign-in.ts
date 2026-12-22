/**
 * Whether the Reviewer can review with Claude, as far as that shows before a review.
 *
 * In a pod Claude's sign-in is a token in the environment, made once a year with
 * `claude setup-token`. On the Mac the `claude` program keeps its own sign-in, which this
 * process cannot see, so nothing is said there.
 *
 * Whether the token is still good, and whether the account would pay for usage beyond the
 * plan, shows only when it is used. The program reports the account's setting for usage
 * credits only during a run that comes near a limit (`overageEnabled`,
 * https://code.claude.com/docs/en/agent-sdk/typescript#sdkratelimitevent).
 */

export interface ClaudeSignIn {
  usable: boolean;
  /** What is missing, for the header of a review. Set when Claude cannot review. */
  missing?: "sign-in" | "program";
  event: string;
  /** For the log. Never holds the token. */
  message: string;
}

export type FindProgram = (program: string) => string | null;

const GO_ON = "Until then every review runs with ChatGPT, also for changes written by ChatGPT.";

/** Null where Claude is not set up, or where its sign-in is the program's own business. */
export function claudeSignIn(
  env: Record<string, string | undefined>,
  which: FindProgram = Bun.which
): ClaudeSignIn | null {
  if (
    env["REVIEWER_EXCLUSIVE_SUBSCRIPTION"] !== "true" ||
    env["REVIEWER_ANTHROPIC_AUTH"] !== "subscription"
  )
    return null;
  if (!env["CLAUDE_CODE_OAUTH_TOKEN"])
    return {
      usable: false,
      missing: "sign-in",
      event: "claude_sign_in.missing",
      message:
        "No sign-in for Claude: CLAUDE_CODE_OAUTH_TOKEN is not set. Make a token with " +
        `\`claude setup-token\` and store it in the Secret reviewer-env. ${GO_ON}`,
    };
  if (!which("claude"))
    return {
      usable: false,
      missing: "program",
      event: "claude_sign_in.no_program",
      message:
        "There is a sign-in for Claude but no claude program. The init container of the pod " +
        `says why, and tries again at the next start. ${GO_ON}`,
    };
  return {
    usable: true,
    event: "claude_sign_in.present",
    message:
      "Reviews can run with Claude. Whether the token is accepted shows at the first review. " +
      "Whether the account would pay beyond the plan cannot be seen from here: usage credits " +
      "are switched under claude.ai, Settings, Usage.",
  };
}
