import { describe, expect, test } from "bun:test";
import {
  CLI_CHILD_ENV_ALLOWLIST,
  buildAgyArgv,
  buildCliChildEnv,
  buildGrokArgv,
  runCliPlanReview,
  type CliRunRequest,
  type CliRunResult,
} from "./cli-plan-provider";
import { SubscriptionSignInError, SubscriptionUsageLimitError } from "./subscription-limit-error";

const SYSTEM_PROMPT = "SYSTEM-PROMPT-MARKER review constitution";
const USER_PROMPT = "USER-PROMPT-MARKER diff body";
const SCHEMA = '{"type":"object"}';
const GEMINI_MODEL = "gemini-4-neon-high";
const GROK_MODEL = "grok-4.7";
const SCRATCH = "/scratch/cli-plan";
const scratch = {
  makeDir: async () => SCRATCH,
  writeFile: async () => undefined,
  remove: async () => undefined,
};

const APPROVE_OUTPUT = {
  findings: [],
  spec_verifications: [],
  documentation_impact: { kind: "no-update-needed", evidence: "No documented behaviour changes." },
  conclude: { event: "APPROVE", summary: "No blocking issues." },
};

function success(structured: unknown): CliRunResult {
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      status: "SUCCESS",
      structured_output: structured,
      usage: { input_tokens: 10, output_tokens: 4, cache_read_tokens: 2, total_tokens: 16 },
    }),
    stderr: "",
  };
}

describe("CLI plan child environment", () => {
  test("metered keys and reviewer secrets are withheld", () => {
    const child = buildCliChildEnv({
      PATH: "/bin",
      HOME: "/home/reviewer",
      GOOGLE_AI_API_KEY: "metered-google",
      GEMINI_API_KEY: "metered-gemini",
      XAI_API_KEY: "metered-xai",
      OPENAI_API_KEY: "metered-openai",
      ANTHROPIC_API_KEY: "metered-anthropic",
      MINSKY_REVIEWER_PRIVATE_KEY: "app-key",
      MINSKY_REVIEWER_WEBHOOK_SECRET: "hook",
      MINSKY_PERSISTENCE_POSTGRES_URL: "postgres://secret",
    });
    expect(child.PATH).toBe("/bin");
    expect(child.HOME).toBe("/home/reviewer");
    for (const name of [
      "GOOGLE_AI_API_KEY",
      "GEMINI_API_KEY",
      "XAI_API_KEY",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "MINSKY_REVIEWER_PRIVATE_KEY",
      "MINSKY_REVIEWER_WEBHOOK_SECRET",
      "MINSKY_PERSISTENCE_POSTGRES_URL",
    ]) {
      expect(child[name]).toBeUndefined();
    }
    expect(CLI_CHILD_ENV_ALLOWLIST).not.toContain("GOOGLE_AI_API_KEY");
  });

  test("in the pod the CLI home is the persistent state folder", () => {
    const child = buildCliChildEnv({
      PATH: "/bin",
      HOME: "/tmp",
      XDG_CONFIG_HOME: "/state",
    });
    expect(child.HOME).toBe("/state");
    expect(child.XDG_CONFIG_HOME).toBe("/state");
  });
});

describe("CLI plan argv", () => {
  test("agy runs print mode with a schema and no permission skip", () => {
    const argv = buildAgyArgv(GEMINI_MODEL, SCHEMA, "10m", "REVIEW-PROMPT");
    expect(argv).toContain("-p=REVIEW-PROMPT");
    expect(argv).not.toContain("-p");
    expect(argv).toContain("--model");
    expect(argv).toContain(GEMINI_MODEL);
    expect(argv).toContain("--json-schema");
    expect(argv).toContain(SCHEMA);
    expect(argv).toContain("--output-format");
    expect(argv).toContain("json");
    expect(argv).not.toContain("--dangerously-skip-permissions");
  });

  test("grok runs a single turn with no auto-update and no schema flag", () => {
    const argv = buildGrokArgv(GROK_MODEL, "/tmp/system.md");
    expect(argv).toContain("-p");
    expect(argv).toContain("--model");
    expect(argv).toContain(GROK_MODEL);
    expect(argv).not.toContain("--json-schema");
    expect(argv).toContain("--system-prompt-file");
    expect(argv).toContain("/tmp/system.md");
    expect(argv).toContain("--no-auto-update");
    expect(argv).toContain("--disable-web-search");
    expect(argv).not.toContain("XAI_API_KEY");
  });
});

describe("runCliPlanReview", () => {
  test("structured output becomes the same review tool calls as Claude", async () => {
    const seen: CliRunRequest[] = [];
    const result = await runCliPlanReview({
      provider: "google",
      program: "agy",
      model: GEMINI_MODEL,
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: USER_PROMPT,
      timeoutMs: 1_000,
      runner: async (request) => {
        seen.push(request);
        return success(APPROVE_OUTPUT);
      },
      scratch,
    });
    expect(result.toolCalls.some((call) => call.name === "conclude_review")).toBe(true);
    expect(seen[0]?.env.GOOGLE_AI_API_KEY).toBeUndefined();
    expect(seen[0]?.stdin).toContain(USER_PROMPT);
    expect(seen[0]?.argv.some((arg) => arg.startsWith("-p=") && arg.includes(USER_PROMPT))).toBe(
      true
    );
  });

  test("grok receives the review constitution on stdin", async () => {
    const seen: CliRunRequest[] = [];
    await runCliPlanReview({
      provider: "grok",
      program: "grok",
      model: GROK_MODEL,
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: USER_PROMPT,
      timeoutMs: 1_000,
      runner: async (request) => {
        seen.push(request);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            is_error: false,
            result: JSON.stringify(APPROVE_OUTPUT),
            text: JSON.stringify(APPROVE_OUTPUT),
          }),
          stderr: "",
        };
      },
      scratch,
    });
    expect(seen[0]?.stdin).toContain(SYSTEM_PROMPT);
    expect(seen[0]?.stdin).toContain(USER_PROMPT);
  });

  test("grok JSON in the result text becomes the same review tool calls", async () => {
    const result = await runCliPlanReview({
      provider: "grok",
      program: "grok",
      model: GROK_MODEL,
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: USER_PROMPT,
      timeoutMs: 1_000,
      runner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: JSON.stringify(APPROVE_OUTPUT),
          text: JSON.stringify(APPROVE_OUTPUT),
          usage: {
            input_tokens: 10,
            output_tokens: 4,
            cache_read_input_tokens: 2,
            total_tokens: 16,
          },
        }),
        stderr: "",
      }),
      scratch,
    });
    expect(result.toolCalls.some((call) => call.name === "conclude_review")).toBe(true);
  });

  test("a usage-limit reply is a subscription usage-limit error", async () => {
    const attempt = runCliPlanReview({
      provider: "grok",
      program: "grok",
      model: GROK_MODEL,
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: USER_PROMPT,
      timeoutMs: 1_000,
      runner: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "usage limit reached",
      }),
      scratch,
    });
    await expect(attempt).rejects.toBeInstanceOf(SubscriptionUsageLimitError);
  });

  test("a missing sign-in is a subscription sign-in error", async () => {
    const attempt = runCliPlanReview({
      provider: "google",
      program: "agy",
      model: GEMINI_MODEL,
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: USER_PROMPT,
      timeoutMs: 1_000,
      runner: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "authentication required",
      }),
      scratch,
    });
    await expect(attempt).rejects.toBeInstanceOf(SubscriptionSignInError);
  });
});
