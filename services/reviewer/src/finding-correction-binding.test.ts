import { describe, expect, test } from "bun:test";
import {
  bindSameReviewFindingCorrections,
  findingSitesMatch,
  isCorrectionOfPriorBlockerText,
} from "./finding-correction-binding";
import { applyRecoveryAndCompose } from "./recovery-compose";
import { composeReviewBody } from "./compose-review";
import { extractProvenance } from "./review-provenance";
import { buildCheckRunPayload } from "./check-run-publisher";
import type { ReviewToolCall } from "./output-tools";

const SITE_FILE = "services/reviewer/src/structural-claim-verifier.ts";
const SITE_LINE = 549;
const EARLIER_FINDING_INCORRECT = "The earlier finding was incorrect.";

function blocker(file = SITE_FILE, line = SITE_LINE): ReviewToolCall {
  return {
    name: "submit_finding",
    args: {
      severity: "BLOCKING",
      file,
      line,
      summary: "Suffix comparison is unsafe",
      details: "Claims path suffix matching is wrong.",
    },
  };
}

function correction(details: string, file = SITE_FILE, line = SITE_LINE): ReviewToolCall {
  return {
    name: "submit_finding",
    args: {
      severity: "NON-BLOCKING",
      file,
      line,
      summary: "Correction",
      details,
    },
  };
}

describe("findingSitesMatch", () => {
  test("requires matching file, line, lineEnd and side", () => {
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
          side: "LEFT",
          summary: "s",
          details: "d",
        },
        {
          severity: "NON-BLOCKING",
          file: "a.ts",
          line: 1,
          side: "RIGHT",
          summary: "s",
          details: "d",
        }
      )
    ).toBe(false);
  });
});

describe("isCorrectionOfPriorBlockerText", () => {
  test("matches an explicit retraction of the earlier finding", () => {
    expect(
      isCorrectionOfPriorBlockerText(
        "Correction",
        "The earlier finding was incorrect: explicit paths use exact equality."
      )
    ).toBe(true);
  });

  test("does not match vague approval or ordinary defect prose", () => {
    expect(isCorrectionOfPriorBlockerText("Looks good", "No issues here.")).toBe(false);
    expect(
      isCorrectionOfPriorBlockerText(
        "Regex risk",
        "This regex can also yield a false positive on empty input."
      )
    ).toBe(false);
    expect(
      isCorrectionOfPriorBlockerText("Callers", "Callers disregard the return value here.")
    ).toBe(false);
    expect(
      isCorrectionOfPriorBlockerText("Negation", "To be clear, this is not a false positive.")
    ).toBe(false);
    expect(
      isCorrectionOfPriorBlockerText(
        "Quoted",
        'The comment says "the earlier finding was incorrect".'
      )
    ).toBe(false);
  });
});

describe("bindSameReviewFindingCorrections (mt#7234)", () => {
  test("shows REQUEST_CHANGES before binding and APPROVE after a supported retraction", () => {
    const toolCalls: ReviewToolCall[] = [
      blocker(),
      correction(
        "The earlier finding was incorrect: explicit paths use exact equality; disregard the prior objection."
      ),
      {
        name: "conclude_review",
        args: { event: "APPROVE", summary: "The earlier finding was incorrect." },
      },
    ];

    const before = composeReviewBody(toolCalls);
    expect(before.event).toBe("REQUEST_CHANGES");
    expect(before.body).toContain("[BLOCKING]");

    const recovered = applyRecoveryAndCompose(toolCalls, [], "", false);
    expect(recovered.composed.event).toBe("APPROVE");
    expect(recovered.postRecoveryBlockingCount).toBe(0);
    expect(recovered.composed.body).toContain("Same-review correction applied (mt#7234)");
    expect(recovered.composed.body).not.toContain("[BLOCKING]");

    const provenance = extractProvenance(recovered.toolCalls);
    expect(provenance.findings.blocking).toBe(0);
    expect(provenance.conclusion?.event).toBe("APPROVE");

    const checkRun = buildCheckRunPayload({
      toolCalls: recovered.toolCalls,
      convergenceState: { roundNumber: 1, blockingCount: recovered.postRecoveryBlockingCount },
    });
    expect(checkRun.conclusion).not.toBe("failure");
  });

  test("keeps the blocker when two blockers share the site", () => {
    const toolCalls: ReviewToolCall[] = [
      blocker("src/a.ts", 10),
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
      correction(EARLIER_FINDING_INCORRECT, "src/a.ts", 10),
      { name: "conclude_review", args: { event: "APPROVE", summary: "ok" } },
    ];

    const recovered = applyRecoveryAndCompose(toolCalls, [], "", false);
    expect(recovered.postRecoveryBlockingCount).toBe(2);
    expect(recovered.composed.event).toBe("REQUEST_CHANGES");
    expect(recovered.composed.body).toContain("correction was not bound");
  });

  test("preserves an unrelated second blocker when the first is corrected", () => {
    const toolCalls: ReviewToolCall[] = [
      blocker("src/a.ts", 10),
      blocker("src/b.ts", 20),
      correction(EARLIER_FINDING_INCORRECT, "src/a.ts", 10),
      { name: "conclude_review", args: { event: "APPROVE", summary: "one fix remains elsewhere" } },
    ];

    const recovered = applyRecoveryAndCompose(toolCalls, [], "", false);
    expect(recovered.postRecoveryBlockingCount).toBe(1);
    expect(recovered.composed.event).toBe("REQUEST_CHANGES");
  });

  test("does not bind a differently located file with the same suffix", () => {
    const toolCalls: ReviewToolCall[] = [
      blocker("pkg/foo/bar.ts", 10),
      correction(EARLIER_FINDING_INCORRECT, "other/bar.ts", 10),
      { name: "conclude_review", args: { event: "APPROVE", summary: "ok" } },
    ];

    const recovered = applyRecoveryAndCompose(toolCalls, [], "", false);
    expect(recovered.postRecoveryBlockingCount).toBe(1);
    expect(recovered.composed.event).toBe("REQUEST_CHANGES");
  });

  test("does not retract when the conclusion still requests changes", () => {
    const toolCalls: ReviewToolCall[] = [
      blocker(),
      correction(EARLIER_FINDING_INCORRECT),
      { name: "conclude_review", args: { event: "REQUEST_CHANGES", summary: "still blocked" } },
    ];

    const recovered = applyRecoveryAndCompose(toolCalls, [], "", false);
    expect(recovered.postRecoveryBlockingCount).toBe(1);
    expect(recovered.composed.event).toBe("REQUEST_CHANGES");
    expect(recovered.composed.body).toContain("correction was not bound");
  });

  test("does not retract across chunked conclude_review calls", () => {
    const toolCalls: ReviewToolCall[] = [
      blocker(),
      { name: "conclude_review", args: { event: "REQUEST_CHANGES", summary: "chunk 1" } },
      correction(EARLIER_FINDING_INCORRECT),
      { name: "conclude_review", args: { event: "APPROVE", summary: "chunk 2" } },
    ];

    const { bindings, unbound } = bindSameReviewFindingCorrections(toolCalls);
    expect(bindings).toHaveLength(0);
    expect(unbound.length).toBeGreaterThan(0);
  });

  test("does not retract on an unrelated same-line note", () => {
    const toolCalls: ReviewToolCall[] = [
      blocker("src/a.ts", 10),
      correction("This regex can also yield a false positive on empty input.", "src/a.ts", 10),
      { name: "conclude_review", args: { event: "APPROVE", summary: "ok" } },
    ];

    const recovered = applyRecoveryAndCompose(toolCalls, [], "", false);
    expect(recovered.postRecoveryBlockingCount).toBe(1);
    expect(recovered.composed.event).toBe("REQUEST_CHANGES");
  });
});
