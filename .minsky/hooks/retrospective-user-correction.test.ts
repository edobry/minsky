/**
 * User-prompt rungs 2 and 3 for the retrospective-trigger scanner.
 *
 * Both providers are handed in as plain objects, so nothing here reaches a
 * network or patches a module. What these tests cannot show is whether a real
 * embedding model places a correction near the exemplars, or whether the real
 * confirm model answers the question well — that is measured by
 * `scripts/replay-retrospective-trigger-corpus.ts --user-pilot` and
 * `--user-prompts`, against live providers.
 */
import { describe, expect, test } from "bun:test";
import type { NominationDeps } from "../../packages/domain/src/detectors/embedding-nomination";
import { MAX_TURN_CHARS, type ConfirmDeps } from "../../packages/domain/src/detectors/llm-confirm";
import type { TranscriptLine } from "./transcript";
import {
  REPORTED_SEGMENT_MAX_CHARS,
  USER_CORRECTION_CONFIRM_PROFILE,
  USER_CORRECTION_EXEMPLARS,
  USER_CORRECTION_FAMILY,
  detectUserCorrectionByMeaning,
  firingUserPrompt,
  principalAuthoredText,
  reportedPhrase,
  startUserCorrectionLadder,
  userCorrectionLadderNeedsRecord,
  userCorrectionRecordFields,
  type UserCorrectionLadderResult,
} from "./retrospective-user-correction";

const EXEMPLAR_TEXTS = new Set(USER_CORRECTION_EXEMPLARS.flatMap((set) => set.exemplars));

const PROVIDER_UNAVAILABLE = "provider-unavailable";
/** The word that makes a sentence "close" under the stub embedding below. */
const CLOSE_MARKER = "sideways";
const CORRECTION = `Why are you going at this ${CLOSE_MARKER} again?`;
const UNRELATED = "Please add a dry-run flag to the migration script.";

/** Two-dimensional stand-in: exemplars and marked sentences share a direction. */
function vectorFor(content: string): number[] {
  return EXEMPLAR_TEXTS.has(content) || content.includes(CLOSE_MARKER) ? [1, 0] : [0, 1];
}

function nominationDeps(): { deps: NominationDeps; embedded: string[][] } {
  const embedded: string[][] = [];
  return {
    embedded,
    deps: {
      semantic: true,
      embeddingService: {
        async generateEmbedding(content: string): Promise<number[]> {
          embedded.push([content]);
          return vectorFor(content);
        },
        async generateEmbeddings(contents: string[]): Promise<number[][]> {
          embedded.push(contents);
          return contents.map(vectorFor);
        },
      },
    },
  };
}

const failingNominationDeps: NominationDeps = {
  semantic: true,
  embeddingService: {
    generateEmbedding: () => Promise.reject(new Error("embedding provider down")),
    generateEmbeddings: () => Promise.reject(new Error("embedding provider down")),
  },
};

type ConfirmCall = { system: string; user: string };

function confirmDeps(verdict: boolean | "throw"): { deps: ConfirmDeps; calls: ConfirmCall[] } {
  const calls: ConfirmCall[] = [];
  return {
    calls,
    deps: {
      completionService: {
        generateObject: async (params) => {
          calls.push({
            system: params.messages[0]?.content ?? "",
            user: params.messages[1]?.content ?? "",
          });
          if (verdict === "throw") throw new Error("completion provider down");
          return {
            verdicts: [
              {
                family: USER_CORRECTION_FAMILY,
                [USER_CORRECTION_CONFIRM_PROFILE.verdictKey]: verdict,
                rationale: "stub",
              },
            ],
          };
        },
      },
    },
  };
}

describe("detectUserCorrectionByMeaning", () => {
  test("a nominated prompt the confirm stage endorses is confirmed", async () => {
    const nomination = nominationDeps();
    const confirm = confirmDeps(true);
    const result = await detectUserCorrectionByMeaning(CORRECTION, nomination.deps, confirm.deps);

    expect(result.nominated).toBe(true);
    expect(result.confirmed).toBe(true);
    expect(result.segment).toBe(CORRECTION);
    expect(result.score).toBeCloseTo(1, 5);
    expect(result.context).toContain(CLOSE_MARKER);
    expect(result.judgedTextHash).toMatch(/^[0-9a-f]{16}$/);
    expect(result.judgedTextLength).toBe(CORRECTION.length);
    expect(result.rung3?.attempted).toBe(true);
    expect(result.rung3?.degraded).toBeUndefined();
    expect(result.degradedReason).toBeUndefined();
  });

  test("the confirm stage is asked the correction question about the user's message", async () => {
    const confirm = confirmDeps(true);
    await detectUserCorrectionByMeaning(CORRECTION, nominationDeps().deps, confirm.deps);

    expect(confirm.calls).toHaveLength(1);
    expect(confirm.calls[0]?.system).toBe(USER_CORRECTION_CONFIRM_PROFILE.systemPrompt);
    expect(confirm.calls[0]?.user).toContain(USER_CORRECTION_CONFIRM_PROFILE.textLabel);
    expect(confirm.calls[0]?.user).toContain(CORRECTION);
  });

  test("a nominated prompt the confirm stage rejects stays unconfirmed", async () => {
    const confirm = confirmDeps(false);
    const result = await detectUserCorrectionByMeaning(
      CORRECTION,
      nominationDeps().deps,
      confirm.deps
    );

    expect(result.nominated).toBe(true);
    expect(result.confirmed).toBe(false);
    expect(result.rung3?.attempted).toBe(true);
    expect(result.rung3?.degraded).toBeUndefined();
  });

  test("a prompt far from every exemplar is not nominated and never reaches the confirm stage", async () => {
    const confirm = confirmDeps(true);
    const result = await detectUserCorrectionByMeaning(
      UNRELATED,
      nominationDeps().deps,
      confirm.deps
    );

    expect(result.nominated).toBe(false);
    expect(result.confirmed).toBe(false);
    expect(result.rung3).toBeUndefined();
    expect(confirm.calls).toHaveLength(0);
    // Evaluated-and-clean still identifies what was judged.
    expect(result.judgedTextLength).toBe(UNRELATED.length);
  });

  test("a failing embedding provider degrades without confirming or throwing", async () => {
    const confirm = confirmDeps(true);
    const result = await detectUserCorrectionByMeaning(
      CORRECTION,
      failingNominationDeps,
      confirm.deps
    );

    expect(result.nominated).toBe(false);
    expect(result.confirmed).toBe(false);
    expect(result.degradedReason).toBe("provider-error");
    expect(confirm.calls).toHaveLength(0);
  });

  test("no embedding provider degrades as unconfigured", async () => {
    const result = await detectUserCorrectionByMeaning(CORRECTION, null, confirmDeps(true).deps);

    expect(result.nominated).toBe(false);
    expect(result.confirmed).toBe(false);
    expect(result.degradedReason).toBe("provider-unconfigured");
  });

  test("a failing confirm provider leaves the nomination unconfirmed and records the degradation", async () => {
    const result = await detectUserCorrectionByMeaning(
      CORRECTION,
      nominationDeps().deps,
      confirmDeps("throw").deps
    );

    expect(result.nominated).toBe(true);
    expect(result.confirmed).toBe(false);
    expect(result.rung3).toMatchObject({
      attempted: true,
      degraded: true,
      degradedReason: "provider-error",
    });
  });

  test("no confirm provider leaves the nomination unconfirmed and says the stage did not run", async () => {
    const result = await detectUserCorrectionByMeaning(CORRECTION, nominationDeps().deps, null);

    expect(result.nominated).toBe(true);
    expect(result.confirmed).toBe(false);
    expect(result.rung3).toEqual({
      attempted: false,
      degraded: true,
      degradedReason: "provider-unconfigured",
    });
  });

  test("confirm:false stops after nomination", async () => {
    const confirm = confirmDeps(true);
    const result = await detectUserCorrectionByMeaning(
      CORRECTION,
      nominationDeps().deps,
      confirm.deps,
      { confirm: false }
    );

    expect(result.nominated).toBe(true);
    expect(result.confirmed).toBe(false);
    expect(result.rung3).toBeUndefined();
    expect(confirm.calls).toHaveLength(0);
  });

  test("injected nomination deps without confirm deps never resolve a live completion provider", async () => {
    const result = await detectUserCorrectionByMeaning(CORRECTION, nominationDeps().deps);

    expect(result.nominated).toBe(true);
    expect(result.confirmed).toBe(false);
    expect(result.rung3).toBeUndefined();
  });

  test("a correction the user is QUOTING is not judged", async () => {
    const nomination = nominationDeps();
    const quoted = `The reviewer wrote "${CORRECTION}" in the doc and I want to keep that line.`;
    const result = await detectUserCorrectionByMeaning(
      quoted,
      nomination.deps,
      confirmDeps(true).deps
    );

    expect(result.nominated).toBe(false);
    expect(nomination.embedded.flat().some((text) => text.includes(CLOSE_MARKER))).toBe(false);
  });

  test("a correction-shaped sentence inside a reminder block is not judged", async () => {
    const nomination = nominationDeps();
    const withReminder = `<system-reminder>\nStop hook additional context: ${CORRECTION}\n</system-reminder>\n${UNRELATED}`;
    const result = await detectUserCorrectionByMeaning(
      withReminder,
      nomination.deps,
      confirmDeps(true).deps
    );

    expect(result.nominated).toBe(false);
    expect(nomination.embedded.flat().some((text) => text.includes(CLOSE_MARKER))).toBe(false);
    // The principal's own sentence was still evaluated.
    expect(nomination.embedded.flat()).toContain(UNRELATED);
  });

  test("a message with nothing the principal wrote makes no provider call", async () => {
    const nomination = nominationDeps();
    const result = await detectUserCorrectionByMeaning(
      `<system-reminder>${CORRECTION}</system-reminder>`,
      nomination.deps,
      confirmDeps(true).deps
    );

    expect(result).toEqual({ nominated: false, confirmed: false });
    expect(nomination.embedded).toHaveLength(0);
  });
});

describe("principalAuthoredText", () => {
  test("keeps the prompt and drops reminder blocks around it", () => {
    const text = `<system-reminder>\nContents of CLAUDE.md ...\n</system-reminder>\n${UNRELATED}\n<system-reminder id="abc">later notice</system-reminder>`;
    expect(principalAuthoredText(text)).toBe(UNRELATED);
  });

  test("drops a subagent hand-back block", () => {
    const text = `${UNRELATED}\n<agent-message from="a1">You should have checked first.</agent-message>`;
    expect(principalAuthoredText(text)).toBe(UNRELATED);
  });

  test("a compaction summary is not the principal speaking", () => {
    const summary =
      "This session is being continued from a previous conversation that ran out of context. " +
      "All user messages: 'why did you do that?'";
    expect(principalAuthoredText(summary)).toBe("");
  });

  test("a hand-back delivered outside a reminder block is not the principal speaking", () => {
    const handBack = `Another Claude session sent a message: <agent-message from="a1">report</agent-message>`;
    expect(principalAuthoredText(handBack)).toBe("");
  });

  test("an ordinary prompt is returned unchanged", () => {
    expect(principalAuthoredText(CORRECTION)).toBe(CORRECTION);
  });
});

describe("reportedPhrase", () => {
  test("a short segment is quoted whole", () => {
    expect(reportedPhrase(CORRECTION)).toBe(CORRECTION);
  });

  test("a long segment is cut to a prefix the reminder can carry", () => {
    const long = `${CORRECTION} ${"and more ".repeat(60)}`;
    const reported = reportedPhrase(long);
    expect(reported).toHaveLength(REPORTED_SEGMENT_MAX_CHARS);
    expect(long.startsWith(reported)).toBe(true);
  });
});

describe("userCorrectionLadderNeedsRecord", () => {
  test("nothing to record when the stages did not run", () => {
    expect(userCorrectionLadderNeedsRecord(undefined)).toBe(false);
  });

  test("nothing to record when they ran and found nothing", () => {
    expect(userCorrectionLadderNeedsRecord({ nominated: false, confirmed: false })).toBe(false);
  });

  test("a nomination is recorded whether or not it was confirmed", () => {
    expect(userCorrectionLadderNeedsRecord({ nominated: true, confirmed: false })).toBe(true);
    expect(userCorrectionLadderNeedsRecord({ nominated: true, confirmed: true })).toBe(true);
  });

  test("a nomination stage that could not run is recorded", () => {
    expect(
      userCorrectionLadderNeedsRecord({
        nominated: false,
        confirmed: false,
        degradedReason: PROVIDER_UNAVAILABLE,
      })
    ).toBe(true);
  });
});

describe("userCorrectionRecordFields", () => {
  test("no fields when the stages did not run", () => {
    expect(userCorrectionRecordFields(undefined, true)).toEqual({});
  });

  test("an evaluated, clean prompt records that it was evaluated", () => {
    expect(userCorrectionRecordFields({ nominated: false, confirmed: false }, true)).toEqual({
      user_nominated: false,
      user_confirmed: false,
      user_nomination_enforcing: true,
    });
  });

  test("a confirmed nomination records score, context, identity and the confirm outcome", () => {
    const result: UserCorrectionLadderResult = {
      nominated: true,
      confirmed: true,
      segment: CORRECTION,
      score: 0.61,
      context: CORRECTION,
      judgedTextHash: "0123456789abcdef",
      judgedTextLength: CORRECTION.length,
      rung3: { attempted: true, latencyMs: 900 },
    };
    expect(userCorrectionRecordFields(result, false)).toEqual({
      user_nominated: true,
      user_confirmed: true,
      user_nomination_enforcing: false,
      user_nomination_score: 0.61,
      user_nomination_context: CORRECTION,
      user_judged_text_hash: "0123456789abcdef",
      user_judged_text_length: CORRECTION.length,
      user_rung3: { attempted: true, latencyMs: 900 },
    });
  });

  test("a degradation's detail is credential-scrubbed on the way into the record", () => {
    const credential = "hunter2-not-a-real-password";
    const fields = userCorrectionRecordFields(
      {
        nominated: false,
        confirmed: false,
        degradedReason: PROVIDER_UNAVAILABLE,
        degradedDetail: `openai: connect postgresql://svc:${credential}@db.internal:5432/app failed`,
      },
      true
    );
    expect(fields["user_nomination_degraded"]).toBe(PROVIDER_UNAVAILABLE);
    const detail = String(fields["user_nomination_degraded_detail"]);
    expect(detail).toContain("openai");
    expect(detail).not.toContain(credential);
  });
});

describe("startUserCorrectionLadder", () => {
  const options = { confirm: true };

  test("passes the options through and returns the detector's result", async () => {
    const seen: unknown[] = [];
    const expected: UserCorrectionLadderResult = { nominated: true, confirmed: true };
    const result = await startUserCorrectionLadder(
      CORRECTION,
      async (text, deps, confirm, opts) => {
        seen.push(text, deps, confirm, opts);
        return expected;
      },
      options
    );
    expect(result).toBe(expected);
    expect(seen).toEqual([CORRECTION, undefined, undefined, options]);
  });

  test("a rejecting detector becomes a degraded result, not a rejection", async () => {
    const result = await startUserCorrectionLadder(
      CORRECTION,
      () => Promise.reject(new Error("unexpected")),
      options
    );
    expect(result).toMatchObject({
      nominated: false,
      confirmed: false,
      degradedReason: "provider-error",
      degradedDetail: "unexpected",
    });
  });

  test("a detector that throws before returning a promise is contained the same way", async () => {
    const result = await startUserCorrectionLadder(
      CORRECTION,
      () => {
        throw new Error("synchronous failure");
      },
      options
    );
    expect(result).toMatchObject({ confirmed: false, degradedReason: "provider-error" });
  });
});

describe("the judged text on a nominated prompt", () => {
  // The nominated sentence reads as a correction on its own; the sentence
  // before it is what says it is not one. Only a record holding both can be
  // hand-classified.
  const SURROUNDING = "I am asking for the design notes, not complaining about anything.";
  const IN_CONTEXT = `${SURROUNDING} ${CORRECTION}`;

  test("a nominated result carries the text the confirm stage was shown, not just the sentence", async () => {
    const result = await detectUserCorrectionByMeaning(IN_CONTEXT, nominationDeps().deps);

    expect(result.nominated).toBe(true);
    expect(result.segment).toBe(CORRECTION);
    expect(result.context).not.toContain("design notes");
    expect(result.judgedExcerpt).toContain("design notes");
    expect(result.judgedExcerpt).toContain(CLOSE_MARKER);
    expect(result.judgedExcerptTruncated).toBe(false);
  });

  test("the excerpt reaches the record beside the hash", async () => {
    const result = await detectUserCorrectionByMeaning(IN_CONTEXT, nominationDeps().deps);
    const fields = userCorrectionRecordFields(result, false);

    expect(String(fields["user_judged_text_excerpt"])).toContain("design notes");
    expect(fields["user_judged_text_truncated"]).toBe(false);
    expect(fields["user_judged_text_hash"]).toBe(result.judgedTextHash);
  });

  test("a prompt longer than the confirm stage is shown is cut at the same length and marked", async () => {
    const long = `${CORRECTION} ${"Further detail follows here. ".repeat(400)}`;
    const result = await detectUserCorrectionByMeaning(long, nominationDeps().deps);

    expect(result.nominated).toBe(true);
    expect(result.judgedExcerptTruncated).toBe(true);
    expect((result.judgedExcerpt ?? "").length).toBeLessThanOrEqual(MAX_TURN_CHARS);
    expect(result.judgedTextLength).toBeGreaterThan(MAX_TURN_CHARS);
  });

  test("a credential the principal typed does not reach the record", async () => {
    const credential = "hunter2-not-a-real-password";
    const withCredential = `${CORRECTION} The database is at postgresql://svc:${credential}@db.internal:5432/app for reference.`;
    const result = await detectUserCorrectionByMeaning(withCredential, nominationDeps().deps);

    expect(result.nominated).toBe(true);
    expect(result.judgedExcerpt).toContain(CLOSE_MARKER);
    expect(result.judgedExcerpt).not.toContain(credential);
  });

  test("a prompt that was not nominated stores no excerpt", async () => {
    const result = await detectUserCorrectionByMeaning(UNRELATED, nominationDeps().deps);
    expect(result.nominated).toBe(false);
    expect(result.judgedExcerpt).toBeUndefined();
    expect(userCorrectionRecordFields(result, false)["user_judged_text_excerpt"]).toBeUndefined();
  });
});

describe("firingUserPrompt", () => {
  const PREVIOUS = "an earlier prompt";
  const FIRING = "the prompt being submitted";

  function user(text: string): TranscriptLine {
    return { type: "user", message: { role: "user", content: text } };
  }
  function assistant(text: string): TranscriptLine {
    return { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } };
  }

  test("the event's prompt wins when the transcript does not hold it yet", () => {
    expect(firingUserPrompt({ prompt: FIRING }, [user(PREVIOUS), assistant("done")])).toBe(FIRING);
  });

  test("the event's prompt is used when the transcript already holds it", () => {
    const lines = [user(PREVIOUS), assistant("done"), user(FIRING)];
    expect(firingUserPrompt({ prompt: FIRING }, lines)).toBe(FIRING);
  });

  test("a first prompt needs no transcript at all", () => {
    expect(firingUserPrompt({ prompt: FIRING }, [])).toBe(FIRING);
  });

  test("with no prompt on the event, a landed prompt is read from the transcript", () => {
    const lines = [user(PREVIOUS), assistant("done"), user(FIRING)];
    expect(firingUserPrompt({}, lines)).toBe(FIRING);
  });

  test("with no prompt on the event and none landed, the previous prompt is NOT returned", () => {
    expect(firingUserPrompt({}, [user(PREVIOUS), assistant("done")])).toBe("");
  });

  test("a blank or non-string event prompt counts as absent", () => {
    const lines = [user(PREVIOUS), assistant("done")];
    expect(firingUserPrompt({ prompt: "   " }, lines)).toBe("");
    expect(firingUserPrompt({ prompt: 42 }, lines)).toBe("");
  });
});
