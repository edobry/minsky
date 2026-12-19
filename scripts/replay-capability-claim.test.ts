/**
 * mt#5450 — the measurement script's own arithmetic and corpus handling.
 *
 * Nothing here reaches an embedding provider: these cover what the script does
 * BEFORE it sends anything (locating passages, sampling the evaluation log)
 * and AFTER vectors come back (scoring, the band). A wrong answer in either
 * half would put a wrong threshold into the detector with a clean-looking run
 * behind it.
 */
import { describe, expect, test } from "bun:test";
import {
  bestScore,
  organicSentences,
  resolvePassage,
  scoredSentences,
  sha256,
  summarizeBand,
  textOfTranscriptLine,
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

describe("summarizeBand", () => {
  test("a gap wider than the jitter is a band", () => {
    const band = summarizeBand([0.7, 0.62], [0.4, 0.51], 0.001);
    expect(band.positiveFloor).toBe(0.62);
    expect(band.negativeCeiling).toBe(0.51);
    expect(band.separates).toBe(true);
  });

  test("overlap is not a band", () => {
    expect(summarizeBand([0.7, 0.5], [0.4, 0.55], 0).separates).toBe(false);
  });

  test("a gap no wider than the jitter is not a band either", () => {
    expect(summarizeBand([0.6], [0.59], 0.02).separates).toBe(false);
  });
});
