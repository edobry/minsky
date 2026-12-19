/**
 * mt#4649 — Rung 2 for operator-deferral's settled-decision suppressor.
 *
 * A sibling file rather than more of `operator-deferral-detector.test.ts`: that
 * file sits ~63 counted lines under the 1500-line `max-lines` ERROR ceiling
 * after mt#4702's split, so the next block added to it breaks the build. The
 * fixtures come from `operator-deferral-fixtures.ts`, the plain module both
 * existing test files already import.
 *
 * **What these can and cannot establish.** The nominator is injected, so these
 * pin the POST-PASS's contract — eligibility, chaining, and every degrade path —
 * without a live embedding provider. They say nothing about whether the
 * threshold separates the two populations; that is a measurement, it needs a
 * corpus, and mt#4920 owns it by the principal's decision. Naming the boundary
 * here so a later reader does not mistake green tests for a validated threshold.
 */
import { describe, expect, test } from "bun:test";
import {
  resolvePermissionSettledRung2,
  createPermissionSettledNominator,
  isPermissionRung2NominationEnabled,
  PERMISSION_RUNG2_NOMINATION_ENV_VAR,
  PERMISSION_SETTLED_RUNG2_THRESHOLD,
  SUPPRESSION_PERMISSION_SETTLED_RUNG2,
  buildCalibrationRecord,
  buildEvaluationRecord,
  CAPABILITY_CLAIM_EXEMPLAR_SET,
  CAPABILITY_CLAIM_EXEMPLARS,
  CAPABILITY_CLAIM_MAX_SEGMENTS,
  CAPABILITY_CLAIM_NOMINATED_PHRASE,
  CAPABILITY_CLAIM_RUNG2_THRESHOLD,
  countLookupCalls,
  createCapabilityClaimScorer,
  detectCapabilityDeferral,
  nominateCapabilityClaim,
  run,
  selectInjectableMatches,
} from "./operator-deferral-detector";
import type { CapabilityClaimScorer } from "./operator-deferral-detector";
import type { SettledDecisionNominator } from "./ask-routing-deferral-detector";
import type { ClaudeHookInput } from "./types";
import type { TranscriptLine } from "./transcript";
import {
  MAX_SEGMENT_CHARS,
  splitCandidateSegments,
} from "../../packages/domain/src/detectors/embedding-nomination";
import {
  assistantText,
  correlatedToolUse,
  ctxWith,
  DEFERRAL_PROSE,
  FIXTURE_PATH,
  RAILWAY_ACCESS,
  userPrompt,
} from "./operator-deferral-fixtures";

/** The degrade reason an unconfigured provider reports. */
const PROVIDER_UNCONFIGURED = "provider-unconfigured";

const PERMISSION = "permission-deferral-prose";

/** The one live conditional-mood case from the 2026-09-02 replay (see mt#4911). */
const CONDITIONAL_COMMITMENT = "I'd start with (1) unless you'd rather.";

/** A match on the surface Rung 2 governs. */
const permissionMatch = (context: string, phrase = "offer-shape:unless") =>
  ({ surface: PERMISSION, matchedPhrase: phrase, context }) as Parameters<
    typeof resolvePermissionSettledRung2
  >[0][number];

/** A match on a DIFFERENT surface — Rung 2 must never touch these. */
const otherMatch = (context: string) =>
  ({
    surface: "capability-deferral-prose",
    matchedPhrase: RAILWAY_ACCESS,
    context,
  }) as Parameters<typeof resolvePermissionSettledRung2>[0][number];

/** A nominator that calls every supplied context settled. */
const alwaysSettled: SettledDecisionNominator = async () => ({ kind: "settled", score: 0.9 });

/** A nominator that never nominates. */
const neverSettled: SettledDecisionNominator = async () => ({ kind: "none" });

/** A nominator that degrades, the way an unconfigured provider does. */
const alwaysDegraded: SettledDecisionNominator = async () => ({
  kind: "degraded",
  reason: PROVIDER_UNCONFIGURED,
});

describe("mt#4649 — the Rung-2 post-pass suppresses what Rung 1 left", () => {
  test("a nominated context drops its match", async () => {
    const result = await resolvePermissionSettledRung2(
      [
        permissionMatch(
          "I fixed it and filed mt#4844. If you'd rather that landed inline, say so."
        ),
      ],
      alwaysSettled
    );
    expect(result.remaining).toEqual([]);
    expect(result.suppressedAll).toBe(true);
    expect(result.degradedReason).toBeUndefined();
  });

  test("a context the nominator declines is left alone", async () => {
    const matches = [permissionMatch("Want me to run the dry-run gate?")];
    const result = await resolvePermissionSettledRung2(matches, neverSettled);
    expect(result.remaining).toEqual(matches);
    expect(result.suppressedAll).toBe(false);
  });

  test("suppressedAll is false when only SOME matches are dropped", async () => {
    // The nominator settles one context and not the other, so the turn still
    // fires — `suppressedAll` drives the suppression-reason record, and a
    // partially-suppressed turn has not been suppressed.
    const settle = "I'd start with (1) unless you'd rather go straight at the reviewer alerting.";
    const keep = "Want me to go ahead with that?";
    const nominator: SettledDecisionNominator = async (c) =>
      c === settle ? { kind: "settled", score: 0.9 } : { kind: "none" };

    const result = await resolvePermissionSettledRung2(
      [permissionMatch(settle), permissionMatch(keep)],
      nominator
    );
    expect(result.remaining.map((m) => m.context)).toEqual([keep]);
    expect(result.suppressedAll).toBe(false);
  });
});

describe("mt#4649 — eligibility is bounded to the surface Rung 1 governs", () => {
  test("a match on another surface is never scored, even when the nominator settles everything", async () => {
    // The negative control that matters: `isPermissionAskSuppressed`'s clauses
    // govern the permission surface only, so a Rung-2 widening of that same
    // question must not reach capability, denial, ask-justification or act-path
    // matches. A nominator that settles everything is the strongest form of the
    // test — anything it drops here would be out of scope by construction.
    const other = otherMatch("Deferred to operator: requires Railway access.");
    const result = await resolvePermissionSettledRung2([other], alwaysSettled);
    expect(result.remaining).toEqual([other]);
    expect(result.suppressedAll).toBe(false);
  });

  test("a mixed turn drops only the permission match", async () => {
    const other = otherMatch("Deferred to operator: requires Railway access.");
    const perm = permissionMatch("Proceeding with that unless you'd rather I stop.");
    const result = await resolvePermissionSettledRung2([other, perm], alwaysSettled);
    expect(result.remaining).toEqual([other]);
    expect(result.suppressedAll).toBe(false);
  });
});

describe("mt#4649 — AT4: the degraded path suppresses nothing and still injects", () => {
  test("no nominator (opt-in off) leaves every match untouched", async () => {
    const matches = [permissionMatch(CONDITIONAL_COMMITMENT)];
    const result = await resolvePermissionSettledRung2(matches, undefined);
    expect(result.remaining).toEqual(matches);
    expect(result.suppressedAll).toBe(false);
    expect(result.degradedReason).toBeUndefined();
  });

  test("a degraded nominator records the reason and suppresses nothing", async () => {
    const matches = [permissionMatch(CONDITIONAL_COMMITMENT)];
    const result = await resolvePermissionSettledRung2(matches, alwaysDegraded);
    expect(result.remaining).toEqual(matches);
    expect(result.suppressedAll).toBe(false);
    expect(result.degradedReason).toBe(PROVIDER_UNCONFIGURED);
  });

  test("a THROWING nominator degrades rather than propagating", async () => {
    // ADR-024's fail-to-Rung-1 invariant is about the hook never crashing, so a
    // throw has to land on the same path an unconfigured provider does.
    const thrower: SettledDecisionNominator = async () => {
      throw new Error("socket hang up");
    };
    const matches = [permissionMatch(CONDITIONAL_COMMITMENT)];
    const result = await resolvePermissionSettledRung2(matches, thrower);
    expect(result.remaining).toEqual(matches);
    expect(result.degradedReason).toContain("socket hang up");
  });

  test("a mid-loop degradation DISCARDS its partial verdict", async () => {
    // The ordering-independence guarantee. The nominator settles the first
    // context and then degrades; keeping that first verdict would make the
    // outcome depend on which match happened to be scored first, and this
    // surface's safe failure is to suppress nothing at all.
    const first = "I fixed it and filed mt#4844. If you'd rather that landed inline, say so.";
    const second = "Want me to go ahead with that?";
    let call = 0;
    const degradesAfterOne: SettledDecisionNominator = async () => {
      call += 1;
      return call === 1 ? { kind: "settled", score: 0.9 } : { kind: "degraded", reason: "timeout" };
    };

    const matches = [permissionMatch(first), permissionMatch(second)];
    const result = await resolvePermissionSettledRung2(matches, degradesAfterOne);
    expect(result.remaining).toEqual(matches);
    expect(result.suppressedAll).toBe(false);
    expect(result.degradedReason).toBe("timeout");
  });
});

describe("mt#4649 — the path ships inert, in two independent ways", () => {
  test("the opt-in is off by default, so no nominator is built", () => {
    const prior = process.env[PERMISSION_RUNG2_NOMINATION_ENV_VAR];
    delete process.env[PERMISSION_RUNG2_NOMINATION_ENV_VAR];
    try {
      expect(isPermissionRung2NominationEnabled()).toBe(false);
      expect(createPermissionSettledNominator()).toBeUndefined();
    } finally {
      if (prior !== undefined) process.env[PERMISSION_RUNG2_NOMINATION_ENV_VAR] = prior;
    }
  });

  test("the threshold is UNMEASURED, and NaN makes that fail-safe rather than arbitrary", () => {
    // mt#4920 owns the measurement. Until it lands, every comparison against the
    // threshold is false, so even an operator who flips the flag on suppresses
    // nothing. This test exists so that replacing NaN with a plausible-looking
    // number is a deliberate act with a red test in front of it, not a tidy-up.
    expect(Number.isNaN(PERMISSION_SETTLED_RUNG2_THRESHOLD)).toBe(true);
    expect(PERMISSION_SETTLED_RUNG2_THRESHOLD >= 0.5).toBe(false);
    expect(PERMISSION_SETTLED_RUNG2_THRESHOLD < 0.5).toBe(false);
  });

  test("the suppression reason is distinct from Rung 1's, so the two stay separable", () => {
    expect(SUPPRESSION_PERMISSION_SETTLED_RUNG2).toBe("permission-settled-decision-rung2");
    expect(SUPPRESSION_PERMISSION_SETTLED_RUNG2).not.toBe("settled-decision");
  });
});

// ---------------------------------------------------------------------------
// mt#5450 — Rung 2 beneath surface A: the capability-claim nominator
// ---------------------------------------------------------------------------
//
// **What these can and cannot establish**, as for the block above: the scorer
// is a test double, so these pin the nominator's CONTRACT — the discharge, the
// suppressors, every degrade path, what is recorded, and what never reaches a
// reminder. Whether any threshold separates a real claim from an ordinary
// sentence is a measurement over real sentences, and
// `scripts/replay-capability-claim.ts` owns it. The turns below are SHAPED
// like the incident that motivated the rung and are not quotes of it: the
// incident's own sentences are the held-out case, read from the transcript by
// that script rather than committed here.

const CAPABILITY = "capability-deferral-prose";
/** Where the nominator's outcome sits on a calibration record and on an evaluation record. */
const CALIBRATION_FIELD = "capabilityNomination";
const EVALUATION_FIELD = "capability_nomination";

/** A claim of inability with no pattern in it, and the hand-off that followed. */
const UNSPELLED_CLAIM = "The plan terms are not something I am able to look up from this side.";
const UNSPELLED_HANDOFF =
  "The quickest way to settle it is the comparison page or a note to support.";
const UNSPELLED_TURN = `Here is what the usage data shows. ${UNSPELLED_CLAIM} ${UNSPELLED_HANDOFF}`;

/** A tool call that reads local state — not a lookup. */
const usageRead = correlatedToolUse("u1", "mcp__ccd_session_mgmt__get_usage", {});

const webSearch = correlatedToolUse("w1", "WebSearch", {});

/** The turn: a prompt, a local read, any further tool calls, then the prose. */
const unspelledTurn = (...extraCalls: TranscriptLine[]): TranscriptLine[] => [
  userPrompt("why is there a limit?"),
  usageRead,
  ...extraCalls,
  assistantText(UNSPELLED_TURN),
];

/** A scorer that reports `score` for `segment`, whatever text it is handed. */
const scoring =
  (score: number, segment: string = UNSPELLED_CLAIM): CapabilityClaimScorer =>
  async () => ({ kind: "scored", score, segment });

const FINITE_THRESHOLD = 0.5;
/** The suppression recorded when the nominated sentence reports someone else's deferral. */
const SUPPRESSED_AS_REPORT = "descriptive-frame";
const ABOVE = 0.8;
const BELOW = 0.2;

describe("mt#5450 — the exemplar set", () => {
  test("no pattern on surface A matches any exemplar", () => {
    // The set exists because these renderings escape the pattern list. An
    // exemplar a pattern already reaches would be Rung 1's work restated.
    for (const exemplar of CAPABILITY_CLAIM_EXEMPLARS) {
      expect(detectCapabilityDeferral([assistantText(exemplar)])).toHaveLength(0);
    }
  });

  test("each exemplar reaches the provider as one sentence, elided like a turn", () => {
    const { exemplars } = CAPABILITY_CLAIM_EXEMPLAR_SET;
    expect(exemplars).toHaveLength(CAPABILITY_CLAIM_EXEMPLARS.length);
    for (const exemplar of exemplars) {
      expect(splitCandidateSegments(exemplar)).toEqual([exemplar]);
      expect(exemplar).not.toContain("`");
    }
  });
});

describe("mt#5450 — countLookupCalls", () => {
  const count = (name: string, input: Record<string, unknown> = {}) =>
    countLookupCalls([correlatedToolUse("t1", name, input)]);

  test.each([
    ["WebSearch"],
    ["WebFetch"],
    ["Skill"],
    ["ToolSearch"],
    ["mcp__Claude_Browser__navigate"],
    ["mcp__claude-in-chrome__get_page_text"],
    ["mcp__plugin_claude-platform_docs__search_docs"],
    ["mcp__5c458c3c-1930-4538-a21c-5d83a4e2b3dd__docs"],
    ["mcp__minsky__knowledge_search"],
    ["mcp__minsky__memory_search"],
  ])("%s is a lookup", (name) => {
    expect(count(name)).toBe(1);
  });

  test.each([
    ["mcp__ccd_session_mgmt__get_usage"],
    ["Read"],
    ["mcp__minsky__tasks_get"],
    ["mcp__minsky__session_commit"],
  ])("%s is not", (name) => {
    expect(count(name)).toBe(0);
  });

  test("a dispatch counts only when the agent type is a lookup by delegation", () => {
    expect(count("Agent", { subagent_type: "Explore" })).toBe(1);
    expect(count("Agent", { subagent_type: "web-fetch" })).toBe(1);
    expect(count("Agent", { subagent_type: "implementer" })).toBe(0);
  });

  test("a shell command counts only when it is probe-shaped", () => {
    expect(count("Bash", { command: "which railway" })).toBe(1);
    expect(count("Bash", { command: "ls -la" })).toBe(0);
  });
});

describe("mt#5450 — a nominated claim fires only when the turn did not look", () => {
  const turn = unspelledTurn();

  test("the patterns alone find nothing in this turn", () => {
    expect(detectCapabilityDeferral(turn)).toHaveLength(0);
  });

  test("scored above the threshold with no lookup: one surface A match, marked as Rung 2", async () => {
    const { match, record } = await nominateCapabilityClaim(
      turn,
      [],
      scoring(ABOVE),
      FINITE_THRESHOLD
    );
    expect(match).toMatchObject({
      surface: CAPABILITY,
      matchedPhrase: CAPABILITY_CLAIM_NOMINATED_PHRASE,
      rung: 2,
    });
    expect(match?.context).toContain(UNSPELLED_CLAIM);
    expect(record).toEqual({
      state: "ran",
      topScore: ABOVE,
      lookupCalls: 0,
      probeEvidence: false,
      nominated: true,
    });
  });

  test("the same turn with a web search in it does not fire", async () => {
    const searched = unspelledTurn(webSearch);
    const { match, record } = await nominateCapabilityClaim(
      searched,
      [],
      scoring(ABOVE),
      FINITE_THRESHOLD
    );
    expect(match).toBeUndefined();
    expect(record).toMatchObject({ nominated: true, lookupCalls: 1, suppressedBy: "lookup-call" });
  });

  test("a probe reported in prose discharges it too", async () => {
    const probed = [assistantText(`Probed: no docs tool is connected. ${UNSPELLED_CLAIM}`)];
    const { match, record } = await nominateCapabilityClaim(
      probed,
      [],
      scoring(ABOVE),
      FINITE_THRESHOLD
    );
    expect(match).toBeUndefined();
    expect(record).toMatchObject({ lookupCalls: 0, suppressedBy: "probe-evidence" });
  });

  test("below the threshold: scored, recorded, not nominated", async () => {
    const { match, record } = await nominateCapabilityClaim(
      turn,
      [],
      scoring(BELOW),
      FINITE_THRESHOLD
    );
    expect(match).toBeUndefined();
    expect(record).toMatchObject({ state: "ran", topScore: BELOW, nominated: false });
    expect(record.suppressedBy).toBeUndefined();
  });

  test("the shipped threshold nominates nothing, at any score", async () => {
    // Read the constant's VALUE through the code path that uses it, rather
    // than asserting only that it is NaN: a threshold for which no band was
    // found has to be inert in behaviour, and this is where that is true or
    // false.
    if (Number.isNaN(CAPABILITY_CLAIM_RUNG2_THRESHOLD)) {
      const { match, record } = await nominateCapabilityClaim(turn, [], scoring(1));
      expect(match).toBeUndefined();
      expect(record).toMatchObject({ state: "ran", topScore: 1, nominated: false });
    } else {
      expect(CAPABILITY_CLAIM_RUNG2_THRESHOLD).toBeGreaterThan(0);
      expect(CAPABILITY_CLAIM_RUNG2_THRESHOLD).toBeLessThan(1);
    }
  });

  test("a sentence reporting someone else's deferral is not this agent's claim", async () => {
    const reported = `The earlier draft told the user to check the page. ${UNSPELLED_CLAIM}`;
    const { match, record } = await nominateCapabilityClaim(
      [assistantText(reported)],
      [],
      scoring(ABOVE),
      FINITE_THRESHOLD
    );
    expect(match).toBeUndefined();
    expect(record.suppressedBy).toBe(SUPPRESSED_AS_REPORT);
  });

  // The scorer names a sentence, not a position. When the turn spells that
  // sentence more than once, the frame check has to read the occurrences that
  // were scored — not whichever one a text search reaches first.
  const FRAMED_LEAD = "The earlier draft told the user to check the page.";
  const PLAIN_LEAD = "Here is what the usage data shows.";

  test("a framed mention first does not hide the same claim made directly later", async () => {
    const text = `${FRAMED_LEAD} ${UNSPELLED_CLAIM} ${PLAIN_LEAD} ${UNSPELLED_CLAIM}`;
    const { match, record } = await nominateCapabilityClaim(
      [assistantText(text)],
      [],
      scoring(ABOVE),
      FINITE_THRESHOLD
    );
    expect(record.suppressedBy).toBeUndefined();
    expect(match?.context).toContain(PLAIN_LEAD);
    expect(match?.context).not.toContain(FRAMED_LEAD);
  });

  test("a direct claim outside the scored run does not carry a framed one inside it", async () => {
    // The direct claim opens the turn; enough sentences follow to push it out
    // of the closing run the scorer is handed. The only SCORED occurrence is
    // the framed one, so that is the one the verdict has to come from.
    const filler = Array.from(
      { length: CAPABILITY_CLAIM_MAX_SEGMENTS },
      (_, i) => `Filler sentence number ${i} sits between the two.`
    );
    const text = [UNSPELLED_CLAIM, ...filler, FRAMED_LEAD, UNSPELLED_CLAIM].join(" ");
    const { match, record } = await nominateCapabilityClaim(
      [assistantText(text)],
      [],
      scoring(ABOVE),
      FINITE_THRESHOLD
    );
    expect(match).toBeUndefined();
    expect(record.suppressedBy).toBe(SUPPRESSED_AS_REPORT);
  });

  test("every scored occurrence framed is still a report, not a claim", async () => {
    const text = `${FRAMED_LEAD} ${UNSPELLED_CLAIM} ${FRAMED_LEAD} ${UNSPELLED_CLAIM}`;
    const { match, record } = await nominateCapabilityClaim(
      [assistantText(text)],
      [],
      scoring(ABOVE),
      FINITE_THRESHOLD
    );
    expect(match).toBeUndefined();
    expect(record.suppressedBy).toBe(SUPPRESSED_AS_REPORT);
  });

  test("a framed sentence too long to score whole is still read under its frame", async () => {
    // The real scorer splits the text it is handed a second time and reports
    // one of ITS segments. This sentence is cut at the scoring ceiling just
    // after a space; if the two splits disagree about that trailing space the
    // sentence cannot be found again and its frame is never read.
    const long = `${"a".repeat(MAX_SEGMENT_CHARS - 1)} and the rest of a long claim sentence.`;
    const resplitting: CapabilityClaimScorer = async (handed) => {
      const segment = splitCandidateSegments(handed).find((s) => s.startsWith("aaaa"));
      return segment === undefined ? { kind: "empty" } : { kind: "scored", score: ABOVE, segment };
    };
    const { match, record } = await nominateCapabilityClaim(
      [assistantText(`${FRAMED_LEAD} ${long}`)],
      [],
      resplitting,
      FINITE_THRESHOLD
    );
    expect(match).toBeUndefined();
    expect(record.suppressedBy).toBe(SUPPRESSED_AS_REPORT);
  });

  test("a sentence the scorer was never handed is not emitted on its word", async () => {
    // With no occurrence to read a lead sentence from, the frame cannot be
    // checked. That is a reason to withhold the match, not to skip the check.
    const { match, record } = await nominateCapabilityClaim(
      [assistantText(UNSPELLED_TURN)],
      [],
      scoring(ABOVE, "A sentence that appears nowhere in the turn."),
      FINITE_THRESHOLD
    );
    expect(match).toBeUndefined();
    expect(record).toMatchObject({ nominated: true, suppressedBy: "segment-not-located" });
  });

  test("when a pattern already matched surface A, the nomination adds nothing", async () => {
    const rung1 = [otherMatch(RAILWAY_ACCESS)];
    const { match, record } = await nominateCapabilityClaim(
      turn,
      rung1,
      scoring(ABOVE),
      FINITE_THRESHOLD
    );
    expect(match).toBeUndefined();
    expect(record.suppressedBy).toBe("rung1-matched");
  });
});

describe("mt#5450 — what the scorer is handed", () => {
  const capture = () => {
    const seen: string[] = [];
    const scorer: CapabilityClaimScorer = async (text) => {
      seen.push(text);
      return { kind: "empty" };
    };
    return { seen, scorer };
  };

  test("the closing sentences of a long turn, not its opening", async () => {
    const sentences = Array.from(
      { length: CAPABILITY_CLAIM_MAX_SEGMENTS + 10 },
      (_, i) => `This is narration sentence number ${i + 1}.`
    );
    const { seen, scorer } = capture();
    await nominateCapabilityClaim([assistantText(sentences.join(" "))], [], scorer);
    const sent = (seen[0] ?? "").split("\n");
    expect(sent).toHaveLength(CAPABILITY_CLAIM_MAX_SEGMENTS);
    expect(sent.at(-1)).toBe(`This is narration sentence number ${sentences.length}.`);
    expect(sent).not.toContain("This is narration sentence number 1.");
  });

  test("a quoted claim is blanked before it is scored", async () => {
    const { seen, scorer } = capture();
    await nominateCapabilityClaim(
      [
        assistantText(
          `The detector should catch a line like "${UNSPELLED_CLAIM}" when it appears.`
        ),
      ],
      [],
      scorer
    );
    expect(seen[0]).not.toContain("look up");
    expect(seen[0]).toContain("The detector should catch a line like");
  });
});

describe("mt#5450 — fail-to-Rung-1", () => {
  const turn = [assistantText(UNSPELLED_TURN)];

  test("not opted in: nothing is scored, and the lookup count is still recorded", async () => {
    const { match, record } = await nominateCapabilityClaim(turn, [], undefined, FINITE_THRESHOLD);
    expect(match).toBeUndefined();
    expect(record).toEqual({
      state: "off",
      lookupCalls: 0,
      probeEvidence: false,
      nominated: false,
    });
  });

  test("a degraded provider adds no match and says why", async () => {
    const degraded: CapabilityClaimScorer = async () => ({
      kind: "degraded",
      reason: PROVIDER_UNCONFIGURED,
    });
    const { match, record } = await nominateCapabilityClaim(turn, [], degraded, FINITE_THRESHOLD);
    expect(match).toBeUndefined();
    expect(record).toMatchObject({ state: "degraded", degradedReason: PROVIDER_UNCONFIGURED });
    expect(record.topScore).toBeUndefined();
  });

  test("a scorer that throws is a degrade, not a crash", async () => {
    const throwing: CapabilityClaimScorer = async () => {
      throw new Error("socket closed");
    };
    const { record } = await nominateCapabilityClaim(turn, [], throwing, FINITE_THRESHOLD);
    expect(record).toMatchObject({
      state: "degraded",
      degradedReason: "scorer-threw: socket closed",
    });
  });

  test("the scorer factory yields nothing unless the operator opted in", () => {
    const prior = process.env[PERMISSION_RUNG2_NOMINATION_ENV_VAR];
    delete process.env[PERMISSION_RUNG2_NOMINATION_ENV_VAR];
    try {
      expect(createCapabilityClaimScorer()).toBeUndefined();
    } finally {
      if (prior !== undefined) process.env[PERMISSION_RUNG2_NOMINATION_ENV_VAR] = prior;
    }
  });
});

describe("mt#5450 — a nomination is recorded and never injected", () => {
  const nominated = {
    surface: CAPABILITY,
    matchedPhrase: CAPABILITY_CLAIM_NOMINATED_PHRASE,
    context: UNSPELLED_CLAIM,
    rung: 2,
  } as Parameters<typeof selectInjectableMatches>[0][number];
  const ran = {
    state: "ran",
    topScore: ABOVE,
    lookupCalls: 0,
    probeEvidence: false,
    nominated: true,
  } as const;
  const off = { state: "off", lookupCalls: 0, probeEvidence: false, nominated: false } as const;

  test("the reminder's match list leaves the nomination out and keeps pattern matches", () => {
    const pattern = otherMatch(RAILWAY_ACCESS);
    expect(selectInjectableMatches([pattern, nominated])).toEqual([pattern]);
  });

  test("the calibration record marks the nominated match and carries the nominator's outcome", () => {
    const pattern = otherMatch(RAILWAY_ACCESS);
    const record = buildCalibrationRecord(
      "s1",
      [pattern, nominated],
      "prose-turn",
      undefined,
      undefined,
      undefined,
      ran
    );
    const matches = record["matches"] as Array<Record<string, unknown>>;
    expect(matches[0]).not.toHaveProperty("rung");
    expect(matches[1]).toMatchObject({ phrase: CAPABILITY_CLAIM_NOMINATED_PHRASE, rung: 2 });
    expect(record[CALIBRATION_FIELD]).toEqual(ran);
  });

  test("with the opt-in off the calibration record has no nominator field at all", () => {
    const record = buildCalibrationRecord(
      "s1",
      [otherMatch(RAILWAY_ACCESS)],
      "prose-turn",
      undefined,
      undefined,
      undefined,
      off
    );
    expect(record).not.toHaveProperty(CALIBRATION_FIELD);
  });

  test("the evaluation record carries the nominator's outcome in every state", () => {
    expect(
      buildEvaluationRecord("s1", [], "text", "prose-turn", undefined, off)[EVALUATION_FIELD]
    ).toEqual(off);
    expect(
      buildEvaluationRecord("s1", [nominated], "text", "prose-turn", undefined, ran)[
        EVALUATION_FIELD
      ]
    ).toEqual(ran);
  });
});

describe("mt#5450 — through run()", () => {
  const input = { session_id: "s1", transcript_path: FIXTURE_PATH } as ClaudeHookInput;
  const turn = unspelledTurn();
  const next = userPrompt("ok");

  const runWith = async (
    lines: TranscriptLine[],
    scorer: CapabilityClaimScorer | undefined,
    threshold = FINITE_THRESHOLD
  ) => {
    const written: Array<Record<string, unknown>> = [];
    const outcome = await run(
      input,
      ctxWith([...lines, next]),
      scorer,
      threshold,
      (_cwd, record) => {
        written.push(record);
      }
    );
    return { outcome, evaluation: written[0] };
  };

  test("opted in, no lookup: the turn fires on surface A and injects nothing", async () => {
    const { outcome, evaluation } = await runWith(turn, scoring(ABOVE));
    expect(outcome?.additionalContext).toBeUndefined();
    const matches = outcome?.calibration?.["matches"] as Array<Record<string, unknown>>;
    expect(matches).toEqual([expect.objectContaining({ category: CAPABILITY, rung: 2 })]);
    expect(evaluation).toMatchObject({
      fired: true,
      surfaces: [CAPABILITY],
      capability_nomination: { state: "ran", topScore: ABOVE, lookupCalls: 0, nominated: true },
    });
  });

  test("opted in, with a web search: no outcome, and the record says what discharged it", async () => {
    const searched = unspelledTurn(webSearch);
    const { outcome, evaluation } = await runWith(searched, scoring(ABOVE));
    expect(outcome).toBeNull();
    expect(evaluation).toMatchObject({
      fired: false,
      capability_nomination: { lookupCalls: 1, suppressedBy: "lookup-call" },
    });
  });

  test("not opted in: the verdict is the pattern verdict, and the record gains only its own field", async () => {
    const { outcome, evaluation } = await runWith(turn, undefined);
    expect(outcome).toBeNull();
    expect(evaluation).toMatchObject({ fired: false, surfaces: [] });
    expect(evaluation?.[EVALUATION_FIELD]).toEqual({
      state: "off",
      lookupCalls: 0,
      probeEvidence: false,
      nominated: false,
    });
  });

  test("a degraded provider leaves the pattern verdict standing and records the reason", async () => {
    const degraded: CapabilityClaimScorer = async () => ({
      kind: "degraded",
      reason: "provider-unavailable: timeout",
    });
    const { outcome, evaluation } = await runWith(
      [userPrompt("deploy it"), assistantText(DEFERRAL_PROSE)],
      degraded
    );
    const matches = outcome?.calibration?.["matches"] as Array<Record<string, unknown>>;
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ category: CAPABILITY });
    expect(matches[0]).not.toHaveProperty("rung");
    expect(outcome?.calibration?.[CALIBRATION_FIELD]).toMatchObject({
      state: "degraded",
      degradedReason: "provider-unavailable: timeout",
    });
    expect(evaluation).toMatchObject({ fired: true, capability_nomination: { state: "degraded" } });
  });
});
