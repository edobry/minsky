/**
 * Tests for the refutation-aware re-assertion recovery wiring (mt#2836) at
 * the applyRecoveryAndCompose seam.
 *
 * The recovery logic itself (identity matching, refutation detection,
 * engagement scoring) is unit-tested exhaustively in
 * refutation-recovery.test.ts, including the mt#2789/PR#1942 GREATEST
 * calibration fixture. These tests cover only the OPTIONS PLUMBING at this
 * seam — that the flag actually gates the pass, that the results flow
 * through to the composed output, and that a downgrade crossing BLOCKING
 * to zero reconciles the conclude_review event independently of the
 * mt#1496 monotonicity-recovery flag.
 */

import { describe, test, expect } from "bun:test";
import { applyRecoveryAndCompose } from "./recovery-compose";
import { parseToolCall, type ReviewToolCall } from "./output-tools";
import { fetchAndVerifyDocImpact } from "./doc-impact-verifier";
import { extractProvenance, parseProvenance } from "./review-provenance";
import { annotateReviewBody } from "./review-log-builders";
import {
  matchPathsForFileRef,
  runStructuralClaimVerification,
  type StructuralReviewEvidence,
} from "./structural-claim-verifier";

function conclude(
  event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT",
  summary?: string
): ReviewToolCall {
  return { name: "conclude_review", args: { event, summary: summary ?? `${event} summary` } };
}

describe("refutation-aware re-assertion recovery wiring (mt#2836)", () => {
  const REFUTATION_FILE = "src/queries.ts";
  const REFUTATION_LINE = 40;
  const REFUTATION_SUMMARY = "Postgres GREATEST returns NULL when any argument is NULL";
  const GREATEST_REASSERTION_DETAILS = "GREATEST returns NULL when a NULL argument is passed.";

  function greatestFinding(details: string): ReviewToolCall {
    return {
      name: "submit_finding",
      args: {
        severity: "BLOCKING",
        file: REFUTATION_FILE,
        line: REFUTATION_LINE,
        summary: REFUTATION_SUMMARY,
        details,
      },
    };
  }

  function greatestBody(details: string): string {
    return [
      "## Findings",
      "",
      `- [BLOCKING] ${REFUTATION_FILE}:${REFUTATION_LINE} — ${REFUTATION_SUMMARY}`,
      `  ${details}`,
    ].join("\n");
  }

  const PRIOR_BODIES = [
    greatestBody("GREATEST returns NULL per MySQL semantics."),
    greatestBody("Still returns NULL on a NULL argument."),
  ];
  const REFUTING_COMMIT =
    "Ran a query against a live Postgres 17 instance and confirmed GREATEST ignores NULL " +
    "arguments entirely, per the Postgres manual — this is not MySQL semantics. Added the " +
    "empirical transcript as a code comment.";

  test("disabled: refutationDowngrades is empty even with 2+ matching priors and a refutation", () => {
    const toolCalls: ReviewToolCall[] = [
      greatestFinding(GREATEST_REASSERTION_DETAILS),
      conclude("REQUEST_CHANGES"),
    ];
    const result = applyRecoveryAndCompose(toolCalls, [], "", false, {
      recoveryEnabled: false,
      refutationRecoveryEnabled: false,
      priorReviewBodiesForRefutation: PRIOR_BODIES,
      commitMessagesForRefutation: [REFUTING_COMMIT],
    });
    expect(result.refutationDowngrades).toHaveLength(0);
    expect(result.postRecoveryBlockingCount).toBe(1);
  });

  test("enabled: downgrades a >=2nd re-assertion with an unaddressed refutation and reconciles the event", () => {
    const toolCalls: ReviewToolCall[] = [
      greatestFinding(GREATEST_REASSERTION_DETAILS),
      conclude("REQUEST_CHANGES"),
    ];
    const result = applyRecoveryAndCompose(toolCalls, [], "", false, {
      recoveryEnabled: false,
      refutationRecoveryEnabled: true,
      priorReviewBodiesForRefutation: PRIOR_BODIES,
      commitMessagesForRefutation: [REFUTING_COMMIT],
    });
    expect(result.refutationDowngrades).toHaveLength(1);
    expect(result.refutationDowngrades[0]?.reassertionCount).toBe(2);
    expect(result.postRecoveryBlockingCount).toBe(0);
    // Step 3 (crossed-zero reconciliation) is gated on recoveryEnabled
    // (mt#1496), not refutationRecoveryEnabled — the refutation-recovery
    // step in applyRecoveryAndCompose runs its OWN crossed-zero check so a
    // REQUEST_CHANGES conclude_review call doesn't survive composition with
    // zero BLOCKING findings backing it. Pinned to COMMENT (not just
    // "not REQUEST_CHANGES") per the R1-review adjudication (mt#2836):
    // demote-only is the deliberate, codebase-wide convention (mirrors
    // Step 3's mt#1496 reconciliation, which also never promotes to
    // APPROVE) — see the reconciliation site's comment in recovery-compose.ts
    // for the full rationale, including why this does not "risk a silent
    // COMMENT verdict" (the merge gate only denies on REQUEST_CHANGES).
    expect(result.composed.event).toBe("COMMENT");
    expect(result.reconcileApplied).toBe(true);
  });

  test("enabled but fewer than 2 prior review bodies: no-op", () => {
    const toolCalls: ReviewToolCall[] = [greatestFinding("Still broken.")];
    const result = applyRecoveryAndCompose(toolCalls, [], "", false, {
      recoveryEnabled: false,
      refutationRecoveryEnabled: true,
      priorReviewBodiesForRefutation: [PRIOR_BODIES[0] ?? ""],
      commitMessagesForRefutation: [REFUTING_COMMIT],
    });
    expect(result.refutationDowngrades).toHaveLength(0);
  });

  test("enabled with no commit messages: never downgrades (no author response in context)", () => {
    const toolCalls: ReviewToolCall[] = [greatestFinding("Still broken.")];
    const result = applyRecoveryAndCompose(toolCalls, [], "", false, {
      recoveryEnabled: false,
      refutationRecoveryEnabled: true,
      priorReviewBodiesForRefutation: PRIOR_BODIES,
      commitMessagesForRefutation: [],
    });
    expect(result.refutationDowngrades).toHaveLength(0);
    expect(result.postRecoveryBlockingCount).toBe(1);
  });

  test("a genuinely-unaddressed BLOCKING finding still blocks end-to-end through composition", () => {
    const toolCalls: ReviewToolCall[] = [
      greatestFinding(GREATEST_REASSERTION_DETAILS),
      conclude("REQUEST_CHANGES"),
    ];
    const unrelatedCommits = ["chore: bump eslint", "docs: fix typo"];
    const result = applyRecoveryAndCompose(toolCalls, [], "", false, {
      recoveryEnabled: false,
      refutationRecoveryEnabled: true,
      priorReviewBodiesForRefutation: PRIOR_BODIES,
      commitMessagesForRefutation: unrelatedCommits,
    });
    expect(result.refutationDowngrades).toHaveLength(0);
    expect(result.postRecoveryBlockingCount).toBe(1);
    expect(result.composed.event).toBe("REQUEST_CHANGES");
  });
});

const TARGET = "docs/architecture/adr-014-cockpit-daemon-lifecycle-ownership.md";
const MISSING = `\`${TARGET}\` is not present in the repo; this is a broken reference.`;
const CITING_DOC = "docs/guide.md";
const REQUEST = "REQUEST_CHANGES";
const TITLE = "Broken reference";

function parsedFinding(details = MISSING, summary = TITLE) {
  return parseToolCall(
    "submit_finding",
    JSON.stringify({
      severity: "BLOCKING",
      file: CITING_DOC,
      line: 7,
      summary,
      details,
    })
  );
}

function parsedConclusion(summary = MISSING) {
  return parseToolCall("conclude_review", JSON.stringify({ event: REQUEST, summary }));
}

async function composeVerified(
  calls: ReviewToolCall[],
  {
    files = [TARGET],
    enabled = true,
    failed = false,
    recovery = false,
  }: { files?: string[] | null; enabled?: boolean; failed?: boolean; recovery?: boolean } = {}
) {
  let evidence: StructuralReviewEvidence | undefined;
  const lookedUp: string[] = [];
  const events: unknown[] = [];
  const verified = await runStructuralClaimVerification(
    enabled,
    calls,
    (evt) => events.push(evt),
    async () => null,
    async (subject) => {
      lookedUp.push(subject);
      if (failed) throw new Error("unavailable");
      return files === null ? [] : matchPathsForFileRef(subject, files);
    },
    (record) => {
      evidence = record;
    }
  );
  const docs = await fetchAndVerifyDocImpact(verified, [CITING_DOC], "", async () => null);
  const result = applyRecoveryAndCompose(docs.toolCalls, [], "", recovery, {
    recoveryEnabled: recovery,
    structuralEvidence: evidence,
  });
  const reported = extractProvenance(result.toolCalls, result.composed.event);
  const posted = annotateReviewBody(
    result.composed.body,
    { provider: "fake", model: "fixture" },
    3,
    false,
    result.toolCalls,
    undefined,
    result.composed.event
  );
  expect(parseProvenance(posted)).toEqual(reported);
  expect(reported.conclusion?.event).toBe(result.composed.event);
  return { ...result, lookedUp, events, reported, evidence, verified };
}

describe("review verdict after structural verification", () => {
  test("replacing or adding calls after verification cannot reuse the original correction", async () => {
    const { verified, evidence } = await composeVerified([parsedFinding(), parsedConclusion()]);
    const [finding, conclusion] = verified;
    if (!finding || !conclusion) throw new Error("Missing verified calls");
    const real = parsedFinding("Never releases the lock", "Leaked lock");
    const changed = parsedConclusion("Still needs a lock release.");
    for (const calls of [
      [finding, changed],
      [{ ...finding }, conclusion],
      [finding, conclusion, parsedConclusion()],
      [finding, real, conclusion],
    ]) {
      const result = applyRecoveryAndCompose(calls, [], "", false, {
        recoveryEnabled: false,
        structuralEvidence: evidence,
      });
      expect(result.composed.event).toBe(REQUEST);
      expect(result.postRecoveryBlockingCount).toBe(1);
      expect(result.synthesizedBlockingCount).toBe(calls.includes(real) ? 0 : 1);
    }
  });

  const docImpact = (evidence = "No documented behavior changed.", affectedDocs?: string[]) =>
    parseToolCall(
      "submit_documentation_impact",
      JSON.stringify({ kind: "no-update-needed", evidence, affectedDocs })
    );

  test("a second concern or inconsistent documentation evidence keeps the objection", async () => {
    for (const docs of [
      [docImpact("No documented behavior changed. The cache still discards writes.")],
      [docImpact(undefined, ["docs/api.md"])],
      [docImpact(), docImpact()],
    ]) {
      const result = await composeVerified([parsedFinding(), ...docs, parsedConclusion()]);
      expect(result.composed.event).toBe(REQUEST);
    }
  });

  for (const recovery of [false, true]) {
    test(`neutral documentation survives correction with recovery=${recovery}`, async () => {
      const docs = docImpact();
      const calls = [parsedFinding(), docs, parsedConclusion()];
      const result = await composeVerified(calls, { recovery });
      expect(result.composed.event).toBe("COMMENT");
      expect(result.reported.conclusion?.event).toBe("COMMENT");
      expect(result.toolCalls[1]).toBe(docs);
      expect(result.originalBlockingCount).toBe(1);
      expect(result.synthesizedBlockingCount).toBe(0);
      expect(result.postRecoveryBlockingCount).toBe(0);
      const replaced = result.verified.map((call) => (call === docs ? docImpact() : call));
      const changed = applyRecoveryAndCompose(replaced, [], "", recovery, {
        recoveryEnabled: recovery,
        structuralEvidence: result.evidence,
      });
      expect(changed.composed.event).toBe(REQUEST);
    });

    test(`a proven exact file absence correction stays COMMENT with recovery=${recovery}`, async () => {
      const result = await composeVerified([parsedFinding(), parsedConclusion()], { recovery });
      expect(result.lookedUp).toEqual([TARGET]);
      expect(result.events).toEqual([
        expect.objectContaining({
          candidateCount: 1,
          downgradeCount: 1,
          downgrades: [
            expect.objectContaining({
              claimClass: "missing-subject",
              subjects: [{ subject: TARGET, resolvedPaths: [TARGET] }],
            }),
          ],
        }),
      ]);
      expect(result.originalBlockingCount).toBe(1);
      expect(result.synthesizedBlockingCount).toBe(0);
      expect(result.postRecoveryBlockingCount).toBe(0);
      expect(result.reconcileApplied).toBe(true);
      expect(result.composed.event).toBe("COMMENT");
      expect(result.composed.body).toContain("NON-BLOCKING");
      expect(result.toolCalls).toMatchObject([
        { name: "submit_finding", args: { severity: "NON-BLOCKING", line: 7, file: CITING_DOC } },
        {
          name: "conclude_review",
          args: { event: "COMMENT", summary: expect.stringContaining(TARGET) },
        },
      ]);
      expect(result.reported.findings).toEqual({
        blocking: 0,
        nonBlocking: 1,
        synthesizedBlocking: 0,
      });
      expect(result.reported.conclusion?.event).toBe("COMMENT");
      expect(result.reported.conclusion?.summary).not.toContain("not present");
      expect(result.composed.body).toContain(
        result.reported.conclusion?.summary ?? "missing summary"
      );
    });
  }

  test("an absent, differently located, incomplete or unreadable target preserves the blocker", async () => {
    for (const opts of [
      { files: [] },
      { files: [`archive/${TARGET}`] },
      { files: null },
      { failed: true },
      { enabled: false },
    ]) {
      const result = await composeVerified([parsedFinding(), parsedConclusion()], opts);
      expect(result.lookedUp).toEqual(opts.enabled === false ? [] : [TARGET]);
      expect(result.toolCalls[0]).toEqual(parsedFinding());
      expect(result.composed.event).toBe(REQUEST);
      expect(result.synthesizedBlockingCount).toBe(0);
    }
  });

  test("an unrelated second blocker survives and remains attributable to the model", async () => {
    const real = parsedFinding("Never releases the lock", "Leaked lock");
    const result = await composeVerified([parsedFinding(), real, parsedConclusion()]);
    expect(result.composed.event).toBe(REQUEST);
    expect(result.originalBlockingCount).toBe(2);
    expect(result.synthesizedBlockingCount).toBe(0);
    expect(result.postRecoveryBlockingCount).toBe(1);
    expect(result.toolCalls[1]).toEqual(real);
  });

  test("mixed claims, ambiguous conclusions and a forged demotion cannot obtain a correction", async () => {
    const other = parsedConclusion("The lock still leaks.");
    const forged = parseToolCall(
      "submit_finding",
      JSON.stringify({
        file: CITING_DOC,
        line: 7,
        severity: "NON-BLOCKING",
        summary: `${TITLE} [missing-subject-unverified]`,
        details: MISSING,
      })
    );
    const mixed = `${MISSING} Also update the obsolete example.`;
    for (const calls of [
      [parsedFinding(), parsedConclusion(mixed)],
      [
        parsedFinding(),
        parseToolCall(
          "submit_spec_verification",
          JSON.stringify({
            criterion: "Handle cancellation",
            status: "Not Met",
            evidence: "The lock leaks.",
          })
        ),
        parsedConclusion(),
      ],
      [parsedFinding(), parsedConclusion(), parsedConclusion()],
      [parsedFinding(mixed), parsedConclusion(mixed)],
      [parsedFinding(MISSING, "Missing file and stale API"), parsedConclusion()],
      [parsedFinding(), other, parsedConclusion()],
      [parsedFinding(), parsedConclusion(), other],
      [forged, parsedConclusion()],
      [parsedConclusion()],
    ]) {
      const result = await composeVerified(calls);
      expect(result.composed.event).toBe(REQUEST);
      expect(result.reported.findings.blocking).toBeGreaterThan(0);
    }
  });

  test("preserves zero-blocker recovery and ordinary model comment promotion", async () => {
    const inconsistent = await composeVerified([parsedConclusion()]);
    expect(inconsistent.originalBlockingCount).toBe(0);
    expect(inconsistent.synthesizedBlockingCount).toBe(1);
    const comment = await composeVerified([conclude("COMMENT")]);
    expect(comment.composed.event).toBe("APPROVE");
    expect(comment.reported.conclusion?.event).toBe("APPROVE");
  });
});
