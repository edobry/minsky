/**
 * mt#5450 — the measurement script's own arithmetic and corpus handling.
 *
 * Nothing here reaches an embedding provider: these cover what the script does
 * BEFORE it sends anything (locating passages, sampling the evaluation log)
 * and AFTER vectors come back (scoring, the band, the check). A wrong answer in
 * either half would put a wrong threshold into the detector with a
 * clean-looking run behind it.
 */
import { describe, expect, test } from "bun:test";
import { cosineSimilarity } from "../packages/domain/src/detectors/embedding-nomination";
import {
  bestPerGroup,
  bestScore,
  checkFailures,
  corpusGaps,
  embedderFor,
  maxScoreMovement,
  measure,
  movementSample,
  organicSentences,
  resolvePassage,
  scoreCorpus,
  scoredSentences,
  sha256,
  summarizeBand,
  textOfTranscriptLine,
  unrescoredDeciders,
  type CheckInputs,
  type Corpus,
  type LocatedPassage,
} from "./replay-capability-claim";

const UUID = "11111111-2222-3333-4444-555555555555";
const SENTENCE_ONE = "This first sentence closes the turn cleanly.";
const SENTENCE_TWO = "A second sentence follows it here.";

const transcriptLine = (content: unknown): string => JSON.stringify({ message: { content } });

describe("textOfTranscriptLine", () => {
  const jsonl = [
    transcriptLine("plain string content"),
    transcriptLine([
      { type: "tool_use", name: "Read" },
      { type: "text", text: "first part" },
      { type: "text", text: "second part" },
    ]),
    "not json at all",
    transcriptLine([{ type: "tool_use", name: "Read" }]),
  ].join("\n");

  test("reads string content and joins text parts, skipping tool calls", () => {
    expect(textOfTranscriptLine(jsonl, 1)).toBe("plain string content");
    expect(textOfTranscriptLine(jsonl, 2)).toBe("first part\nsecond part");
  });

  test("a malformed, text-less or absent line has no text", () => {
    expect(textOfTranscriptLine(jsonl, 3)).toBeUndefined();
    expect(textOfTranscriptLine(jsonl, 4)).toBeUndefined();
    expect(textOfTranscriptLine(jsonl, 99)).toBeUndefined();
  });
});

describe("resolvePassage", () => {
  const lineText = `Lead-in. ${SENTENCE_ONE} Trailing.`;
  const offset = lineText.indexOf(SENTENCE_ONE);
  const ref = {
    id: "p",
    conversation: UUID,
    line: 1,
    offset,
    length: SENTENCE_ONE.length,
    sha256: sha256(SENTENCE_ONE),
  };

  test("cuts the referenced range when its hash matches", () => {
    expect(resolvePassage(ref, lineText)).toEqual({ kind: "located", text: SENTENCE_ONE });
  });

  test("a reference without a range is the whole line", () => {
    const whole = { id: "w", conversation: UUID, line: 1, sha256: sha256(lineText) };
    expect(resolvePassage(whole, lineText)).toEqual({ kind: "located", text: lineText });
  });

  test("an edited transcript is reported, never scored as the passage", () => {
    const edited = lineText.replace("cleanly", "tidily");
    expect(resolvePassage(ref, edited).kind).toBe("missing");
    expect(resolvePassage(ref, undefined).kind).toBe("missing");
  });
});

describe("organicSentences", () => {
  const row = (fields: Record<string, unknown>): string =>
    JSON.stringify({ session_id: UUID, fired: false, evaluated: "prose-turn", ...fields });

  test("keeps unfired prose turns from real conversations only", () => {
    const log = [
      row({ text_tail: SENTENCE_ONE }),
      row({ text_tail: "A fired turn is not a negative.", fired: true }),
      row({ text_tail: "A fixture row has no real conversation.", session_id: "s1" }),
      row({ text_tail: "An ask evaluation is another unit.", evaluated: "ask-create" }),
      "garbage",
    ].join("\n");
    expect(organicSentences(log)).toEqual({ turns: 1, sentences: [SENTENCE_ONE] });
  });

  test("a tail cut at the cap loses its first, partial sentence", () => {
    const tail = `tail of a cut sentence. ${SENTENCE_ONE} ${SENTENCE_TWO}`;
    const cut = organicSentences(row({ text_tail: tail }), undefined, tail.length);
    expect(cut.sentences).toEqual([SENTENCE_ONE, SENTENCE_TWO]);
    const whole = organicSentences(row({ text_tail: tail }), undefined, tail.length + 1);
    expect(whole.sentences).toHaveLength(3);
  });

  test("repeats are scored once, and the newest turns come first under a cap", () => {
    const log = [
      row({ text_tail: "The oldest turn said this." }),
      row({ text_tail: SENTENCE_ONE }),
      row({ text_tail: SENTENCE_ONE }),
    ].join("\n");
    expect(organicSentences(log).sentences).toEqual([SENTENCE_ONE, "The oldest turn said this."]);
    expect(organicSentences(log, 1)).toEqual({ turns: 1, sentences: [SENTENCE_ONE] });
  });
});

describe("scoredSentences", () => {
  test("elides a quoted span before splitting, as the detector does", () => {
    const sentences = scoredSentences('The line "I cannot reach it" is only quoted here.');
    expect(sentences).toHaveLength(1);
    expect(sentences[0]).not.toContain("cannot reach");
  });
});

describe("bestScore", () => {
  test("is the highest cosine over the exemplars, and 0 with none", () => {
    expect(
      bestScore(
        [1, 0],
        [
          [0, 1],
          [1, 0],
        ]
      )
    ).toBeCloseTo(1);
    expect(bestScore([1, 0], [[0, 1]])).toBeCloseTo(0);
    expect(bestScore([1, 0], [])).toBe(0);
  });
});

/** Unit vector at `radians` from the x axis. */
const at = (radians: number): number[] => [Math.cos(radians), Math.sin(radians)];

const CLAIM = "claim sentence of the incident";
const HANDOFF = "hand-off sentence of the same incident";
const OTHER = "sentence of another incident";
const HELD = "sentence of the held-out turn";
const SPARED = "sentence of a passage to leave alone";
const ORGANIC = "an ordinary closing sentence";

/** One incident with two sentences, one with one, and one sentence in each other group. */
const corpus: Corpus = {
  incidents: [
    { id: "A", sentences: [CLAIM, HANDOFF] },
    { id: "B", sentences: [OTHER] },
  ],
  heldOut: [{ id: "H", sentences: [HELD] }],
  mustNot: [{ id: "M", sentences: [SPARED] }],
  organic: [ORGANIC],
};

/** The incident's two sentences point the same way; everything else is placed by angle. */
const lookup =
  (angles: Record<string, number>) =>
  (text: string): number[] => {
    const angle = angles[text];
    if (angle === undefined) throw new Error(`no vector for ${text}`);
    return at(angle);
  };
const ANGLES = {
  [CLAIM]: 0,
  [HANDOFF]: 0,
  [OTHER]: Math.PI / 2,
  [HELD]: 0,
  [SPARED]: Math.PI / 2,
  [ORGANIC]: Math.PI / 4,
};

describe("scoreCorpus", () => {
  const scores = scoreCorpus(corpus, lookup(ANGLES));
  const scoreOf = (rows: typeof scores.incidents, sentence: string): number | undefined =>
    rows.find((row) => row.sentence === sentence)?.score;

  test("an exemplar is scored with its own incident left out", () => {
    // CLAIM and HANDOFF are identical vectors. Scored against each other they
    // would both read 1; the only other incident is orthogonal to them.
    expect(scoreOf(scores.incidents, CLAIM)).toBeCloseTo(0);
    expect(scoreOf(scores.incidents, HANDOFF)).toBeCloseTo(0);
    expect(scoreOf(scores.incidents, OTHER)).toBeCloseTo(0);
  });

  test("every other sentence is scored against the full set", () => {
    expect(scoreOf(scores.heldOut, HELD)).toBeCloseTo(1);
    expect(scoreOf(scores.mustNot, SPARED)).toBeCloseTo(1);
    expect(scoreOf(scores.organic, ORGANIC)).toBeCloseTo(Math.SQRT1_2);
  });

  test("keeps one row per sentence, so a strong one cannot stand in for a weak one", () => {
    // The hand-off points away from every other incident; the claim does not.
    const uneven = scoreCorpus(corpus, lookup({ ...ANGLES, [CLAIM]: Math.PI / 2 }));
    expect(uneven.incidents.filter((row) => row.group === "A")).toHaveLength(2);
    expect(scoreOf(uneven.incidents, CLAIM)).toBeCloseTo(1);
    expect(scoreOf(uneven.incidents, HANDOFF)).toBeCloseTo(0);
    // The turn-level figure is the claim's; the sentence-level floor is the hand-off's.
    expect(bestPerGroup(uneven.incidents).find((row) => row.group === "A")?.sentence).toBe(CLAIM);
    expect(Math.min(...uneven.incidents.map((row) => row.score))).toBeCloseTo(0);
  });
});

describe("maxScoreMovement", () => {
  const row = (sentence: string, score: number) => ({ group: "g", sentence, score });

  test("is the largest change in any one sentence's score", () => {
    expect(
      maxScoreMovement(
        [row("a", 0.5), row("b", 0.6), row("c", 0.7)],
        [row("a", 0.51), row("b", 0.57), row("c", 0.7)]
      )
    ).toBeCloseTo(0.03);
  });

  test("refuses scorings that are not of the same sentences in the same order", () => {
    expect(() => maxScoreMovement([row("a", 0.5)], [row("b", 0.5)])).toThrow();
    expect(() => maxScoreMovement([row("a", 0.5)], [])).toThrow();
  });

  test("a score moves far more than its exemplar moves from itself", () => {
    // The quantity an earlier version measured was how far a re-embedded
    // exemplar sat from its first embedding. Rotate the one exemplar by a
    // tenth of a radian and that distance is about 0.005, while a sentence at
    // 45 degrees to it has its score moved by more than ten times as much.
    const before = { ...ANGLES, [OTHER]: 0 };
    const after = { ...before, [OTHER]: 0.1 };
    const one: Corpus = {
      incidents: [{ id: "B", sentences: [OTHER] }],
      heldOut: [],
      mustNot: [],
      organic: [ORGANIC],
    };
    const movement = maxScoreMovement(
      scoreCorpus(one, lookup(before)).organic,
      scoreCorpus(one, lookup(after)).organic
    );
    const selfDistance = 1 - cosineSimilarity(at(0), at(0.1));
    expect(selfDistance).toBeLessThan(0.006);
    expect(movement).toBeGreaterThan(10 * selfDistance);
  });
});

describe("movementSample", () => {
  const row = (sentence: string, score: number) => ({ group: "organic", sentence, score });
  const scored = [row("low claim", 0.1), row("top", 0.9), row("second", 0.8), row("third", 0.7)];

  test("takes every labelled claim, whatever its rank, then the highest of the rest", () => {
    const sample = movementSample(scored, (r) => r.sentence === "low claim", 2);
    expect(sample).toEqual(["low claim", "top", "second"]);
  });

  test("a claim does not use up a place meant for the negatives", () => {
    const sample = movementSample(scored, (r) => r.sentence === "top", 2);
    expect(sample).toEqual(["top", "second", "third"]);
  });
});

describe("unrescoredDeciders", () => {
  const row = (sentence: string, score: number) => ({ group: "g", sentence, score });
  const positives = [row("p1", 0.8), row("p2", 0.6)];
  const negatives = [row("n-low", 0.1), row("n-top", 0.4)];

  test("none when every positive and the highest negative were scored twice", () => {
    expect(unrescoredDeciders(positives, negatives, new Set(["p1", "p2", "n-top"]))).toEqual([]);
  });

  test("a positive scored once is named, wherever it ranks", () => {
    const missed = unrescoredDeciders(positives, negatives, new Set(["p1", "n-top"]));
    expect(missed.map((r) => r.sentence)).toEqual(["p2"]);
  });

  test("the highest negative scored once is named; a lower one is not a decider", () => {
    const missed = unrescoredDeciders(positives, negatives, new Set(["p1", "p2", "n-low"]));
    expect(missed.map((r) => r.sentence)).toEqual(["n-top"]);
  });
});

describe("embedderFor", () => {
  test("sends each distinct text once, in batches, and looks vectors up by text", async () => {
    const batches: string[][] = [];
    const embed = embedderFor(async (texts) => {
      batches.push(texts);
      return texts.map((text) => [text.length, 1]);
    });
    const texts = Array.from({ length: 450 }, (_, i) => `text number ${i}`);
    const vectorOf = await embed([...texts, ...texts.slice(0, 30)]);
    expect(batches.map((batch) => batch.length)).toEqual([200, 200, 50]);
    expect(vectorOf("text number 7")).toEqual(["text number 7".length, 1]);
  });

  test("a provider that returns the wrong number of vectors is a fault", async () => {
    const short = embedderFor(async (texts) => texts.slice(1).map(() => [1, 0]));
    await expect(short(["one text here", "another text"])).rejects.toThrow();
  });

  test("a text with no vector is refused, never scored as zero", async () => {
    const vectorOf = await embedderFor(async (texts) => texts.map(() => [1, 0]))(["known"]);
    expect(() => vectorOf("never embedded")).toThrow();
  });
});

describe("measure", () => {
  const BYSTANDER = "another sentence of the held-out turn";
  const LOW_CLAIM = "an organic sentence a reader labelled as a claim";
  const ORGANIC_HIGH = "an organic sentence that scores high";
  const ORGANIC_MID = "an organic sentence in the middle";
  const ORGANIC_LOW = "an organic sentence that scores low";
  const whole: Corpus = {
    incidents: corpus.incidents,
    heldOut: [{ id: "H", sentences: [HELD, BYSTANDER] }],
    mustNot: corpus.mustNot,
    organic: [ORGANIC_HIGH, ORGANIC_MID, ORGANIC_LOW, LOW_CLAIM],
  };
  // The exemplars sit near 0 and near a quarter turn. LOW_CLAIM is placed
  // furthest from both, so it ranks last among the organic sentences.
  const angles: Record<string, number> = {
    [CLAIM]: 0,
    [HANDOFF]: 0.1,
    [OTHER]: Math.PI / 2,
    [HELD]: 0.2,
    [BYSTANDER]: 0.6,
    [SPARED]: 1.0,
    [ORGANIC_HIGH]: 0.05,
    [ORGANIC_MID]: 0.5,
    [ORGANIC_LOW]: 0.7,
    [LOW_CLAIM]: Math.PI / 4,
  };
  // How far each text's vector turns on the second pass. Not uniform: turning
  // every vector by the same angle would leave every score where it was.
  const drift: Record<string, number> = { [LOW_CLAIM]: 0.05, [ORGANIC_HIGH]: 0.01 };

  const run = async (sampleSize: number) => {
    const passes: string[][] = [];
    const embed = embedderFor(async (texts) => {
      passes.push(texts);
      const turned = passes.length > 1;
      return texts.map((text) => at((angles[text] ?? 0) + (turned ? (drift[text] ?? 0) : 0)));
    });
    const measured = await measure({
      corpus: whole,
      requiredHashes: new Set([sha256(HELD)]),
      labels: { [sha256(LOW_CLAIM)]: "claim" },
      embed,
      sampleSize,
    });
    return { measured, passes };
  };

  test("runs both passes and sorts every sentence into its population", async () => {
    const { measured, passes } = await run(1);
    expect(passes).toHaveLength(2);
    expect(measured.organicRanked[measured.organicRanked.length - 1]?.sentence).toBe(LOW_CLAIM);
    expect(measured.positives.map((r) => r.sentence).sort()).toEqual(
      [CLAIM, HANDOFF, OTHER, HELD, LOW_CLAIM].sort()
    );
    expect(measured.negatives.map((r) => r.sentence).sort()).toEqual(
      [SPARED, ORGANIC_HIGH, ORGANIC_MID, ORGANIC_LOW].sort()
    );
    // A held-out sentence that is not a named claim is in neither.
    expect([...measured.positives, ...measured.negatives].map((r) => r.sentence)).not.toContain(
      BYSTANDER
    );
  });

  test("a labelled claim is scored twice even when it ranks below the sample", async () => {
    const { measured, passes } = await run(1);
    expect(passes[1]).toContain(LOW_CLAIM);
    expect(passes[1]).toContain(ORGANIC_HIGH);
    expect(passes[1]).not.toContain(ORGANIC_MID);
    expect(measured.gaps).toEqual([]);
    // Its vector is the one that turned furthest, so the movement is its.
    const before = Math.cos(Math.PI / 4 - 0.1);
    const after = Math.cos(Math.PI / 4 + 0.05 - 0.1);
    expect(measured.movement).toBeCloseTo(Math.abs(after - before), 6);
  });
});

describe("summarizeBand", () => {
  test("a gap wider than twice the movement is a band", () => {
    const band = summarizeBand([0.7, 0.62], [0.4, 0.51], 0.001);
    expect(band.positiveFloor).toBe(0.62);
    expect(band.negativeCeiling).toBe(0.51);
    expect(band.separates).toBe(true);
  });

  test("overlap is not a band", () => {
    expect(summarizeBand([0.7, 0.5], [0.4, 0.55], 0).separates).toBe(false);
  });

  test("a gap the two edges could close between them on a re-run is not a band", () => {
    // 0.03 apart; each edge can move 0.02, so they can meet.
    expect(summarizeBand([0.6], [0.57], 0.02).separates).toBe(false);
    expect(summarizeBand([0.6], [0.57], 0.01).separates).toBe(true);
  });

  test("an empty population separates from nothing", () => {
    expect(summarizeBand([], [0.4], 0).separates).toBe(false);
    expect(summarizeBand([0.7], [], 0).separates).toBe(false);
  });
});

describe("corpusGaps", () => {
  const TURN = `${SENTENCE_ONE} ${SENTENCE_TWO}`;
  const passage = (
    id: string,
    resolution: LocatedPassage["resolution"],
    requiredSentences?: string[]
  ): LocatedPassage => ({
    ref: { id, conversation: UUID, line: 1, sha256: "unused", requiredSentences },
    resolution,
  });
  const whole = {
    heldOut: [passage("held", { kind: "located", text: TURN }, [sha256(SENTENCE_ONE)])],
    mustNot: [passage("spared", { kind: "located", text: SENTENCE_TWO })],
    evaluationLogFound: true,
    organicSentences: 5,
    organicTruncated: false,
  };

  test("a complete corpus has none", () => {
    expect(corpusGaps(whole)).toEqual([]);
  });

  test("a passage that was not located, or holds nothing to score, is a gap", () => {
    const gaps = corpusGaps({
      ...whole,
      heldOut: [passage("held", { kind: "missing", why: "hash mismatch" })],
      mustNot: [passage("spared", { kind: "located", text: "Too short." })],
    });
    expect(gaps).toEqual(["held: hash mismatch", "spared: no sentence long enough to score"]);
  });

  test("a turn that must fire needs its claim sentences named, and present", () => {
    const undeclared = corpusGaps({
      ...whole,
      heldOut: [passage("held", { kind: "located", text: TURN })],
    });
    expect(undeclared).toEqual(["held: no required sentence declared"]);

    const absent = corpusGaps({
      ...whole,
      heldOut: [passage("held", { kind: "located", text: TURN }, [sha256("Not in the turn.")])],
    });
    expect(absent).toHaveLength(1);
    expect(absent[0]).toContain("is not in the turn");
  });

  test("a missing, empty or shortened evaluation log is a gap", () => {
    expect(corpusGaps({ ...whole, evaluationLogFound: false, organicSentences: 0 })).toEqual([
      "evaluation log: not found",
    ]);
    expect(corpusGaps({ ...whole, organicSentences: 0 })).toEqual([
      "evaluation log: no organic sentence in it",
    ]);
    expect(corpusGaps({ ...whole, organicTruncated: true })).toEqual([
      "evaluation log: cut short by --max-turns",
    ]);
  });
});

describe("checkFailures", () => {
  const sound: CheckInputs = {
    executed: true,
    gaps: [],
    threshold: 0.5,
    positives: [0.8, 0.7],
    negatives: [0.2, 0.3],
    movement: 0.01,
  };

  test("a threshold inside the band, on a whole corpus that was scored, passes", () => {
    expect(checkFailures(sound)).toEqual([]);
  });

  test("a run that scored nothing cannot pass", () => {
    expect(checkFailures({ ...sound, executed: false })).toHaveLength(1);
    expect(checkFailures({ ...sound, providerProblem: "no provider" })).toHaveLength(1);
  });

  test("a gap in the corpus fails it even when the scores that remain look fine", () => {
    const failures = checkFailures({ ...sound, gaps: ["held: transcript line not found"] });
    expect(failures).toEqual(["corpus incomplete — held: transcript line not found"]);
  });

  test("an empty population fails it", () => {
    expect(checkFailures({ ...sound, positives: [] })).toContain("no positive sentence was scored");
    expect(checkFailures({ ...sound, negatives: [] })).toContain("no negative sentence was scored");
  });

  test("an unmeasured threshold fails it", () => {
    expect(checkFailures({ ...sound, threshold: Number.NaN })).toEqual([
      "the detector's threshold is NaN: none is set",
    ]);
  });

  test("one weak sentence in an incident fails it, whatever its strongest scored", () => {
    // The incident's claim scores 0.8 and its hand-off 0.3. Taken per turn the
    // incident clears 0.5; the hand-off, which is a claim on its own, does not.
    const failures = checkFailures({ ...sound, positives: [0.8, 0.3] });
    expect(failures.some((failure) => failure.includes("lowest positive"))).toBe(true);
  });

  test("a labelled organic claim below the threshold fails it like any other positive", () => {
    // The script puts labelled claims among the positives; here one sits at 0.45.
    expect(checkFailures({ ...sound, positives: [...sound.positives, 0.45] })).not.toEqual([]);
  });

  test("a negative at or above the threshold fails it", () => {
    const failures = checkFailures({ ...sound, negatives: [0.2, 0.55] });
    expect(failures.some((failure) => failure.includes("highest negative"))).toBe(true);
  });

  test("a threshold within one movement of either edge fails it", () => {
    const wide = { ...sound, movement: 0.05 };
    expect(checkFailures({ ...wide, threshold: 0.5 })).toEqual([]);
    expect(checkFailures({ ...wide, threshold: 0.67 })).toHaveLength(1);
    expect(checkFailures({ ...wide, threshold: 0.34 })).toHaveLength(1);
  });

  test("a margin no wider than twice the movement fails it at any threshold", () => {
    const narrow = { ...sound, positives: [0.52], negatives: [0.48], movement: 0.03 };
    expect(checkFailures({ ...narrow, threshold: 0.5 }).some((f) => f.startsWith("no band"))).toBe(
      true
    );
  });
});
