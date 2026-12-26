import { describe, test, expect } from "bun:test";
import type { Octokit } from "@octokit/rest";
import {
  hasCurrentReviewerApproval,
  reviewedHeadFromBody,
  reviewerHeadMarker,
} from "@minsky/domain/repository/review-verdict";
import { parseReviewFindings } from "@minsky/domain/session/commands/pr-wait-for-review-subcommand";
import {
  mapComposedToReviewInlineComments,
  submitReviewWithGuards,
  type GuardedSubmitInput,
} from "./guarded-submit";
import {
  isBotReviewerEntry,
  summarizePriorReviews,
  countBlockingFindings,
} from "./prior-review-summary";
import { sanitizeReviewBody } from "./sanitize";
import { parsePriorReviewFindings } from "./severity-recovery";
import { parseFindingsWithText } from "./refutation-recovery";
import { parseProvenance, serializeProvenance, extractProvenance } from "./review-provenance";
import type { ComposedInlineComment } from "./compose-review";
import {
  formatUnanchoredFindings,
  partitionInlineComments,
  parseRightSideAnchorableLines,
} from "./anchor-validation";

const OWNER = "edobry";
const REPO = "minsky";
const BASE = "main";
const SHA_LENGTH = 40;
const HEAD = "a".repeat(SHA_LENGTH);
const NEXT_HEAD = "b".repeat(SHA_LENGTH);
const BOT = "minsky-reviewer[bot]";
const INVALID_HEAD = "Cannot submit review without a valid reviewed head";

type ReviewRequest = { body: string; commit_id?: string };

function captureReviews(requests: ReviewRequest[]) {
  return async (request: ReviewRequest) => {
    requests.push(request);
    return { data: { id: 52, html_url: "https://example.test/review/52" } };
  };
}

describe("submitReviewWithGuards", () => {
  const provenance = extractProvenance([]);
  const body = `**Independent adversarial review (Chinese-wall)**\nApproved\n${serializeProvenance(provenance)}`;

  async function submit(input: Partial<GuardedSubmitInput> = {}, requests: ReviewRequest[] = []) {
    const octokit = { rest: { pulls: { createReview: captureReviews(requests) } } };
    await submitReviewWithGuards({
      owner: OWNER,
      repo: REPO,
      baseBranch: BASE,
      prNumber: 1,
      event: "APPROVE",
      body,
      composedInlineComments: [],
      diff: "",
      headSha: HEAD,
      timeoutMs: 30_000,
      ...input,
      octokit: octokit as unknown as Octokit,
    });
    expect(requests).toHaveLength(1);
    const request = requests[0];
    if (!request) throw new Error("Missing review submission");
    return request;
  }

  // mt#4316: an empty head used to omit commit_id and silently target the latest commit.
  for (const [description, head, event] of [
    ["empty", "", "APPROVE"],
    ["abbreviated", HEAD.slice(0, 9), "REQUEST_CHANGES"],
    ["non-hex", "z".repeat(SHA_LENGTH), "COMMENT"],
    ["uppercase", HEAD.toUpperCase(), "APPROVE"],
    ["multiline", `${HEAD} -->\n${NEXT_HEAD}`, "REQUEST_CHANGES"],
  ] as const) {
    test(`refuses ${event} before posting when the head is ${description}`, async () => {
      const requests: ReviewRequest[] = [];

      await expect(submit({ headSha: head, event }, requests)).rejects.toThrow(INVALID_HEAD);
      expect(requests).toHaveLength(0);
    });
  }

  test("permits a missing head on an unprotected base", async () => {
    const request = await submit({ baseBranch: "next", headSha: "" });
    expect(request).not.toHaveProperty("commit_id");
    expect(request.body).toBe(body);
  });

  test("compacts demoted comments from their original bodies without losing blockers", async () => {
    const request = await submit({
      event: "REQUEST_CHANGES",
      blockingSummaries: [{ file: "src/a.ts", line: 9, summary: "Block the write" }],
      composedInlineComments: [
        { file: "old.ts", line: 7, body: `Check input\n${"x".repeat(66_000)}` },
        { file: "other.ts", line: 2, body: "Keep me" },
      ],
    });
    expect(request.body.length).toBeLessThanOrEqual(65_536);
    expect(request.body).toContain("[BLOCKING] src/a.ts:9 — Block the write");
    expect(request.body).toContain("`old.ts:7` — Check input");
    expect(request.body).toContain("`other.ts:2` — Keep me");
    expect(request.body).toContain("shortened");
  });

  test("preserves the original demotion section when the complete review fits", async () => {
    const request = await submit({
      event: "COMMENT",
      composedInlineComments: [{ file: "old.ts", line: 7, body: "Check input\nMore detail" }],
    });
    const rendered = formatUnanchoredFindings([
      { path: "old.ts", line: 7, body: "Check input\nMore detail" },
    ]);
    expect(request.body).toBe(`${reviewerHeadMarker(HEAD)}\n${body}${rendered}`);
  });

  test("forwards structured blockers when the head marker tips the body over the limit", async () => {
    const text = "- [BLOCKING] example.ts:4 — quoted example".padEnd(65_530, " ");
    const request = await submit({
      event: "REQUEST_CHANGES",
      body: text,
      blockingSummaries: [
        { file: "real.ts", line: 12, lineEnd: 14, side: "LEFT", summary: "Keep\n  this part" },
      ],
    });
    expect(request.commit_id).toBe(HEAD);
    expect(reviewedHeadFromBody(request.body)).toBe(HEAD);
    expect(request.body.startsWith(reviewerHeadMarker(HEAD))).toBe(true);
    expect(request.body).toContain("[BLOCKING] real.ts:12-14 (LEFT) — Keep this part");
    expect(request.body).not.toContain("example.ts");
  });

  test("pins approval to the reviewed head and preserves prior-review provenance", async () => {
    const request = await submit();
    expect(request.commit_id).toBe(HEAD);
    expect(request.body).toBe(`<!-- minsky-reviewed-head:${HEAD} -->\n${body}`);
    const review = {
      ...request,
      user: { login: BOT, id: 278512143 },
      state: "APPROVED",
      submitted_at: "2026-12-01T10:00:00Z",
    };
    expect(isBotReviewerEntry({ ...review, userLogin: BOT })).toBe(true);
    expect(parseProvenance(request.body)).toEqual(provenance);
    expect(hasCurrentReviewerApproval([review], HEAD)).toBe(true);
    const moved = { ...review, commit_id: NEXT_HEAD };
    expect(hasCurrentReviewerApproval([moved], NEXT_HEAD)).toBe(false);
  });

  // What reads the text of earlier reviews must not see a difference (mt#6041).
  const findingsBody = [
    "**Independent adversarial review (Chinese-wall)**",
    "Reviewer: `minsky-reviewer[bot]` via `openai:gpt-5`",
    "Tier: 3",
    "",
    "---",
    "",
    "## Findings",
    "",
    "- [BLOCKING] src/a.ts:10 \u2014 Wrong value",
    "  It returns the old one.",
    "",
    serializeProvenance(provenance),
  ].join("\n");

  function read(text: string) {
    const prior = {
      id: 1,
      state: "CHANGES_REQUESTED" as const,
      submittedAt: "2026-12-01T10:00:00Z",
      commitId: HEAD,
      userLogin: BOT,
      body: sanitizeReviewBody(text).body,
    };
    return {
      included: isBotReviewerEntry({ ...prior, body: text }),
      sanitized: sanitizeReviewBody(text).action,
      sameHead: summarizePriorReviews([prior], HEAD).markdown,
      olderHead: summarizePriorReviews([prior], NEXT_HEAD).markdown,
      findings: parsePriorReviewFindings([prior.body]),
      findingsWithText: parseFindingsWithText(prior.body),
      blocking: countBlockingFindings(prior.body),
      waitTool: parseReviewFindings(prior.body),
      provenance: parseProvenance(text),
      approved: hasCurrentReviewerApproval(
        [
          {
            body: text,
            commit_id: HEAD,
            state: "CHANGES_REQUESTED",
            submitted_at: prior.submittedAt,
            user: { login: prior.userLogin, id: 278512143 },
          },
        ],
        HEAD
      ),
    };
  }

  for (const event of ["REQUEST_CHANGES", "COMMENT"] as const) {
    test(`${event} carries the reviewed head, and readers of it see no difference`, async () => {
      const request = await submit({ event, body: findingsBody });
      expect(request.commit_id).toBe(HEAD);
      expect(request.body).toBe(`${reviewerHeadMarker(HEAD)}\n${findingsBody}`);
      expect(read(request.body)).toEqual(read(findingsBody));
      expect(read(request.body).findings).toHaveLength(1);
    });
  }

  test("leaves review submission unchanged for other repositories or bases", async () => {
    for (const target of [{ repo: "other" }, { baseBranch: "next" }]) {
      const request = await submit(target);
      expect(request.body).toBe(body);
      expect(request).not.toHaveProperty("commit_id");
    }
  });
});

describe("reviewed revision in runReview", () => {
  const file = "src/value.ts";
  const oldLine = "export const value = 1;";
  const newLine = "export const value = 2;";
  const config = {
    appId: 1,
    privateKey: "",
    installationId: 1,
    webhookSecret: "",
    provider: "openai",
    providerApiKey: "",
    providerModel: "fixture",
    tier2Enabled: false,
    mcpUrl: undefined,
    mcpToken: undefined,
    port: 0,
    logLevel: "error",
    modelTimeoutMs: 1_000,
    githubTimeoutMs: 1_000,
  } as const;

  // The PR moves, but fetching the file by revision always returns that revision's bytes.
  function worker(initial: string, push?: "during fetch" | "after read") {
    let current = initial;
    const lineAt = (ref: string) => (ref === NEXT_HEAD ? newLine : oldLine);
    const requests: ReviewRequest[] = [];
    const reads: string[] = [];
    const prompts: string[] = [];
    const octokit = {
      rest: {
        pulls: {
          get: async () => ({
            data: {
              number: 1,
              title: "Change the value",
              body: "<!-- minsky:tier=3 -->",
              head: { ref: "change", sha: current },
              base: { ref: BASE, sha: "0".repeat(SHA_LENGTH) },
              changed_files: 1,
            },
          }),
          createReview: captureReviews(requests),
        },
        repos: {
          getContent: async ({ ref, path }: { ref: string; path: string }) => {
            if (path !== file) throw new Error(`Unexpected file: ${path}`);
            reads.push(ref);
            const content = Buffer.from(lineAt(ref)).toString("base64");
            return { data: { type: "file", content, encoding: "base64" } };
          },
        },
      },
      request: async () => {
        if (push === "during fetch") current = NEXT_HEAD;
        const header = `diff --git a/${file} b/${file}\n--- /dev/null\n+++ b/${file}`;
        return { data: `${header}\n@@ -0,0 +1 @@\n+${lineAt(current)}` };
      },
      paginate: async () => [{ filename: file, status: "added", additions: 1, deletions: 0 }],
    } as unknown as Octokit;
    const run = async () => {
      // Keep the provider stack out of runs that select only the guard unit tests.
      const { runReview } = await import("./review-worker.ts");
      return runReview(config, OWNER, REPO, 1, "author", "delivery", HEAD, {
        octokitFactory: async () => octokit,
        appIdentityFetcher: async () => ({ login: BOT }),
        priorReviewFetcher: async () => [],
        checkRunPublisher: async () => undefined,
        metricsRecorder: async () => {},
        eventEmitter: async () => {},
        reviewerCaller: async (_, _system, prompt, tools) => {
          prompts.push(prompt);
          const result = await tools?.readFile(file);
          if (result?.kind !== "text") throw new Error("Expected file contents");
          if (push === "after read") current = NEXT_HEAD;
          return {
            provider: config.provider,
            model: config.providerModel,
            text: "",
            toolCalls: [
              { name: "conclude_review", args: { event: "APPROVE", summary: result.content } },
            ],
          };
        },
      });
    };
    return { run, requests, reads, prompts, currentHead: () => current };
  }

  for (const [scenario, initial, push, reviewed, quote] of [
    ["ignores a stale enqueue head", NEXT_HEAD, undefined, NEXT_HEAD, newLine],
    ["pins the revision read before a push", HEAD, "after read", HEAD, oldLine],
  ] as const) {
    test(scenario, async () => {
      const review = worker(initial, push);

      await review.run();

      expect(review.currentHead()).toBe(NEXT_HEAD);
      expect(review.prompts[0]).toContain(`+${quote}`);
      expect(review.reads).toEqual([reviewed]);
      expect(review.requests).toHaveLength(1);
      const [request] = review.requests;
      expect(request?.commit_id).toBe(reviewed);
      expect(reviewedHeadFromBody(request?.body)).toBe(reviewed);
      expect(request?.body).toContain(quote);
    });
  }

  test("rejects a push during diff fetch before invoking the reviewer", async () => {
    const review = worker(HEAD, "during fetch");

    await expect(review.run()).rejects.toThrow("changed while fetching the review diff");
    expect(review.prompts).toHaveLength(0);
    expect(review.requests).toHaveLength(0);
  });

  test("refuses to post when the fetched revision is empty", async () => {
    const review = worker("");

    await expect(review.run()).rejects.toThrow(INVALID_HEAD);
    expect(review.requests).toHaveLength(0);
  });
});

describe("mapComposedToReviewInlineComments", () => {
  test("maps file→path and preserves body", () => {
    const composed: ComposedInlineComment[] = [{ file: "src/a.ts", line: 10, body: "hi" }];
    const [mapped] = mapComposedToReviewInlineComments(composed);
    expect(mapped).toEqual({ path: "src/a.ts", line: 10, body: "hi" });
  });

  test("preserves side when present (PR #1621 R1)", () => {
    const composed: ComposedInlineComment[] = [
      { file: "src/a.ts", line: 10, body: "left", side: "LEFT" },
      { file: "src/a.ts", line: 11, body: "right", side: "RIGHT" },
    ];
    const mapped = mapComposedToReviewInlineComments(composed);
    expect(mapped[0]?.side).toBe("LEFT");
    expect(mapped[1]?.side).toBe("RIGHT");
  });

  test("omits side when absent (defaults to RIGHT downstream)", () => {
    const composed: ComposedInlineComment[] = [{ file: "src/a.ts", line: 10, body: "x" }];
    const [mapped] = mapComposedToReviewInlineComments(composed);
    expect(mapped !== undefined && "side" in mapped).toBe(false);
  });

  test("preserves inReplyTo", () => {
    const composed: ComposedInlineComment[] = [
      { file: "src/a.ts", line: 10, body: "reply", inReplyTo: 999 },
    ];
    const [mapped] = mapComposedToReviewInlineComments(composed);
    expect(mapped?.inReplyTo).toBe(999);
  });

  test("end-to-end: a preserved LEFT side causes conservative demotion (not RIGHT mis-anchoring)", () => {
    // A diff where line 41 IS a valid RIGHT anchor.
    const diff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -40,1 +40,2 @@
 ctx
+added
`;
    const anchorable = parseRightSideAnchorableLines(diff);
    // Same line, but marked LEFT — must be demoted, not anchored to RIGHT 41.
    const mapped = mapComposedToReviewInlineComments([
      { file: "src/a.ts", line: 41, body: "removed-line note", side: "LEFT" },
    ]);
    const { anchored, unanchored } = partitionInlineComments(mapped, anchorable);
    expect(anchored).toHaveLength(0);
    expect(unanchored).toHaveLength(1);
  });
});
