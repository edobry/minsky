import { describe, expect, test } from "bun:test";
import { ReviewDrain } from "./review-drain";
import {
  guardProviderChild,
  providerTreeStopper,
  spawnProviderChild,
  buildClaudeArgv,
  buildClaudeChildEnv,
  buildReviewOutputSchema,
  mapStructuredOutput,
  runClaudeCliReview,
  STRUCTURED_OUTPUT_INSTRUCTIONS,
  type ClaudeRunRequest,
  type ClaudeRunResult,
  type ClaudeRunner,
  type ClaudeScratch,
} from "./claude-cli-provider";
import { structuredOutputActive } from "./review-decisions";
import { SubscriptionUsageLimitError } from "./subscription-limit-error";

const MODEL = "claude-sonnet-4-6";
const SYSTEM_PROMPT = "SYSTEM-PROMPT-MARKER review constitution";
const USER_PROMPT = "USER-PROMPT-MARKER diff body";
const REQUEST_CHANGES = "REQUEST_CHANGES";
const SYSTEM_PROMPT_FLAG = "--system-prompt-file";
const OAUTH_TOKEN = "oauth-token-value";
const SCRATCH_DIR = "/scratch/minsky-reviewer-claude-test";

/** An in-memory scratch directory: records what was written and what was removed. */
function memoryScratch() {
  const files = new Map<string, string>();
  const removed: string[] = [];
  const scratch: ClaudeScratch = {
    makeDir: async () => SCRATCH_DIR,
    writeFile: async (path, content) => {
      files.set(path, content);
    },
    remove: async (dir) => {
      removed.push(dir);
      for (const path of files.keys()) if (path.startsWith(dir)) files.delete(path);
    },
  };
  return { scratch, files, removed };
}

const DOC_IMPACT = { kind: "no-update-needed", evidence: "No documented behaviour changes." };
const BLOCKING_FINDING = {
  severity: "BLOCKING",
  file: "src/a.ts",
  line: 12,
  summary: "Off-by-one in the loop bound.",
  details: "The loop reads one element past the end.",
};
const APPROVE_OUTPUT = {
  findings: [],
  spec_verifications: [{ criterion: "It works.", status: "Met", evidence: "src/a.ts:1" }],
  documentation_impact: DOC_IMPACT,
  conclude: { event: "APPROVE", summary: "No blocking issues." },
};
const COHERENT_REJECT_OUTPUT = {
  findings: [BLOCKING_FINDING],
  spec_verifications: [],
  documentation_impact: DOC_IMPACT,
  conclude: { event: REQUEST_CHANGES, summary: "One blocking issue." },
};
const INCOHERENT_OUTPUT = {
  findings: [],
  spec_verifications: [],
  documentation_impact: DOC_IMPACT,
  conclude: { event: REQUEST_CHANGES, summary: "Needs changes." },
};

function success(structured: unknown): ClaudeRunResult {
  return {
    exitCode: 0,
    stderr: "",
    stdout: JSON.stringify({
      is_error: false,
      subtype: "success",
      structured_output: structured,
      api_error_status: null,
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 40,
        output_tokens: 7,
      },
    }),
  };
}

/** A runner that plays `results` in order and records each request. */
function scripted(results: Array<ClaudeRunResult | Error>) {
  const requests: ClaudeRunRequest[] = [];
  const observed: Array<{ systemPrompt: string | undefined }> = [];
  const memory = memoryScratch();
  const runner: ClaudeRunner = async (request) => {
    requests.push(request);
    const file = request.argv[request.argv.indexOf(SYSTEM_PROMPT_FLAG) + 1] ?? "";
    observed.push({ systemPrompt: memory.files.get(file) });
    const next = results[Math.min(requests.length - 1, results.length - 1)];
    if (next instanceof Error) throw next;
    if (!next) throw new Error("no scripted result");
    return next;
  };
  return { runner, requests, observed, memory };
}

type Scripted = ReturnType<typeof scripted>;

function review(run: Pick<Scripted, "runner"> & Partial<Scripted>, env = {}) {
  return runClaudeCliReview({
    model: MODEL,
    systemPrompt: SYSTEM_PROMPT,
    userPrompt: USER_PROMPT,
    timeoutMs: 5000,
    env,
    runner: run.runner,
    scratch: (run.memory ?? memoryScratch()).scratch,
  });
}

describe("isolation", () => {
  test("request abort, service deadline and actual provider exit share one stop", async () => {
    const drain = new ReviewDrain();
    const request = new AbortController();
    const groups: number[] = [];
    await drain.review(async () => {
      const child = spawnProviderChild(
        process.execPath,
        {
          argv: ["-e", "await Bun.sleep(3000)"],
          env: {},
          cwd: "/",
          stdin: "",
          signal: request.signal,
        },
        (group) => groups.push(group)
      );
      // Let review() register this work with the drain before closing it.
      await Promise.resolve();
      try {
        request.abort();
        expect(groups).toEqual([-child.pid]);
        expect(await drain.close(10)).toBe("timed_out");
        expect(groups).toEqual([-child.pid]);
      } finally {
        // The recorder leaves the child alive until both events have fired.
        child.kill("SIGKILL");
        await child.exited;
      }
      expect(groups).toEqual([-child.pid]);
    });
  });

  test("timeout, deadline and exit cleanup signal a provider group only once", () => {
    const delivered: number[] = [];
    const child = { pid: 73, exitCode: null, signalCode: null, kill: () => delivered.push(73) };
    const stop = providerTreeStopper(child, true, (group) => delivered.push(group));
    stop();
    stop();
    stop();
    expect(delivered).toEqual([-73]);
  });

  test("a failed group signal is visible and leaves cleanup able to retry", () => {
    const child = {
      pid: 81,
      exitCode: 0,
      signalCode: null,
      kill: () => {
        throw new Error("exited");
      },
    };
    let attempts = 0;
    const stop = providerTreeStopper(child, true, () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error("denied"), { code: "EPERM" });
    });
    expect(stop).toThrow("denied");
    stop();
    expect(attempts).toBe(2);
  });

  test("the service deadline stops the provider and its stdio helper together", async () => {
    // The helper inherits the stdout pipe. An orphan would keep the pipe open
    // and emit "escaped" before its own bounded exit, even after the CLI dies.
    const helper = 'console.log("ready"); setTimeout(() => console.log("escaped"), 2000)';
    const cli = `const helper = Bun.spawn([process.execPath, "-e", ${JSON.stringify(helper)}], { stdout: "inherit", env: {} }); await helper.exited;`;
    const work = new ReviewDrain();
    const ready = Promise.withResolvers<void>();
    const running = work.review(async () => {
      const child = spawnProviderChild(process.execPath, {
        argv: ["-e", cli],
        env: {},
        cwd: "/",
        stdin: "",
      });
      const reader = child.stdout.getReader();
      const first = await reader.read();
      ready.resolve();
      const rest = await reader.read();
      return {
        first: new TextDecoder().decode(first.value).trim(),
        closed: rest.done,
        code: await child.exited,
      };
    });
    await Promise.race([ready.promise, running]);
    expect(await work.close(10)).toBe("timed_out");
    expect(await running).toEqual({ first: "ready", closed: true, code: 137 });
  });

  test("a provider that exits first releases its stdio helper", async () => {
    const helper = 'setTimeout(() => console.log("escaped"), 1000)';
    const cli = `Bun.spawn([process.execPath, "-e", ${JSON.stringify(helper)}], {stdout:"inherit", env:{}}); process.exit(0);`;
    const child = spawnProviderChild(process.execPath, {
      argv: ["-e", cli],
      cwd: "/",
      stdin: "",
      env: {},
    });
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stdout).text()).toBe("");
  });

  test("the app deadline stops only provider children that are still running", async () => {
    const work = new ReviewDrain();
    const exited = Promise.withResolvers<number>();
    const signals: string[] = [];
    const running = work.review(async () => {
      const done = Promise.resolve(0);
      guardProviderChild({ exited: done, kill: () => signals.push("completed") });
      await done;
      guardProviderChild({
        exited: exited.promise,
        kill: (signal) => {
          signals.push(signal);
          exited.resolve(137);
        },
      });
      return exited.promise;
    });
    try {
      expect(await work.close(5)).toBe("timed_out");
      expect(signals).toEqual(["SIGKILL"]);
      expect(await running).toBe(137);
    } finally {
      exited.resolve(0);
    }
  });

  test("argv turns off tools, settings and MCP, and carries no prompt text", () => {
    const argv = buildClaudeArgv(MODEL, "/tmp/x/system-prompt.md", "{}");
    expect(argv.slice(0, 6)).toEqual([
      "-p",
      "--tools",
      "",
      "--setting-sources",
      "",
      "--strict-mcp-config",
    ]);
    expect(argv).toContain("--no-session-persistence");
    expect(argv[argv.indexOf("--effort") + 1]).toBe("medium");
    const high = buildClaudeArgv(MODEL, "/tmp/x/system-prompt.md", "{}", "high");
    expect(high[high.indexOf("--effort") + 1]).toBe("high");
    expect(argv).not.toContain("--bare");
    expect(argv.join(" ")).not.toContain("MARKER");
  });

  test("the child environment is an allowlist: reviewer secrets and the API key are withheld", () => {
    const child = buildClaudeChildEnv({
      PATH: "/usr/bin",
      HOME: "/home/op",
      CLAUDE_CODE_OAUTH_TOKEN: OAUTH_TOKEN,
      ANTHROPIC_API_KEY: "api-key-value",
      MINSKY_REVIEWER_PRIVATE_KEY: "pem",
      MINSKY_REVIEWER_WEBHOOK_SECRET: "hook",
      MINSKY_PERSISTENCE_POSTGRES_URL: "postgres://u:p@h/db",
      OPENAI_API_KEY: "sk",
    });
    expect(Object.keys(child).sort()).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "HOME", "PATH"]);
  });

  test("prompts travel by file and stdin, in an empty directory that is removed afterwards", async () => {
    const run = scripted([success(APPROVE_OUTPUT)]);
    await review(run, { PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: OAUTH_TOKEN });

    const request = run.requests[0];
    expect(request?.stdin).toBe(USER_PROMPT);
    expect(request?.argv.join(" ")).not.toContain(OAUTH_TOKEN);
    expect(request?.argv.join(" ")).not.toContain("MARKER");
    expect(request?.env["CLAUDE_CODE_OAUTH_TOKEN"]).toBe(OAUTH_TOKEN);
    expect(run.observed[0]?.systemPrompt).toContain(SYSTEM_PROMPT);
    expect(run.observed[0]?.systemPrompt).toContain(STRUCTURED_OUTPUT_INSTRUCTIONS);
    expect(request?.cwd).toBe(SCRATCH_DIR);
    expect(run.memory.removed).toEqual([SCRATCH_DIR]);
    expect(run.memory.files.size).toBe(0);
  });
});

describe("structured output", () => {
  test("the schema requires every part of a review", () => {
    const schema = buildReviewOutputSchema() as { required: string[] };
    expect(schema.required).toEqual([
      "findings",
      "spec_verifications",
      "documentation_impact",
      "conclude",
    ]);
  });

  test("each part becomes the matching tool call, conclusion last", () => {
    const calls = mapStructuredOutput(COHERENT_REJECT_OUTPUT);
    expect(calls.map((call) => call.name)).toEqual([
      "submit_finding",
      "submit_documentation_impact",
      "conclude_review",
    ]);
  });

  test("an invalid part is reported by the existing parser", () => {
    expect(() =>
      mapStructuredOutput({ ...APPROVE_OUTPUT, findings: [{ severity: "BLOCKING" }] })
    ).toThrow("structured output failed validation");
  });

  test("a clean review maps tokens and reports no guard rejection", async () => {
    const run = scripted([success(APPROVE_OUTPUT)]);
    const result = await review(run);
    expect(run.requests).toHaveLength(1);
    expect(result.text).toBe("No blocking issues.");
    expect(result.usage).toEqual({
      promptTokens: 150,
      completionTokens: 7,
      cachedTokens: 40,
      totalTokens: 157,
    });
    expect(result.concludeReviewGuard).toEqual({ rejectionCount: 0, boundExhausted: false });
  });
});

describe("conclude guard", () => {
  test("REQUEST_CHANGES with no blocking finding is sent back once with the reason", async () => {
    const run = scripted([success(INCOHERENT_OUTPUT), success(COHERENT_REJECT_OUTPUT)]);
    const result = await review(run);
    expect(run.requests).toHaveLength(2);
    expect(run.requests[1]?.stdin).toContain(USER_PROMPT);
    expect(run.requests[1]?.stdin).toContain("conclude_review rejected");
    expect(result.concludeReviewGuard).toEqual({ rejectionCount: 1, boundExhausted: false });
    expect(result.usage.totalTokens).toBe(314);
    expect(result.runLatenciesMs).toHaveLength(2);
  });

  test("a second incoherent conclusion is accepted and flagged, not retried again", async () => {
    const run = scripted([success(INCOHERENT_OUTPUT)]);
    const result = await review(run);
    expect(run.requests).toHaveLength(2);
    expect(result.concludeReviewGuard).toEqual({ rejectionCount: 1, boundExhausted: true });
  });

  test("output that fails validation twice fails the review", async () => {
    const run = scripted([success({ ...APPROVE_OUTPUT, conclude: { event: "MAYBE" } })]);
    await expect(review(run)).rejects.toThrow("rejected twice");
    expect(run.requests).toHaveLength(2);
  });
});

describe("failures", () => {
  const failure = (body: Record<string, unknown>): ClaudeRunResult => ({
    exitCode: 1,
    stderr: "",
    stdout: JSON.stringify({ is_error: true, subtype: "error_during_execution", ...body }),
  });

  test("an HTTP 429 result is the distinct limit error and nothing is retried", async () => {
    const run = scripted([failure({ api_error_status: 429, result: "Too many requests" })]);
    await expect(review(run)).rejects.toBeInstanceOf(SubscriptionUsageLimitError);
    expect(run.requests).toHaveLength(1);
  });

  test("a 429 on a run the CLI reports as successful is still the limit error", async () => {
    const run = scripted([
      {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({ is_error: false, subtype: "success", api_error_status: 429 }),
      },
    ]);
    await expect(review(run)).rejects.toBeInstanceOf(SubscriptionUsageLimitError);
    expect(run.requests).toHaveLength(1);
  });

  test("a result naming a usage limit is the distinct limit error", async () => {
    const run = scripted([failure({ result: "Claude usage limit reached. Resets at 5pm." })]);
    await expect(review(run)).rejects.toBeInstanceOf(SubscriptionUsageLimitError);
  });

  test("any other failure is a plain error carrying the CLI's text", async () => {
    const run = scripted([failure({ result: "Invalid API key · Please run /login" })]);
    const outcome = review(run);
    await expect(outcome).rejects.toThrow("Please run /login");
    await expect(outcome).rejects.not.toBeInstanceOf(SubscriptionUsageLimitError);
  });

  test("a missing binary says how to fix it", async () => {
    const missing = Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" });
    await expect(review(scripted([missing]))).rejects.toThrow("claude CLI not found");
  });

  test("a run that outlives the ceiling is aborted", async () => {
    const hanging: ClaudeRunner = (request) =>
      new Promise((_resolve, reject) => {
        request.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    await expect(
      runClaudeCliReview({
        model: MODEL,
        systemPrompt: SYSTEM_PROMPT,
        userPrompt: USER_PROMPT,
        timeoutMs: 20,
        env: {},
        runner: hanging,
        scratch: memoryScratch().scratch,
      })
    ).rejects.toThrow("timed out after 20ms");
  });
});

describe("concurrency", () => {
  test("two reviews never run the CLI at the same time", async () => {
    let active = 0;
    let peak = 0;
    const runner: ClaudeRunner = async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return success(APPROVE_OUTPUT);
    };
    await Promise.all([review({ runner }), review({ runner }), review({ runner })]);
    expect(peak).toBe(1);
  });

  test("a failed review does not block the next one", async () => {
    await expect(review(scripted([new Error("boom")]))).rejects.toThrow("boom");
    const result = await review(scripted([success(APPROVE_OUTPUT)]));
    expect(result.toolCalls).toHaveLength(3);
  });
});

describe("structuredOutputActive", () => {
  test("OpenAI follows its tool loop; Anthropic is structured only in subscription mode", () => {
    expect(structuredOutputActive({ provider: "openai" }, true)).toBe(true);
    expect(structuredOutputActive({ provider: "openai" }, false)).toBe(false);
    expect(
      structuredOutputActive({ provider: "anthropic", anthropicAuth: "subscription" }, false)
    ).toBe(true);
    expect(structuredOutputActive({ provider: "anthropic", anthropicAuth: "api-key" }, false)).toBe(
      false
    );
    expect(structuredOutputActive({ provider: "anthropic" }, false)).toBe(false);
    expect(structuredOutputActive({ provider: "google" }, false)).toBe(false);
  });
});
