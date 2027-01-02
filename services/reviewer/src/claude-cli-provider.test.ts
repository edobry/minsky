import { afterEach, describe, expect, test } from "bun:test";
import { clock, untilTrue } from "@minsky/shared/test-support/fake-clock";
import { providerReview, ReviewDrain } from "./review-drain";
import { createLogger, LogMode, withReviewLogger, type LogContext } from "./logger";
import { join } from "node:path";
import { processLiveness } from "@minsky/shared/conversation-pid-map";
import {
  captureProviderChildError,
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
import { relayCaller } from "./claude-file-tools-mcp";
import { structuredOutputActive } from "./review-decisions";
import { SubscriptionSignInError, SubscriptionUsageLimitError } from "./subscription-limit-error";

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
    const reports: unknown[] = [];
    const stop = providerTreeStopper(
      child,
      true,
      (group) => delivered.push(group),
      (err) => reports.push(err)
    );
    stop();
    stop();
    stop();
    expect(delivered).toEqual([-73]);
    expect(reports).toEqual([]);
  });

  /**
   * A stopper whose group signal fails with each code in turn (the last one repeats;
   * "ok" delivers). Re-checks are queued and run by hand.
   */
  function stubbornGroup(codes: string[], exitCode: number | null = 0) {
    const kills: string[] = [];
    const reports: unknown[] = [];
    const rechecks: Array<() => void> = [];
    let attempts = 0;
    const child = { pid: 81, exitCode, signalCode: null, kill: () => kills.push("cli") };
    const stop = providerTreeStopper(
      child,
      true,
      () => {
        const code = codes[Math.min(attempts++, codes.length - 1)];
        if (code !== "ok") throw Object.assign(new Error(`kill ${code}`), { code });
      },
      (err) => reports.push(err),
      (run) => rechecks.push(run)
    );
    const runRechecks = () => {
      while (rechecks.length > 0) rechecks.shift()?.();
    };
    return { stop, runRechecks, kills, reports, attempts: () => attempts };
  }

  test.each([["ESRCH"], ["ok"]])(
    "EPERM from an exited CLI's group that then answers %s is not reported",
    (later) => {
      const group = stubbornGroup(["EPERM", later]);
      group.stop();
      group.stop(); // a second caller while the re-check is pending adds nothing
      group.runRechecks();
      group.stop();
      expect(group.attempts()).toBe(2);
      expect(group.reports).toEqual([]);
    }
  );

  test("a group that keeps answering EPERM is reported once", () => {
    const group = stubbornGroup(["EPERM"]);
    group.stop();
    expect(group.reports).toEqual([]);
    group.runRechecks();
    expect(group.attempts()).toBe(4);
    expect(group.reports).toEqual([expect.objectContaining({ code: "EPERM" })]);
  });

  test.each([
    ["an unexpected error after exit", "EINVAL", 0, []],
    ["EPERM while the CLI is still running", "EPERM", null, ["cli"]],
  ])("%s is reported, not thrown", (_name, code, exitCode, kills) => {
    const group = stubbornGroup([code], exitCode);
    expect(group.stop).not.toThrow();
    expect(group.reports).toEqual([expect.objectContaining({ code })]);
    expect(group.kills).toEqual(kills);
  });

  test("captures cleanup and guard errors under the attempt that created the callbacks", () => {
    // A shared delivery can have two attempts. The first child's callbacks may run in the second.
    const rows: LogContext[] = [];
    const root = createLogger(LogMode.STRUCTURED, "error", (_level, _message, fields) => {
      rows.push(fields ?? {});
    });
    const delivery = "425defa1-c67e-4fd6-88b4-777e2c28bceb";
    const label = `owner/repo#7 delivery=${delivery}`;
    const report = withReviewLogger(
      delivery,
      7,
      () => providerReview.run(label, () => captureProviderChildError()),
      root,
      () => "first"
    );
    withReviewLogger(
      delivery,
      7,
      () => {
        report("reviewer.claude_group_cleanup_failed", { pid: 81, code: "EINVAL" });
        report("reviewer.claude_guard_failed", { pid: 81 });
      },
      root,
      () => "second"
    );
    const expected = {
      delivery_id: delivery,
      pr_number: 7,
      review_attempt: "first",
      review: label,
    };
    expect(rows).toEqual([
      { ...expected, pid: 81, code: "EINVAL" },
      { ...expected, pid: 81 },
    ]);
  });

  test("a group failure is logged under the review that started the process", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const child = providerReview.run("owner/repo#7", () =>
      spawnProviderChild(
        process.execPath,
        { argv: ["-e", ""], cwd: "/", stdin: "", env: {} },
        () => {
          throw Object.assign(new Error("kill EINVAL"), { code: "EINVAL" });
        },
        (_message, context) => lines.push(context)
      )
    );
    await child.exited;
    await Bun.sleep(0);
    expect(lines).toEqual([
      expect.objectContaining({
        event: "reviewer.claude_group_cleanup_failed",
        review: "owner/repo#7",
        pid: child.pid,
        code: "EINVAL",
      }),
    ]);
  });

  test("twelve CLIs at once, whose helpers die with them, leave no unhandled rejection", async () => {
    // macOS answers EPERM for a group whose last members are already dying. It is a
    // race, so this runs three rounds; Linux does not answer that way.
    const script = `for (let i = 0; i < 6; i++) Bun.spawn(["/usr/bin/true"], {stdout:"ignore", stderr:"ignore"}); process.exit(0);`;
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      for (let round = 0; round < 3; round++) {
        await Promise.all(
          Array.from(
            { length: 12 },
            () =>
              spawnProviderChild(process.execPath, {
                argv: ["-e", script],
                cwd: "/",
                stdin: "",
                env: {},
              }).exited
          )
        );
        await Bun.sleep(100);
      }
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  }, 30000);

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

  test("a CLI ends when the process that started it is killed", async () => {
    const parent = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { spawnProviderChild } = await import(${JSON.stringify(join(import.meta.dir, "claude-cli-provider.ts"))});
         const cli = spawnProviderChild("sleep", { argv: ["60"], cwd: "/", stdin: "", env: {} });
         console.log("pid " + cli.pid);
         await cli.exited;`,
      ],
      { stdout: "pipe" }
    );
    const { value } = await parent.stdout.getReader().read();
    const cli = Number(new TextDecoder().decode(value).match(/pid (\d+)/)?.[1]);
    expect(processLiveness(cli)).toBe("alive");

    parent.kill("SIGKILL");
    await parent.exited;

    for (let i = 0; i < 100 && processLiveness(cli) !== "dead"; i++) await Bun.sleep(20);
    expect(processLiveness(cli)).toBe("dead");
  });

  test("a CLI that still runs is left alone, also through garbage collections", async () => {
    // If this process's end of the guard's pipe were collected, the guard would end the CLI.
    const child = spawnProviderChild(process.execPath, {
      argv: ["-e", 'await Bun.sleep(800); console.log("done")'],
      cwd: "/",
      stdin: "",
      env: {},
    });
    for (let i = 0; i < 10; i++) {
      Bun.gc(true);
      await Bun.sleep(40);
    }
    expect(await new Response(child.stdout).text()).toBe("done\n");
    expect(await child.exited).toBe(0);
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

  // What claude 2.1.353 printed on 2026-12-22 in a container, against a stand-in server.
  for (const [name, body] of Object.entries({
    missing: { api_error_status: null, result: "Not logged in · Please run /login" },
    revoked: {
      api_error_status: 401,
      result: "Failed to authenticate. API Error: 401 OAuth token has been revoked.",
    },
    expired: {
      api_error_status: 401,
      result:
        "Failed to authenticate. API Error: 401 OAuth token has expired. Please obtain a new token or refresh your existing token.",
    },
    wrong: {
      api_error_status: 401,
      result: "Failed to authenticate. API Error: 401 Invalid bearer token",
    },
  }))
    test(`a ${name} sign-in is its own error and says what to do`, async () => {
      const run = scripted([failure({ subtype: "success", ...body })]);
      const outcome = review(run);
      await expect(outcome).rejects.toBeInstanceOf(SubscriptionSignInError);
      await expect(outcome).rejects.not.toBeInstanceOf(SubscriptionUsageLimitError);
      await expect(outcome).rejects.toThrow("claude setup-token");
      expect(run.requests).toHaveLength(1);
    });

  test("a 403 lets the other plan review, but does not blame the token", async () => {
    const outcome = review(
      scripted([failure({ api_error_status: 403, result: "API Error: 403 Forbidden" })])
    );
    await expect(outcome).rejects.toBeInstanceOf(SubscriptionSignInError);
    await expect(outcome).rejects.toMatchObject({ refused: "access" });
    await expect(outcome).rejects.toThrow("403 Forbidden");
    await expect(outcome).rejects.not.toThrow("setup-token");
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
  /** Like `realScratch`, every review gets a new directory, here in one shared map. */
  function sharedScratch() {
    const files = new Map<string, string>();
    let made = 0;
    const scratch: ClaudeScratch = {
      makeDir: async () => `/scratch/${++made}`,
      writeFile: async (path, content) => {
        files.set(path, content);
      },
      remove: async () => undefined,
    };
    return { scratch, files };
  }

  /** Resolves for every caller once `count` callers have arrived, or rejects on abort. */
  function meetingPoint(count: number) {
    let arrived = 0;
    let open = () => {};
    const everyone = new Promise<void>((resolve) => (open = resolve));
    return (signal?: AbortSignal): Promise<void> => {
      if (++arrived === count) open();
      return Promise.race([
        everyone,
        new Promise<never>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
      ]);
    };
  }

  afterEach(() => clock.useRealTimers());

  const approveAs = (id: string) =>
    success({ ...APPROVE_OUTPUT, conclude: { event: "APPROVE", summary: id } });

  test("reviews requested together all run at once, each with its own folder, file tools and result", async () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    const { scratch, files } = sharedScratch();
    const meet = meetingPoint(ids.length);
    const folders = new Set<string>();
    const runner: ClaudeRunner = async (request) => {
      await meet(request.signal);
      folders.add(request.cwd);
      const relay = JSON.parse(files.get(`${request.cwd}/relay.json`) ?? "{}");
      const owner = await relayCaller(relay)("read_file", { path: "x" });
      return approveAs(`${request.stdin} ${owner}`);
    };
    const results = await Promise.all(
      ids.map((id) =>
        runClaudeCliReview({
          model: MODEL,
          systemPrompt: SYSTEM_PROMPT,
          userPrompt: id,
          timeoutMs: 2000,
          env: {},
          runner,
          scratch,
          fileTools: async () => `files-of-${id}`,
        })
      )
    );
    expect(results.map((result) => result.text)).toEqual(ids.map((id) => `${id} files-of-${id}`));
    expect(results.map((result) => result.fileToolCalls)).toEqual(ids.map(() => 1));
    expect(folders.size).toBe(ids.length);
  });

  test("a failed, a limited and a timed-out review leave the one beside them alone", async () => {
    const meet = meetingPoint(4);
    const run = (userPrompt: string, outcome: ClaudeRunner, timeoutMs = 2000) =>
      runClaudeCliReview({
        model: MODEL,
        systemPrompt: SYSTEM_PROMPT,
        userPrompt,
        timeoutMs,
        env: {},
        runner: async (request) => {
          await meet(request.signal);
          return outcome(request);
        },
        scratch: sharedScratch().scratch,
      });
    clock.useFakeTimers();
    let working = 0;
    const slow = run(
      "timed out",
      (request) => {
        working++;
        return meetingPoint(2)(request.signal).then(() => approveAs(""));
      },
      200
    );
    const all = Promise.allSettled([
      run("failed", async () => ({ exitCode: 1, stdout: "", stderr: "boom" })),
      run("limited", async () => ({ exitCode: 1, stdout: "", stderr: "usage limit reached" })),
      slow,
      // Outlasts the 200ms limit beside it, and fails if its own signal is aborted.
      run("approved", async (request) => {
        working++;
        await Promise.race([slow.catch(() => {}), meetingPoint(2)(request.signal)]);
        return approveAs("approved");
      }),
    ]);
    await untilTrue(() => working === 2);
    clock.advanceTimersByTime(200);
    const [failed, limited, timedOut, approved] = await all;
    expect(failed).toMatchObject({ status: "rejected" });
    expect(String((failed as PromiseRejectedResult).reason)).toContain("boom");
    expect((limited as PromiseRejectedResult).reason).toBeInstanceOf(SubscriptionUsageLimitError);
    expect(String((timedOut as PromiseRejectedResult).reason)).toContain("timed out after 200ms");
    expect(approved).toMatchObject({ status: "fulfilled", value: { text: "approved" } });
  });

  test("a shutdown waits for every review that is running", async () => {
    const drain = new ReviewDrain();
    const meet = meetingPoint(4); // the three reviews and this test
    const finish: Array<() => void> = [];
    const runner: ClaudeRunner = async (request) => {
      const finished = new Promise<void>((resolve) => finish.push(resolve));
      await meet(request.signal);
      await finished;
      return success(APPROVE_OUTPUT);
    };
    const reviews = [1, 2, 3].map(() => drain.review(() => review({ runner })));
    await Promise.race([meet(), ...reviews]);
    expect(drain.inflightCount).toBe(3);

    let outcome: string | undefined;
    const closed = drain.close(5000).then((result) => (outcome = result));
    for (const [index, running] of reviews.entries()) {
      expect(outcome).toBeUndefined();
      finish[index]?.();
      await running;
    }
    expect(await closed).toBe("drained");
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
    expect(structuredOutputActive({ provider: "google", googleAuth: "subscription" }, false)).toBe(
      true
    );
    expect(structuredOutputActive({ provider: "grok" }, false)).toBe(true);
  });
});
