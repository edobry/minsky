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
import { hasCurrentReviewerApproval } from "@minsky/domain/repository/review-verdict";
import { mapComposedToReviewInlineComments, submitReviewWithGuards } from "./guarded-submit";
import { isBotReviewerEntry } from "./prior-review-summary";
import { parseProvenance, serializeProvenance, extractProvenance } from "./review-provenance";
import type { ComposedInlineComment } from "./compose-review";
import { partitionInlineComments, parseRightSideAnchorableLines } from "./anchor-validation";

describe("submitReviewWithGuards", () => {
  const headSha = "a".repeat(40);
  const provenance = extractProvenance([]);
  const body = `**Independent adversarial review (Chinese-wall)**\nApproved\n${serializeProvenance(provenance)}`;

  async function submit(repo: string, baseBranch: string) {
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
      event: "APPROVE",
      body,
      composedInlineComments: [],
      diff: "",
      headSha,
      timeoutMs: 30_000,
    });
    expect(requests).toHaveLength(1);
    const request = requests[0];
    if (!request) throw new Error("Missing review submission");
    return request;
  }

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
