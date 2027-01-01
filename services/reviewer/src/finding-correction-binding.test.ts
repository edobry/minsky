import { describe, expect, test } from "bun:test";
import {
  bindSameReviewFindingCorrections,
  findingSitesMatch,
  isCorrectionOfPriorBlockerText,
} from "./finding-correction-binding";
import { composeReviewBody } from "./compose-review";
import type { ReviewToolCall } from "./output-tools";

describe("findingSitesMatch", () => {
  test("requires matching file, line, and lineEnd when set", () => {
    expect(
      findingSitesMatch(
        { severity: "BLOCKING", file: "a.ts", line: 1, summary: "s", details: "d" },
        { severity: "NON-BLOCKING", file: "a.ts", line: 1, summary: "s", details: "d" }
      )
    ).toBe(true);
    expect(
      findingSitesMatch(
        {
          severity: "BLOCKING",
          file: "a.ts",
          line: 1,
          lineEnd: 3,
          summary: "s",
          details: "d",
        },
        {
          severity: "NON-BLOCKING",
          file: "a.ts",
          line: 1,
          lineEnd: 4,
          summary: "s",
          details: "d",
        }
      )
    ).toBe(false);
  });
});

describe("isCorrectionOfPriorBlockerText", () => {
  test("matches an explicit retraction", () => {
    expect(
      isCorrectionOfPriorBlockerText(
        "Correction",
        "The prior finding was incorrect — suffix match was a false positive."
      )
    ).toBe(true);
  });

  test("does not match vague approval", () => {
    expect(isCorrectionOfPriorBlockerText("Looks good", "No issues here.")).toBe(false);
  });
});

describe("bindSameReviewFindingCorrections (mt#7234)", () => {
  test("retracts a sole blocker when a later note withdraws it at the same site", () => {
    const toolCalls: ReviewToolCall[] = [
      {
        name: "submit_finding",
        args: {
          severity: "BLOCKING",
          file: "services/reviewer/src/structural-claim-verifier.ts",
          line: 549,
          summary: "Suffix comparison is unsafe",
          details: "Claims path suffix matching is wrong.",
        },
      },
      {
        name: "submit_finding",
        args: {
          severity: "NON-BLOCKING",
          file: "services/reviewer/src/structural-claim-verifier.ts",
          line: 549,
          summary: "Correction",
          details:
            "The earlier finding was incorrect: explicit paths use exact equality; disregard the suffix objection.",
        },
      },
      {
        name: "conclude_review",
        args: { event: "APPROVE", summary: "Withdrawn false blocker." },
      },
    ];

    const { toolCalls: bound, bindings } = bindSameReviewFindingCorrections(toolCalls);
    expect(bindings).toHaveLength(1);
    const blocker = bound[0];
    expect(blocker?.name).toBe("submit_finding");
    if (blocker?.name === "submit_finding") {
      expect(blocker.args.severity).toBe("NON-BLOCKING");
    }

    const composed = composeReviewBody(bound);
    expect(composed.event).toBe("APPROVE");
    expect(composed.body).not.toContain("Event reconciled");
  });

  test("keeps the blocker when two blockers share the site", () => {
    const toolCalls: ReviewToolCall[] = [
      {
        name: "submit_finding",
        args: {
          severity: "BLOCKING",
          file: "src/a.ts",
          line: 10,
          summary: "first",
          details: "d1",
        },
      },
      {
        name: "submit_finding",
        args: {
          severity: "BLOCKING",
          file: "src/a.ts",
          line: 10,
          summary: "second",
          details: "d2",
        },
      },
      {
        name: "submit_finding",
        args: {
          severity: "NON-BLOCKING",
          file: "src/a.ts",
          line: 10,
          summary: "Correction",
          details: "The finding was incorrect.",
        },
      },
      {
        name: "conclude_review",
        args: { event: "APPROVE", summary: "ok" },
      },
    ];

    const { bindings } = bindSameReviewFindingCorrections(toolCalls);
    expect(bindings).toHaveLength(0);
    const composed = composeReviewBody(toolCalls);
    expect(composed.event).toBe("REQUEST_CHANGES");
  });

  test("preserves an unrelated second blocker when the first is corrected", () => {
    const toolCalls: ReviewToolCall[] = [
      {
        name: "submit_finding",
        args: {
          severity: "BLOCKING",
          file: "src/a.ts",
          line: 10,
          summary: "withdrawn",
          details: "d1",
        },
      },
      {
        name: "submit_finding",
        args: {
          severity: "BLOCKING",
          file: "src/b.ts",
          line: 20,
          summary: "still blocking",
          details: "d2",
        },
      },
      {
        name: "submit_finding",
        args: {
          severity: "NON-BLOCKING",
          file: "src/a.ts",
          line: 10,
          summary: "Correction",
          details: "False positive — disregard.",
        },
      },
      {
        name: "conclude_review",
        args: { event: "APPROVE", summary: "one fix remains elsewhere" },
      },
    ];

    const composed = composeReviewBody(bindSameReviewFindingCorrections(toolCalls).toolCalls);
    expect(composed.event).toBe("REQUEST_CHANGES");
  });
});
