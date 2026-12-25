/**
 * Tests for the composed→submitReview inline-comment mapping (mt#2350).
 *
 * Focuses on the field-preservation contract flagged in PR #1621 R1: `side`
 * must survive the mapping so partitionInlineComments' LEFT-side demotion stays
 * coherent end-to-end. (The submit/circuit-breaker side of submitReviewWithGuards
 * is covered by review-worker.test.ts and the smoke artifact.)
 */

import { describe, test, expect } from "bun:test";
import type { Octokit } from "@octokit/rest";
import {
  hasCurrentReviewerApproval,
  reviewerHeadMarker,
} from "@minsky/domain/repository/review-verdict";
import { parseReviewFindings } from "@minsky/domain/session/commands/pr-wait-for-review-subcommand";
import { mapComposedToReviewInlineComments, submitReviewWithGuards } from "./guarded-submit";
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

describe("submitReviewWithGuards", () => {
  const headSha = "a".repeat(40);
  const provenance = extractProvenance([]);
  const body = `**Independent adversarial review (Chinese-wall)**\nApproved\n${serializeProvenance(provenance)}`;

  async function submit(
    repo: string,
    baseBranch: string,
    event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT" = "APPROVE",
    text = body,
    blockingSummaries?: Parameters<typeof submitReviewWithGuards>[0]["blockingSummaries"],
    composedInlineComments: ComposedInlineComment[] = []
  ) {
    const requests: { body: string; commit_id?: string }[] = [];
    const octokit = {
      rest: {
        pulls: {
          createReview: async (request: (typeof requests)[number]) => {
            requests.push(request);
            return { data: { id: 52, html_url: "https://example.test/review/52" } };
          },
        },
      },
    } as unknown as Octokit;
    await submitReviewWithGuards({
      octokit,
      owner: "edobry",
      repo,
      baseBranch,
      prNumber: 1,
      event,
      body: text,
      blockingSummaries,
      composedInlineComments,
      diff: "",
      headSha,
      timeoutMs: 30_000,
    });
    expect(requests).toHaveLength(1);
    const request = requests[0];
    if (!request) throw new Error("Missing review submission");
    return request;
  }

  test("compacts demoted comments from their original bodies without losing blockers", async () => {
    const request = await submit(
      "minsky",
      "main",
      "REQUEST_CHANGES",
      body,
      [{ file: "src/a.ts", line: 9, summary: "Block the write" }],
      [
        { file: "old.ts", line: 7, body: `Check input\n${"x".repeat(66_000)}` },
        { file: "other.ts", line: 2, body: "Keep me" },
      ]
    );
    expect(request.body.length).toBeLessThanOrEqual(65_536);
    expect(request.body).toContain("[BLOCKING] src/a.ts:9 — Block the write");
    expect(request.body).toContain("`old.ts:7` — Check input");
    expect(request.body).toContain("`other.ts:2` — Keep me");
    expect(request.body).toContain("shortened");
  });

  test("preserves the original demotion section when the complete review fits", async () => {
    const request = await submit("minsky", "main", "COMMENT", body, undefined, [
      { file: "old.ts", line: 7, body: "Check input\nMore detail" },
    ]);
    const rendered = formatUnanchoredFindings([
      { path: "old.ts", line: 7, body: "Check input\nMore detail" },
    ]);
    expect(request.body).toBe(`${reviewerHeadMarker(headSha)}\n${body}${rendered}`);
  });

  test("forwards structured blockers when the head marker tips the body over the limit", async () => {
    const text = "- [BLOCKING] example.ts:4 — quoted example".padEnd(65_530, " ");
    const request = await submit("minsky", "main", "REQUEST_CHANGES", text, [
      { file: "real.ts", line: 12, lineEnd: 14, side: "LEFT", summary: "Keep\n  this part" },
    ]);
    expect(request.body.startsWith(reviewerHeadMarker(headSha))).toBe(true);
    expect(request.body).toContain("[BLOCKING] real.ts:12-14 (LEFT) — Keep this part");
    expect(request.body).not.toContain("example.ts");
  });

  test("pins approval to the reviewed head and preserves prior-review provenance", async () => {
    const request = await submit("minsky", "main");
    expect(request.commit_id).toBe(headSha);
    expect(request.body).toBe(`<!-- minsky-reviewed-head:${headSha} -->\n${body}`);
    const login = "minsky-reviewer[bot]";
    const review = {
      ...request,
      user: { login, id: 278512143 },
      state: "APPROVED",
      submitted_at: "2026-12-01T10:00:00Z",
    };
    expect(isBotReviewerEntry({ ...review, userLogin: login })).toBe(true);
    expect(parseProvenance(request.body)).toEqual(provenance);
    expect(hasCurrentReviewerApproval([review], headSha)).toBe(true);
    const moved = "b".repeat(40);
    expect(hasCurrentReviewerApproval([{ ...review, commit_id: moved }], moved)).toBe(false);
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
      commitId: headSha,
      userLogin: "minsky-reviewer[bot]",
      body: sanitizeReviewBody(text).body,
    };
    return {
      included: isBotReviewerEntry({ ...prior, body: text }),
      sanitized: sanitizeReviewBody(text).action,
      sameHead: summarizePriorReviews([prior], headSha).markdown,
      olderHead: summarizePriorReviews([prior], "b".repeat(40)).markdown,
      findings: parsePriorReviewFindings([prior.body]),
      findingsWithText: parseFindingsWithText(prior.body),
      blocking: countBlockingFindings(prior.body),
      waitTool: parseReviewFindings(prior.body),
      provenance: parseProvenance(text),
      approved: hasCurrentReviewerApproval(
        [
          {
            body: text,
            commit_id: headSha,
            state: "CHANGES_REQUESTED",
            submitted_at: prior.submittedAt,
            user: { login: prior.userLogin, id: 278512143 },
          },
        ],
        headSha
      ),
    };
  }

  for (const event of ["REQUEST_CHANGES", "COMMENT"] as const) {
    test(`${event} carries the reviewed head, and readers of it see no difference`, async () => {
      const request = await submit("minsky", "main", event, findingsBody);
      expect(request.commit_id).toBe(headSha);
      expect(request.body).toBe(`${reviewerHeadMarker(headSha)}\n${findingsBody}`);
      expect(read(request.body)).toEqual(read(findingsBody));
      expect(read(request.body).findings).toHaveLength(1);
    });
  }

  test("leaves review submission unchanged for other repositories or bases", async () => {
    for (const request of [await submit("other", "main"), await submit("minsky", "next")]) {
      expect(request.body).toBe(body);
      expect(request).not.toHaveProperty("commit_id");
    }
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
