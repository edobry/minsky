/**
 * Per-PR reviewer routing: family detection, the provider order, fallback on a usage
 * limit, and the wiring into `runReview`.
 */
import { afterAll, beforeAll, describe, test, expect } from "bun:test";
import type { Octokit } from "@octokit/rest";
import { REVIEWER_CALLTIME_ENV_VAR_NAMES, type ReviewerConfig } from "./config";
import type { PullRequestContext, SubmittedReview } from "./github-client";
import type { ReviewOutput } from "./providers";
import { runReview, type RunReviewDeps } from "./review-worker";
import { annotateReviewBody } from "./review-log-builders";
import {
  detectImplementerFamily,
  isRoutingEnabled,
  planRoute,
  runWithFallback,
} from "./reviewer-routing";
import { SubscriptionUsageLimitError } from "./subscription-limit-error";

const ROUTE_ENV = REVIEWER_CALLTIME_ENV_VAR_NAMES.ROUTE_BY_AUTHOR;
const CLAUDE_MODEL_ENV = REVIEWER_CALLTIME_ENV_VAR_NAMES.MODEL_ANTHROPIC;
const EXPERIMENT_ENV = REVIEWER_CALLTIME_ENV_VAR_NAMES.EXPERIMENT_MODEL;
const CANDIDATE_CALL = "openai:gpt-candidate";
const CLAUDE_TRAILER = "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>";
const CODEX_TRAILER = "Co-Authored-By: Codex <noreply@openai.com>";
const CODEX_LINE = "Generated with Codex";
const OPENAI_MODEL = "gpt-test";
const CLAUDE_MODEL = "claude-test";

const BASE: ReviewerConfig = {
  appId: 1,
  privateKey: "not-a-real-private-key",
  installationId: 1,
  webhookSecret: "not-a-real-webhook-secret",
  provider: "openai",
  providerApiKey: "",
  providerModel: OPENAI_MODEL,
  openaiAuth: "subscription",
  anthropicAuth: "subscription",
  tier2Enabled: false,
  mcpUrl: undefined,
  mcpToken: undefined,
  port: 0,
  logLevel: "error",
  modelTimeoutMs: 1_000,
  githubTimeoutMs: 1_000,
};

const ENV = { [CLAUDE_MODEL_ENV]: CLAUDE_MODEL };

function providers(route: ReviewerConfig[]): string[] {
  return route.map((config) => `${config.provider}:${config.providerModel}`);
}

function limitError(provider: string): SubscriptionUsageLimitError {
  return new SubscriptionUsageLimitError(provider, "usage_limit_reached");
}

describe("detectImplementerFamily", () => {
  test("a Claude co-author trailer on a commit is anthropic", () => {
    expect(
      detectImplementerFamily({ prBody: "", commitMessages: [`fix: x\n\n${CLAUDE_TRAILER}`] })
    ).toBe("anthropic");
  });

  test("a Claude Code line in the pull request body is anthropic", () => {
    expect(
      detectImplementerFamily({
        prBody: "Summary\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)",
        commitMessages: ["fix: x"],
      })
    ).toBe("anthropic");
  });

  test("an OpenAI co-author trailer is openai", () => {
    expect(
      detectImplementerFamily({ prBody: "", commitMessages: [`fix: x\n\n${CODEX_TRAILER}`] })
    ).toBe("openai");
  });

  test("no marker is unknown", () => {
    expect(detectImplementerFamily({ prBody: "Fixes a bug.", commitMessages: ["fix: x"] })).toBe(
      "unknown"
    );
  });

  test("markers from both families are unknown", () => {
    expect(
      detectImplementerFamily({
        prBody: "",
        commitMessages: [`a\n\n${CLAUDE_TRAILER}`, `b\n\n${CODEX_TRAILER}`],
      })
    ).toBe("unknown");
  });

  test("a trailer quoted in a commit body or a pull request body is not attribution", () => {
    expect(
      detectImplementerFamily({
        prBody: [
          "Detects `Co-Authored-By: Codex <noreply@openai.com>` trailers.",
          "",
          "```",
          CODEX_LINE,
          "```",
          "> Generated with [Claude Code](https://claude.com/claude-code)",
          "This was not generated with Codex.",
        ].join("\n"),
        commitMessages: [
          `feat: detect authorship\n\nExample trailer:\nCo-Authored-By: Codex <noreply@openai.com>\n\nSigned-off-by: A Human <a@example.com>`,
        ],
      })
    ).toBe("unknown");
  });

  test("an example trailer in a last paragraph that also holds prose is not a trailer", () => {
    expect(
      detectImplementerFamily({
        prBody: "",
        commitMessages: [`feat: detect authorship\n\nExample trailer:\n${CODEX_TRAILER}`],
      })
    ).toBe("unknown");
  });

  test("an indented line continues the trailer above it and is not a co-author", () => {
    expect(
      detectImplementerFamily({
        prBody: "",
        commitMessages: [`fix: x\n\nSigned-off-by: A Human <a@example.com>\n  ${CODEX_TRAILER}`],
      })
    ).toBe("unknown");
    expect(
      detectImplementerFamily({
        prBody: "",
        commitMessages: [`fix: x\n\n${CLAUDE_TRAILER}\n\t${CODEX_TRAILER}`],
      })
    ).toBe("anthropic");
  });

  test("an indented code block in the body is not attribution", () => {
    expect(
      detectImplementerFamily({ prBody: `Example:\n\n    ${CODEX_LINE}\n`, commitMessages: [] })
    ).toBe("unknown");
  });

  test("a fence marker indented four spaces does not close a fence", () => {
    expect(
      detectImplementerFamily({
        prBody: ["```", "    ```", CODEX_LINE, "```"].join("\n"),
        commitMessages: [],
      })
    ).toBe("unknown");
  });

  test("a fence closes on a marker indented up to three spaces", () => {
    expect(
      detectImplementerFamily({
        prBody: ["```", CODEX_LINE, "   ```", "Generated with [Claude Code](x)"].join("\n"),
        commitMessages: [],
      })
    ).toBe("anthropic");
  });

  test("a closing marker followed by text, or of the other character, does not close", () => {
    expect(
      detectImplementerFamily({
        prBody: ["```", "``` not a close", "~~~", CODEX_LINE].join("\n"),
        commitMessages: [],
      })
    ).toBe("unknown");
  });

  test("a line that only resembles attribution is not attribution", () => {
    for (const line of [
      `<!-- ${CODEX_LINE} -->`,
      `"${CODEX_LINE}"`,
      `\`${CODEX_LINE}\``,
      `| ${CODEX_LINE} |`,
      `# ${CODEX_LINE}`,
      `Note: ${CODEX_LINE}`,
    ]) {
      expect(detectImplementerFamily({ prBody: line, commitMessages: [] })).toBe("unknown");
    }
  });

  test("a bullet or an emoji before the attribution line is allowed", () => {
    expect(detectImplementerFamily({ prBody: `- ${CODEX_LINE}`, commitMessages: [] })).toBe(
      "openai"
    );
    expect(
      detectImplementerFamily({
        prBody: "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
        commitMessages: [],
      })
    ).toBe("anthropic");
  });

  test("a trailer block of several trailers is read", () => {
    expect(
      detectImplementerFamily({
        prBody: "",
        commitMessages: [`fix: x\n\nSigned-off-by: A Human <a@example.com>\n${CLAUDE_TRAILER}`],
      })
    ).toBe("anthropic");
  });

  test("a three-backtick example inside a four-backtick fence stays fenced", () => {
    expect(
      detectImplementerFamily({
        prBody: ["````markdown", "```", CODEX_LINE, "```", CODEX_LINE, "````"].join("\n"),
        commitMessages: [],
      })
    ).toBe("unknown");
  });

  test("attribution after a closed fence is read", () => {
    expect(
      detectImplementerFamily({
        prBody: ["````", "```", CODEX_LINE, "````", "", "Generated with [Claude Code](x)"].join(
          "\n"
        ),
        commitMessages: [],
      })
    ).toBe("anthropic");
  });

  test("genuine attribution wins over a quoted example of the other family", () => {
    expect(
      detectImplementerFamily({
        prBody:
          "Recognises `Co-Authored-By: Codex <noreply@openai.com>`.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)",
        commitMessages: [
          `feat: x\n\nHandles Co-Authored-By: Codex <noreply@openai.com> lines.\n\n${CLAUDE_TRAILER}`,
        ],
      })
    ).toBe("anthropic");
  });

  test("a subject-only commit has no trailers", () => {
    expect(detectImplementerFamily({ prBody: "", commitMessages: [CLAUDE_TRAILER] })).toBe(
      "unknown"
    );
  });

  test("prose that only mentions a model is not a marker", () => {
    expect(
      detectImplementerFamily({
        prBody: "Adds a Claude reviewer and compares it with Codex and GPT-5.",
        commitMessages: ["feat: support claude and openai providers"],
      })
    ).toBe("unknown");
  });
});

describe("planRoute", () => {
  test("a Claude-written pull request goes to OpenAI first, Claude as fallback", () => {
    const route = planRoute(BASE, "anthropic", ENV);
    expect(providers(route)).toEqual([`openai:${OPENAI_MODEL}`, `anthropic:${CLAUDE_MODEL}`]);
    expect(route.map((config) => config.route?.role)).toEqual(["primary", "fallback"]);
  });

  test("an OpenAI-written pull request goes to Claude first, OpenAI as fallback", () => {
    const route = planRoute(BASE, "openai", ENV);
    expect(providers(route)).toEqual([`anthropic:${CLAUDE_MODEL}`, `openai:${OPENAI_MODEL}`]);
    expect(route[0]?.route?.isDefaultProvider).toBe(false);
    expect(route[0]?.providerApiKey).toBe("");
  });

  test("unknown authorship uses the default provider first", () => {
    expect(providers(planRoute(BASE, "unknown", ENV))).toEqual([
      `openai:${OPENAI_MODEL}`,
      `anthropic:${CLAUDE_MODEL}`,
    ]);
  });

  test("a provider with neither subscription auth nor an API key is left out, and the review says so", () => {
    const route = planRoute({ ...BASE, anthropicAuth: "api-key" }, "openai", {});
    expect(providers(route)).toEqual([`openai:${OPENAI_MODEL}`]);
    expect(route[0]?.route?.note).toContain("Same model family as the author (openai)");
  });

  test("an API key makes a non-default provider routable", () => {
    const route = planRoute({ ...BASE, anthropicAuth: "api-key" }, "openai", {
      ANTHROPIC_API_KEY: "not-a-real-key",
    });
    expect(route[0]?.provider).toBe("anthropic");
    expect(route[0]?.providerApiKey).toBe("not-a-real-key");
    expect(route[0]?.providerModel).toBe("claude-sonnet-4-6");
  });
});

describe("runWithFallback", () => {
  const route = planRoute(BASE, "anthropic", ENV);

  test("the first provider's result is returned and the second is not tried", async () => {
    const tried: string[] = [];
    const result = await runWithFallback(
      route,
      async (config) => {
        tried.push(config.provider);
        return "ok";
      },
      () => undefined
    );
    expect(result).toBe("ok");
    expect(tried).toEqual(["openai"]);
  });

  test("a usage limit moves to the next provider, with a note naming the same family", async () => {
    const notes: Array<string | undefined> = [];
    const fallbacks: string[] = [];
    const result = await runWithFallback(
      route,
      async (config) => {
        notes.push(config.route?.note);
        if (config.provider === "openai") throw limitError("openai");
        return config.provider;
      },
      ({ from, to }) => fallbacks.push(`${from.provider}->${to?.provider ?? "none"}`)
    );
    expect(result).toBe("anthropic");
    expect(fallbacks).toEqual(["openai->anthropic"]);
    expect(notes[0]).toBeUndefined();
    expect(notes[1]).toBe(
      "Fallback reviewer: the openai plan had no usage left. Same model family as the author (anthropic)."
    );
  });

  test("a usage limit wrapped as a cause still falls back", async () => {
    const result = await runWithFallback(
      route,
      async (config) => {
        if (config.provider === "openai") {
          throw new Error("chunk 2 failed", { cause: limitError("openai") });
        }
        return config.provider;
      },
      () => undefined
    );
    expect(result).toBe("anthropic");
  });

  test("any other error is rethrown without trying the next provider", async () => {
    const tried: string[] = [];
    const attempt = runWithFallback(
      route,
      async (config) => {
        tried.push(config.provider);
        throw new Error("GitHub 502");
      },
      () => undefined
    );
    await expect(attempt).rejects.toThrow("GitHub 502");
    expect(tried).toEqual(["openai"]);
  });

  test("every provider out of usage throws one usage-limit error naming them all", async () => {
    const attempt = runWithFallback(
      route,
      async (config) => {
        throw limitError(config.provider);
      },
      () => undefined
    );
    await expect(attempt).rejects.toBeInstanceOf(SubscriptionUsageLimitError);
    await expect(attempt).rejects.toThrow("openai, anthropic");
  });
});

describe("annotateReviewBody", () => {
  test("a routing note appears in the header under the reviewer line", () => {
    const body = annotateReviewBody(
      "APPROVE",
      { provider: "anthropic", model: CLAUDE_MODEL },
      3,
      false,
      undefined,
      "Fallback reviewer: the openai plan had no usage left."
    );
    expect(body).toContain(`via \`anthropic:${CLAUDE_MODEL}\``);
    expect(body).toContain("Tier: 3\nFallback reviewer: the openai plan had no usage left.");
  });

  test("without a note the header is unchanged", () => {
    const body = annotateReviewBody(
      "APPROVE",
      { provider: "openai", model: OPENAI_MODEL },
      3,
      false
    );
    expect(body).toContain("Tier: 3\n\n---\n\n");
  });
});

// ---------------------------------------------------------------------------
// runReview wiring
// ---------------------------------------------------------------------------

const PR_CONTEXT: PullRequestContext = {
  number: 5254,
  title: "A routed pull request",
  body: "<!-- minsky:tier=3 -->",
  owner: "edobry",
  repo: "minsky",
  headOwner: "edobry",
  headRepo: "minsky",
  isForkedPR: false,
  branchName: "task/mt-5254",
  baseBranch: "main",
  diff: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new",
  headSha: "5254abc4d5e6f708192a3b4c5d6e7f8091a2b3c4",
  filesChanged: ["a.ts"],
  fileEntries: [{ filename: "a.ts", status: "modified", additions: 1, deletions: 1 }],
  changedFilesCount: 1,
};

const SUBMITTED: SubmittedReview = {
  id: 1,
  htmlUrl: "https://github.com/edobry/minsky/pull/5254#pullrequestreview-1",
};

interface Harness {
  deps: RunReviewDeps;
  /** `provider:model` of each model call, in order. */
  calls: string[];
  /** Review bodies submitted. */
  bodies: string[];
}

function harness(
  commitMessages: string[],
  outOfUsage: ReadonlySet<string> = new Set(),
  signalsFail = false,
  prBody = PR_CONTEXT.body
): Harness {
  const calls: string[] = [];
  const bodies: string[] = [];
  const deps: RunReviewDeps = {
    octokitFactory: async () => ({}) as unknown as Octokit,
    prContextFetcher: async () => ({ ...PR_CONTEXT, body: prBody }),
    appIdentityFetcher: async () => ({ login: "minsky-reviewer[bot]" }),
    priorReviewFetcher: async () => [],
    commitMessageFetcher: async () => {
      if (signalsFail) throw new Error("GitHub 502");
      return commitMessages.map((message, index) => ({ sha: `sha-${index}`, message }));
    },
    reviewerCaller: async (config) => {
      calls.push(`${config.provider}:${config.providerModel}`);
      if (outOfUsage.has(config.provider)) throw limitError(config.provider);
      const output: ReviewOutput = {
        text: "## Findings\n\nNothing blocking.\n\nAPPROVE",
        provider: config.provider,
        model: config.providerModel,
        toolCalls: [],
      };
      return output;
    },
    bodySanitizer: (body) => ({
      action: "passthrough",
      body,
      meta: { originalLength: body.length, cleanedLength: body.length, reason: "clean" },
    }),
    reviewSubmitter: async (_octokit, _owner, _repo, _pr, _event, body) => {
      bodies.push(body);
      return SUBMITTED;
    },
    guardedSubmitter: async (input) => {
      bodies.push(input.body);
      return SUBMITTED;
    },
    checkRunPublisher: async () => undefined,
    timingRecorder: async () => {},
    metricsRecorder: async () => {},
    eventEmitter: async () => {},
  };
  return { deps, calls, bodies };
}

async function review(h: Harness, routing: boolean) {
  const saved = {
    route: process.env[ROUTE_ENV],
    model: process.env[CLAUDE_MODEL_ENV],
    experiment: process.env[EXPERIMENT_ENV],
  };
  if (routing) process.env[ROUTE_ENV] = "true";
  else delete process.env[ROUTE_ENV];
  process.env[CLAUDE_MODEL_ENV] = CLAUDE_MODEL;
  process.env[EXPERIMENT_ENV] = "gpt-candidate";
  try {
    return await runReview(
      BASE,
      "edobry",
      "minsky",
      PR_CONTEXT.number,
      "a-human-contributor",
      "delivery-mt5254",
      PR_CONTEXT.headSha,
      h.deps
    );
  } finally {
    for (const [name, value] of [
      [ROUTE_ENV, saved.route],
      [CLAUDE_MODEL_ENV, saved.model],
      [EXPERIMENT_ENV, saved.experiment],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe("runReview with per-PR routing", () => {
  // These tests run the whole review path with stubbed collaborators. A collaborator
  // that is not stubbed must fail the test, not reach a provider with the operator's
  // real subscription login.
  const realFetch = globalThis.fetch;
  beforeAll(() => {
    globalThis.fetch = (async (input: unknown) => {
      throw new Error(`network access attempted from a routing test: ${String(input)}`);
    }) as unknown as typeof fetch;
  });
  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  test("isRoutingEnabled is off unless the variable is exactly true", () => {
    expect(isRoutingEnabled({})).toBe(false);
    expect(isRoutingEnabled({ [ROUTE_ENV]: "1" })).toBe(false);
    expect(isRoutingEnabled({ [ROUTE_ENV]: "true" })).toBe(true);
  });

  test("a pull request with a Claude trailer is reviewed by OpenAI", async () => {
    const h = harness([`fix: x\n\n${CLAUDE_TRAILER}`]);
    const result = await review(h, true);
    expect(result.status).toBe("reviewed");
    // PR 5254 is even, so the default provider's experiment model applies.
    expect(h.calls).toEqual([CANDIDATE_CALL]);
    expect(h.bodies[0]).not.toContain("Fallback reviewer");
  });

  test("a pull request with an OpenAI trailer is reviewed by Claude, without the OpenAI experiment model", async () => {
    const h = harness([`fix: x\n\n${CODEX_TRAILER}`]);
    const result = await review(h, true);
    expect(result.status).toBe("reviewed");
    expect(h.calls).toEqual([`anthropic:${CLAUDE_MODEL}`]);
  });

  test("unknown authorship is reviewed by the default provider", async () => {
    const h = harness(["fix: x"]);
    await review(h, true);
    expect(h.calls).toEqual([CANDIDATE_CALL]);
  });

  test("a failed commit read still routes on the pull request body", async () => {
    const h = harness([], new Set(), true, `${PR_CONTEXT.body}\n\nGenerated with Codex`);
    const result = await review(h, true);
    expect(result.status).toBe("reviewed");
    expect(h.calls).toEqual([`anthropic:${CLAUDE_MODEL}`]);
  });

  test("a failed commit read with no attribution in the body uses the default provider", async () => {
    const h = harness([], new Set(), true);
    const result = await review(h, true);
    expect(result.status).toBe("reviewed");
    expect(h.calls).toEqual([CANDIDATE_CALL]);
  });

  test("a fallback runs inside one lease: the marker is taken once and released once", async () => {
    const h = harness([`fix: x\n\n${CLAUDE_TRAILER}`], new Set(["openai"]));
    const statements: string[] = [];
    let contextFetches = 0;
    h.deps.prContextFetcher = async () => {
      contextFetches += 1;
      return PR_CONTEXT;
    };
    h.deps.db = {
      execute: async (query: unknown) => {
        statements.push(JSON.stringify(query));
        return statements.length === 1 ? [{ id: "marker-row-1" }] : [];
      },
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    } as unknown as RunReviewDeps["db"];
    const result = await review(h, true);
    expect(result.status).toBe("reviewed");
    expect(h.calls).toEqual([CANDIDATE_CALL, `anthropic:${CLAUDE_MODEL}`]);
    // One acquire and one release. A second acquire would have been denied by this
    // stub and returned a concurrent_inflight skip instead of a review.
    expect(statements).toHaveLength(2);
    expect(contextFetches).toBe(1);
  });

  test("OpenAI out of usage: Claude reviews and the header says it is a same-family fallback", async () => {
    const h = harness([`fix: x\n\n${CLAUDE_TRAILER}`], new Set(["openai"]));
    const result = await review(h, true);
    expect(result.status).toBe("reviewed");
    expect(h.calls).toEqual([CANDIDATE_CALL, `anthropic:${CLAUDE_MODEL}`]);
    expect(h.bodies).toHaveLength(1);
    expect(h.bodies[0]).toContain(`via \`anthropic:${CLAUDE_MODEL}\``);
    expect(h.bodies[0]).toContain(
      "Fallback reviewer: the openai plan had no usage left. Same model family as the author (anthropic)."
    );
  });

  test("both plans out of usage: no review is posted and a usage-limit error is thrown", async () => {
    const h = harness([`fix: x\n\n${CLAUDE_TRAILER}`], new Set(["openai", "anthropic"]));
    await expect(review(h, true)).rejects.toBeInstanceOf(SubscriptionUsageLimitError);
    expect(h.bodies).toEqual([]);
  });

  test("routing off: the default provider reviews whatever the authorship, and a limit is not caught", async () => {
    const h = harness([`fix: x\n\n${CODEX_TRAILER}`]);
    await review(h, false);
    expect(h.calls).toEqual([CANDIDATE_CALL]);

    const limited = harness([], new Set(["openai"]));
    await expect(review(limited, false)).rejects.toBeInstanceOf(SubscriptionUsageLimitError);
    expect(limited.calls).toEqual([CANDIDATE_CALL]);
  });
});
