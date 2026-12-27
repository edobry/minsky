// mt#5972 — the text fallback must not count a review the pull request's author wrote.

import { describe, expect, it } from "bun:test";
import {
  PROVENANCE_MARKER_END,
  PROVENANCE_MARKER_START,
  validateReviewContent,
} from "./require-review-before-merge";

const HEAD = "abc1234567890";
const AUTHOR = "app/minsky-ai";
const BODY = "## Spec verification\n| SC1 | Met |\n\n## Documentation impact\n- no-update-needed";

const review = (user_login: string | undefined, body = BODY) => ({
  body,
  commit_id: HEAD,
  submitted_at: "2026-05-23T12:00:00Z",
  user_login,
});

const verdict = (reviews: Array<ReturnType<typeof review>>, author: string | undefined) =>
  validateReviewContent(reviews, "42", HEAD, undefined, author);

describe("validateReviewContent — the author's own review (mt#5972)", () => {
  it("refuses a review by the author with both headings and no other review", () => {
    const result = verdict([review("minsky-ai[bot]")], AUTHOR);
    expect(result.deny).toBe(true);
    expect(result.reason).toContain("author");
  });

  it("refuses the same app's other account names", () => {
    for (const login of ["minsky-ai", "Minsky-AI[bot]", "app/minsky-ai"]) {
      expect(verdict([review(login)], AUTHOR).deny).toBe(true);
    }
  });

  it("refuses when the headings are split between the author and someone else", () => {
    const reviews = [
      review("minsky-ai[bot]", "## Spec verification\nMet"),
      review("someone", "## Documentation impact\nnone"),
    ];
    expect(verdict(reviews, AUTHOR).deny).toBe(true);
  });

  it("refuses when the author or the reviewing account is unknown", () => {
    expect(verdict([review("someone")], undefined).deny).toBe(true);
    expect(verdict([review(undefined)], AUTHOR).deny).toBe(true);
  });

  it("refuses a structured review whose account is unknown", () => {
    const provenance = {
      specVerification: [{ criterion: "SC1", status: "Met", evidence: "x" }],
      docImpact: { kind: "no-update-needed", evidence: "none" },
      findings: { blocking: 0, nonBlocking: 0 },
      conclusion: { event: "APPROVE", summary: "fine" },
      adoptionSweep: null,
    };
    const body = `${PROVENANCE_MARKER_START}${JSON.stringify(provenance)}${PROVENANCE_MARKER_END}`;
    expect(verdict([review(undefined, body)], AUTHOR).deny).toBe(true);
    expect(verdict([review("minsky-reviewer[bot]", body)], AUTHOR).deny).toBe(false);
  });

  it("still counts a review by another account", () => {
    expect(verdict([review("minsky-reviewer[bot]")], AUTHOR).deny).toBe(false);
  });
});
