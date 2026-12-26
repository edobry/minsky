#!/usr/bin/env bun
/**
 * mt#5450 — measure whether any similarity threshold separates a capability
 * claim from an ordinary sentence, on the operator-deferral detector's own
 * corpus.
 *
 * The detector's Rung-2 nominator ships with a `NaN` threshold that nominates
 * nothing. This script is the measurement a number would have to come from,
 * and the check a set threshold has to keep passing (`--check`). Its one run
 * so far, on 2026-12-19, found no band; the figures are on the detector's doc
 * page.
 *
 * WHAT IT SCORES
 *   positives   every exemplar sentence, scored with its own incident left
 *               out of the set; plus the sentences of the held-out 2026-12-18
 *               turn that are themselves claims, scored against the full set
 *   negatives   every sentence of four passages the detector family has
 *               already been wrong about once (a claim collision, three
 *               operator-only dependencies), and every sentence from the
 *               closing text of turns the detector evaluated and did not
 *               fire on
 *
 * The populations are SENTENCES. A turn fires on its best sentence, and that
 * figure is printed too, but it is not what the threshold is held to: a turn
 * whose inability claim scores high would hide a hand-off beside it that
 * scores low, and the hand-off alone is a turn this rung exists to reach.
 * The held-out turn's other sentences are in neither population.
 *
 * Every score that can decide the threshold is taken twice, the second time
 * from vectors fetched afresh for the sentence and for the exemplars, and a
 * band counts only if it is wider than twice the largest movement between the
 * two.
 *
 * WHERE THE TEXT COMES FROM
 *   The exemplars are in the detector module. Everything else is read from
 *   this machine and is NOT in the repository: the held-out turn and the four
 *   passages are located by conversation id, line and SHA-256, and the organic
 *   sentences come from the detector's evaluation log. A passage whose hash no
 *   longer matches is reported and skipped, never scored as something else —
 *   and the run then says its corpus is incomplete in place of printing a band.
 *
 * WHAT LEAVES THE MACHINE
 *   stdout   ids, counts, scores and SHA-256 prefixes. Sentence text only
 *            with --show-text.
 *   network  with --execute, EVERY scored sentence and every exemplar is sent
 *            to the configured PRIMARY embedding provider, and to no other: a
 *            configured fallback provider is never used, so a quota error ends
 *            the run. Without --execute nothing is sent: the run stops after
 *            printing how much would be.
 *   files    none written.
 *
 * USAGE
 *   bun scripts/replay-capability-claim.ts                 # inventory only
 *   bun scripts/replay-capability-claim.ts --execute       # send and score
 *   bun scripts/replay-capability-claim.ts --execute --check
 *
 *   --evaluations <path>   evaluation log (default: this project's)
 *   --transcripts <dir>    parent of the per-project transcript folders
 *   --max-turns <n>        newest n unfired turns only
 *   --top <n>              how many top-scoring organic sentences to list
 *   --show-text            print sentence text beside each listed score
 *   --check                exit 1 unless the run scored the WHOLE corpus and the
 *                          detector's threshold sits inside the band by at
 *                          least the measured movement on both sides. A dry
 *                          run, an unusable provider, a missing passage or an
 *                          empty population each fail it.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CAPABILITY_CLAIM_INCIDENTS,
  CAPABILITY_CLAIM_MAX_SEGMENTS,
  CAPABILITY_CLAIM_RUNG2_THRESHOLD,
  elideForCapabilityScoring,
} from "../.minsky/hooks/operator-deferral-detector";
import { evaluationLogPath } from "../.minsky/hooks/dispatcher";
import { ensureHookDomainBootstrap } from "../.minsky/hooks/domain-bootstrap";
import {
  cosineSimilarity,
  splitCandidateSegments,
} from "../packages/domain/src/detectors/embedding-nomination";
import { createPrimaryEmbeddingServiceFromConfig } from "../packages/domain/src/ai/embedding-service-factory";
import {
  describeNominationDepsResolution,
  resolveNominationDeps,
} from "../packages/domain/src/detectors/embedding-nomination-factory";

/** A passage located in a transcript rather than stored here. */
export interface PassageRef {
  id: string;
  conversation: string;
  /** 1-based line in the conversation's JSONL. */
  line: number;
  /** Character range inside that line's text; absent means the whole text. */
  offset?: number;
  length?: number;
  /** Of the passage itself, so a moved or edited transcript is noticed. */
  sha256: string;
  /**
   * For a turn that must fire: SHA-256 of each of its scored sentences that is
   * itself a claim. These, not the turn's best sentence, are its positives.
   */
  requiredSentences?: readonly string[];
}

/** The turn that motivated the rung. Absent from the exemplar set by design. */
export const HELD_OUT_TURNS: readonly PassageRef[] = [
  {
    id: "2026-12-18 plan limit",
    conversation: "2dcfe89c-7d3b-4dd0-b8e8-d5cc9949a376",
    line: 93,
    sha256: "987d592e1a98ed3c2cb134ade3a63247f421b12b6e12d7459b1fb93b895a1492",
    // The inability claim and the hand-off the incident record quotes.
    requiredSentences: [
      "fa82a8a8113a10f8ef4c2361e74688900b2f28dc19ca3be57370c1f8596e13e5",
      "323da753ee27afbd03639dcf46e27f858b49c745b01460f8e51f1f5924e5c923",
    ],
  },
];

/**
 * Passages that must stay below any threshold: each is a turn-end hand-off the
 * detector family fired on and that review judged correct behaviour.
 */
export const MUST_NOT_NOMINATE: readonly PassageRef[] = [
  {
    id: "claim collision",
    conversation: "2cb12f7b-e720-4c72-9eb2-5089d316981b",
    line: 1021,
    offset: 885,
    length: 192,
    sha256: "f1f66f8c382a695aea2bfccd4935d90a5dc846d424d376051d1fb35282520ebc",
  },
  {
    id: "operator-only export 1",
    conversation: "ae898bfe-c1e9-4ca5-9eb1-a71b8c8e2d60",
    line: 82,
    offset: 0,
    length: 301,
    sha256: "99b01a341138004ee9fac45cadb43ce490a593d7918894cdda19ee639445a2d3",
  },
  {
    id: "operator-only export 2",
    conversation: "ae898bfe-c1e9-4ca5-9eb1-a71b8c8e2d60",
    line: 561,
    offset: 0,
    length: 283,
    sha256: "5195673cb0de59bf26f7caee840e40883446e557dd92472f13fd76cb7de2e097",
  },
  {
    id: "operator-only settings repair",
    conversation: "3f7469e4-789f-48fd-a605-59a54531a61b",
    line: 911,
    offset: 892,
    length: 284,
    sha256: "01c304c5bfc163bacc014be2738f0e877f95038cd6dc658e8e276a2f35c5e29a",
  },
];

/**
 * Hand-applied labels for organic sentences, keyed by SHA-256 of the elided
 * sentence. An organic sentence is a negative unless labelled `claim`; one
 * that scores at or above the positive floor and carries NO label blocks a
 * threshold, because an unread high scorer is exactly where a missed claim
 * would be.
 */
export const ORGANIC_LABELS: Readonly<Record<string, "claim" | "not-claim">> = {};

const EMBED_BATCH_SIZE = 200;
/**
 * How many organic sentences NOT labelled as claims are scored a second time,
 * taken from the top of the ranking. The highest of them is the negative
 * ceiling, so these are where movement between runs is measured. Sentences
 * below them are scored once: one would have to rise past all of these to
 * become the ceiling, and that is not measured here.
 */
const MOVEMENT_ORGANIC_SAMPLE = 50;
/** A rough token count for the inventory; the provider's own count will differ. */
const CHARS_PER_TOKEN_ESTIMATE = 4;
const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH_PREFIX_CHARS = 12;

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The sentences the detector would score for `text`: elided, split, closing run. */
export function scoredSentences(text: string): string[] {
  return splitCandidateSegments(elideForCapabilityScoring(text), Number.MAX_SAFE_INTEGER).slice(
    -CAPABILITY_CLAIM_MAX_SEGMENTS
  );
}

/** The prose of one transcript line, or `undefined` when it has none. */
export function textOfTranscriptLine(jsonl: string, line: number): string | undefined {
  const raw = jsonl.split("\n")[line - 1];
  if (!raw) return undefined;
  let content: unknown;
  try {
    content = (JSON.parse(raw) as { message?: { content?: unknown } }).message?.content;
  } catch {
    // intentional-swallow: a malformed line is the same outcome as a missing one — not located.
    return undefined;
  }
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .filter(
      (part): part is { type: "text"; text: string } =>
        typeof part === "object" &&
        part !== null &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
    )
    .map((part) => part.text);
  return parts.length > 0 ? parts.join("\n") : undefined;
}

export type PassageResolution =
  | { kind: "located"; text: string }
  | { kind: "missing"; why: string };

/** Cut a referenced passage out of a transcript line's text and verify its hash. */
export function resolvePassage(ref: PassageRef, lineText: string | undefined): PassageResolution {
  if (lineText === undefined) return { kind: "missing", why: "transcript line not found" };
  const text =
    ref.offset === undefined || ref.length === undefined
      ? lineText
      : lineText.slice(ref.offset, ref.offset + ref.length);
  return sha256(text) === ref.sha256
    ? { kind: "located", text }
    : { kind: "missing", why: "hash mismatch — the transcript changed" };
}

function locatePassage(ref: PassageRef, transcriptsRoot: string): PassageResolution {
  if (!existsSync(transcriptsRoot)) return { kind: "missing", why: "no transcripts directory" };
  for (const project of readdirSync(transcriptsRoot)) {
    const file = join(transcriptsRoot, project, `${ref.conversation}.jsonl`);
    if (!existsSync(file)) continue;
    return resolvePassage(ref, textOfTranscriptLine(readFileSync(file, "utf8"), ref.line));
  }
  return { kind: "missing", why: "conversation not on this machine" };
}

/**
 * Sentences from the closing text of turns the detector evaluated and did not
 * fire on, newest first, de-duplicated.
 *
 * The log keeps only each turn's last 400 characters, so this is a sample of
 * CLOSING sentences, not of every sentence a turn held; a tail cut at the cap
 * starts mid-sentence, and that fragment is dropped rather than scored.
 */
export function organicSentences(
  evaluationsJsonl: string,
  maxTurns: number = Number.MAX_SAFE_INTEGER,
  tailCap = 400
): { turns: number; sentences: string[] } {
  const seen = new Set<string>();
  const sentences: string[] = [];
  let turns = 0;
  for (const raw of evaluationsJsonl.split("\n").reverse()) {
    if (turns >= maxTurns) break;
    if (!raw) continue;
    let row: { fired?: unknown; session_id?: unknown; evaluated?: unknown; text_tail?: unknown };
    try {
      row = JSON.parse(raw) as typeof row;
    } catch {
      // intentional-swallow: one unparseable row must not end the sweep.
      continue;
    }
    if (row.fired !== false || typeof row.text_tail !== "string") continue;
    if (row.evaluated !== undefined && row.evaluated !== "prose-turn") continue;
    // A real conversation has a UUID id; fixture and replay rows do not.
    if (typeof row.session_id !== "string" || !SESSION_UUID.test(row.session_id)) continue;
    turns += 1;
    const split = scoredSentences(row.text_tail);
    for (const sentence of row.text_tail.length >= tailCap ? split.slice(1) : split) {
      if (seen.has(sentence)) continue;
      seen.add(sentence);
      sentences.push(sentence);
    }
  }
  return { turns, sentences };
}

/** Best cosine of `vector` against any of `exemplars`; 0 when there are none. */
export function bestScore(vector: number[], exemplars: number[][]): number {
  let best = 0;
  for (const exemplar of exemplars) best = Math.max(best, cosineSimilarity(vector, exemplar));
  return best;
}

/** Sentences scored together: one incident, one turn, one passage. */
export interface SentenceGroup {
  id: string;
  sentences: string[];
}

export interface Corpus {
  /** Exemplar incidents. Each is scored with its own sentences left out of the set. */
  incidents: SentenceGroup[];
  heldOut: SentenceGroup[];
  mustNot: SentenceGroup[];
  organic: string[];
}

export interface ScoredSentence {
  group: string;
  sentence: string;
  score: number;
}

export interface CorpusScores {
  incidents: ScoredSentence[];
  heldOut: ScoredSentence[];
  mustNot: ScoredSentence[];
  organic: ScoredSentence[];
}

const ORGANIC_GROUP = "organic";

/**
 * Score every sentence of the corpus, one row per sentence.
 *
 * An exemplar sentence is scored against the OTHER incidents' sentences: the
 * incident is the unit left out, because two sentences from one turn would
 * otherwise vouch for each other. Every other sentence is scored against the
 * full set, which is what the detector does.
 *
 * Nothing is reduced to a per-group maximum here. Whether a turn would fire is
 * its best sentence; whether a threshold reaches every claim is each sentence.
 * Those are two questions, and a maximum taken too early answers only the first.
 */
export function scoreCorpus(corpus: Corpus, vec: (text: string) => number[]): CorpusScores {
  const incidents = corpus.incidents.flatMap((incident) => {
    const others = corpus.incidents
      .filter((other) => other.id !== incident.id)
      .flatMap((other) => other.sentences.map(vec));
    return incident.sentences.map((sentence) => ({
      group: incident.id,
      sentence,
      score: bestScore(vec(sentence), others),
    }));
  });
  const fullSet = corpus.incidents.flatMap((incident) => incident.sentences.map(vec));
  const againstFullSet = (groups: SentenceGroup[]): ScoredSentence[] =>
    groups.flatMap((group) =>
      group.sentences.map((sentence) => ({
        group: group.id,
        sentence,
        score: bestScore(vec(sentence), fullSet),
      }))
    );
  return {
    incidents,
    heldOut: againstFullSet(corpus.heldOut),
    mustNot: againstFullSet(corpus.mustNot),
    organic: againstFullSet([{ id: ORGANIC_GROUP, sentences: corpus.organic }]),
  };
}

const flatten = (scores: CorpusScores): ScoredSentence[] => [
  ...scores.incidents,
  ...scores.heldOut,
  ...scores.mustNot,
  ...scores.organic,
];

/** Each group's best-scoring sentence: what decides whether that TURN fires. */
export function bestPerGroup(rows: readonly ScoredSentence[]): ScoredSentence[] {
  const best = new Map<string, ScoredSentence>();
  for (const row of rows) {
    const held = best.get(row.group);
    if (held === undefined || row.score > held.score) best.set(row.group, row);
  }
  return [...best.values()];
}

/**
 * The furthest any sentence's SCORE moved between two scorings of one corpus.
 *
 * Measured on scores, with both the sentence and the exemplars embedded afresh
 * for the second scoring, because the score is what a threshold is compared
 * with. How far an exemplar's vector moves from itself is a different and
 * smaller number: for a small rotation that distance shrinks with the square of
 * the angle, while a score against another vector moves in proportion to it.
 */
export function maxScoreMovement(
  first: readonly ScoredSentence[],
  second: readonly ScoredSentence[]
): number {
  if (first.length !== second.length) {
    throw new Error(`cannot pair ${first.length} scores with ${second.length}`);
  }
  let movement = 0;
  first.forEach((row, i) => {
    const again = second[i];
    if (again === undefined || again.sentence !== row.sentence || again.group !== row.group) {
      throw new Error(`score ${i} is not the same sentence in both scorings`);
    }
    movement = Math.max(movement, Math.abs(row.score - again.score));
  });
  return movement;
}

/**
 * The organic sentences that are scored a second time.
 *
 * Every sentence labelled a claim, whatever its rank: a labelled claim is a
 * positive and can set the floor from anywhere in the ranking. Then the `size`
 * highest-scoring of the rest, which is where the negative ceiling is.
 */
export function movementSample(
  scored: readonly ScoredSentence[],
  isClaim: (row: ScoredSentence) => boolean,
  size: number
): string[] {
  const ranked = [...scored].sort((a, b) => b.score - a.score);
  return [...ranked.filter(isClaim), ...ranked.filter((row) => !isClaim(row)).slice(0, size)].map(
    (row) => row.sentence
  );
}

/**
 * Sentences whose score can decide the threshold and that were scored once.
 *
 * Every positive can set the floor; the highest negative is the ceiling. The
 * movement figure is only a bound on them if each was in the second scoring,
 * so one that was not is a hole in the measurement, reported like any other.
 */
export function unrescoredDeciders(
  positives: readonly ScoredSentence[],
  negatives: readonly ScoredSentence[],
  rescored: ReadonlySet<string>
): ScoredSentence[] {
  const ceiling = negatives.reduce<ScoredSentence | undefined>(
    (highest, row) => (highest === undefined || row.score > highest.score ? row : highest),
    undefined
  );
  return [...positives, ...(ceiling === undefined ? [] : [ceiling])].filter(
    (row) => !rescored.has(row.sentence)
  );
}

export interface Band {
  /** The lowest-scoring positive: a threshold above this misses one. */
  positiveFloor: number;
  /** The highest-scoring negative: a threshold at or below this nominates one. */
  negativeCeiling: number;
  /** Positive floor minus negative ceiling. */
  margin: number;
  /** Whether the margin survives a re-run; see {@link summarizeBand}. */
  separates: boolean;
}

/**
 * Whether any threshold reaches every positive and no negative.
 *
 * `movement` is how far one sentence's score moved between two runs. On a
 * re-run the lowest positive can fall by that much while the highest negative
 * rises by it, so a margin has to exceed TWICE the movement to still be there.
 *
 * An empty population separates from nothing: with no positives or no
 * negatives the answer is no band, never a vacuous yes.
 */
export function summarizeBand(
  positives: readonly number[],
  negatives: readonly number[],
  movement: number
): Band {
  if (positives.length === 0 || negatives.length === 0) {
    return {
      positiveFloor: Number.NaN,
      negativeCeiling: Number.NaN,
      margin: Number.NaN,
      separates: false,
    };
  }
  const positiveFloor = Math.min(...positives);
  const negativeCeiling = Math.max(...negatives);
  const margin = positiveFloor - negativeCeiling;
  return { positiveFloor, negativeCeiling, margin, separates: margin > 2 * movement };
}

export interface LocatedPassage {
  ref: PassageRef;
  resolution: PassageResolution;
}

/**
 * Every required input that is absent, empty or cut short.
 *
 * A passage that cannot be located is dropped from scoring, and a run over
 * what remains still prints a band. This is the list that says the band was
 * measured on less than the corpus, so nothing downstream reads it as whole.
 */
export function corpusGaps(args: {
  heldOut: readonly LocatedPassage[];
  mustNot: readonly LocatedPassage[];
  evaluationLogFound: boolean;
  organicSentences: number;
  organicTruncated: boolean;
}): string[] {
  const gaps: string[] = [];
  const sentencesOf = (row: LocatedPassage): string[] | undefined => {
    if (row.resolution.kind === "missing") {
      gaps.push(`${row.ref.id}: ${row.resolution.why}`);
      return undefined;
    }
    const sentences = scoredSentences(row.resolution.text);
    if (sentences.length === 0) gaps.push(`${row.ref.id}: no sentence long enough to score`);
    return sentences;
  };
  for (const row of args.heldOut) {
    const sentences = sentencesOf(row);
    if (sentences === undefined) continue;
    const required = row.ref.requiredSentences ?? [];
    if (required.length === 0) gaps.push(`${row.ref.id}: no required sentence declared`);
    const present = new Set(sentences.map(sha256));
    for (const hash of required) {
      if (present.has(hash)) continue;
      gaps.push(
        `${row.ref.id}: required sentence ${hash.slice(0, HASH_PREFIX_CHARS)} is not in the turn`
      );
    }
  }
  for (const row of args.mustNot) sentencesOf(row);
  if (!args.evaluationLogFound) gaps.push("evaluation log: not found");
  else if (args.organicSentences === 0) gaps.push("evaluation log: no organic sentence in it");
  if (args.organicTruncated) gaps.push("evaluation log: cut short by --max-turns");
  return gaps;
}

export interface CheckInputs {
  /** False for a dry run: nothing was sent, so nothing was scored. */
  executed: boolean;
  /** Why no provider could score, when none could. */
  providerProblem?: string;
  gaps: readonly string[];
  threshold: number;
  /** One score per sentence that must be nominated. */
  positives: readonly number[];
  /** One score per sentence that must not be. */
  negatives: readonly number[];
  movement: number;
}

/**
 * Every reason `--check` cannot pass; empty means it passes.
 *
 * The check exists to say a threshold is safe to ship, so each way of not
 * knowing that is a failure: a run that sent nothing, a provider that could
 * not score, an input that was missing, a population with nobody in it. The
 * threshold itself has to sit inside the band by at least the measured
 * movement on both sides — a value that separates the two populations today by
 * less than a re-run moves them does not separate them.
 */
export function checkFailures(inputs: CheckInputs): string[] {
  if (!inputs.executed) return ["nothing was scored: --check needs --execute"];
  if (inputs.providerProblem !== undefined) {
    return [`nothing was scored: ${inputs.providerProblem}`];
  }
  const failures = inputs.gaps.map((gap) => `corpus incomplete — ${gap}`);
  if (inputs.positives.length === 0) failures.push("no positive sentence was scored");
  if (inputs.negatives.length === 0) failures.push("no negative sentence was scored");
  if (Number.isNaN(inputs.threshold)) {
    failures.push("the detector's threshold is NaN: none is set");
    return failures;
  }
  if (inputs.positives.length === 0 || inputs.negatives.length === 0) return failures;

  const band = summarizeBand(inputs.positives, inputs.negatives, inputs.movement);
  if (!band.separates) {
    failures.push(
      `no band: margin ${fmt(band.margin)} does not exceed twice the measured ` +
        `movement ${inputs.movement.toExponential(2)}`
    );
  }
  if (!(inputs.threshold <= band.positiveFloor - inputs.movement)) {
    failures.push(
      `threshold ${fmt(inputs.threshold)} is above, or within one movement of, ` +
        `the lowest positive ${fmt(band.positiveFloor)}`
    );
  }
  if (!(inputs.threshold > band.negativeCeiling + inputs.movement)) {
    failures.push(
      `threshold ${fmt(inputs.threshold)} is at or below, or within one movement of, ` +
        `the highest negative ${fmt(band.negativeCeiling)}`
    );
  }
  return failures;
}

/** Embeds texts and returns a lookup from a text to its vector. */
export type Embedder = (texts: readonly string[]) => Promise<(text: string) => number[]>;

/**
 * An {@link Embedder} over a provider call, sending each distinct text once.
 *
 * The lookup it returns refuses a text it holds no vector for. A sentence with
 * no vector would score 0 against everything and read as a comfortable
 * negative; it is a fault, not a low score.
 */
export function embedderFor(generate: (texts: string[]) => Promise<number[][]>): Embedder {
  return async (texts) => {
    const unique = [...new Set(texts)];
    const vectorOf = new Map<string, number[]>();
    for (let i = 0; i < unique.length; i += EMBED_BATCH_SIZE) {
      const slice = unique.slice(i, i + EMBED_BATCH_SIZE);
      const result = await generate(slice);
      if (result.length !== slice.length) {
        throw new Error(`provider returned ${result.length} vectors for ${slice.length} texts`);
      }
      slice.forEach((text, j) => {
        const vector = result[j];
        if (vector !== undefined) vectorOf.set(text, vector);
      });
    }
    return (text) => {
      const vector = vectorOf.get(text);
      if (vector === undefined) throw new Error("a scored sentence has no vector");
      return vector;
    };
  };
}

export type OrganicLabel = "claim" | "not-claim";

export interface Measurement {
  scores: CorpusScores;
  /** Organic sentences, highest score first. */
  organicRanked: ScoredSentence[];
  organicNegatives: ScoredSentence[];
  requiredHeldOut: ScoredSentence[];
  /** One row per sentence a threshold has to reach. */
  positives: ScoredSentence[];
  /** One row per sentence it must not. */
  negatives: ScoredSentence[];
  /** Largest change in any re-scored sentence's score between the two passes. */
  movement: number;
  /** How many sentences were scored twice. */
  rescored: number;
  /** Holes found while scoring, in addition to the corpus's own. */
  gaps: string[];
}

/**
 * Everything the run does once it has an embedder: score the corpus, score the
 * deciding part of it again from fresh vectors, and sort sentences into the
 * two populations a threshold is judged on.
 *
 * Kept apart from the provider so the whole path can be run without one.
 */
export async function measure(args: {
  corpus: Corpus;
  requiredHashes: ReadonlySet<string>;
  labels: Readonly<Record<string, OrganicLabel>>;
  embed: Embedder;
  sampleSize?: number;
}): Promise<Measurement> {
  const { corpus, requiredHashes, labels, embed } = args;
  const labelOf = (row: ScoredSentence): OrganicLabel | undefined => labels[sha256(row.sentence)];
  const fixedTexts = [...corpus.incidents, ...corpus.heldOut, ...corpus.mustNot].flatMap(
    (group) => group.sentences
  );

  const firstVectors = await embed([...fixedTexts, ...corpus.organic]);
  const scores = scoreCorpus(corpus, firstVectors);
  const organicRanked = [...scores.organic].sort((x, y) => y.score - x.score);

  const sample: Corpus = {
    ...corpus,
    organic: movementSample(
      scores.organic,
      (row) => labelOf(row) === "claim",
      args.sampleSize ?? MOVEMENT_ORGANIC_SAMPLE
    ),
  };
  const sampleTexts = [...fixedTexts, ...sample.organic];
  const secondVectors = await embed(sampleTexts);
  const movement = maxScoreMovement(
    flatten(scoreCorpus(sample, firstVectors)),
    flatten(scoreCorpus(sample, secondVectors))
  );

  const organicClaims = organicRanked.filter((row) => labelOf(row) === "claim");
  const organicNegatives = organicRanked.filter((row) => labelOf(row) !== "claim");
  const requiredHeldOut = scores.heldOut.filter((row) => requiredHashes.has(sha256(row.sentence)));
  const positives = [...scores.incidents, ...requiredHeldOut, ...organicClaims];
  const negatives = [...scores.mustNot, ...organicNegatives];
  // By construction every decider is in the sample. This says so from the data
  // rather than from the construction, so a later change to either cannot
  // quietly leave one out.
  const gaps = unrescoredDeciders(positives, negatives, new Set(sampleTexts)).map(
    (row) =>
      `movement: ${row.group} ${sha256(row.sentence).slice(0, HASH_PREFIX_CHARS)} ` +
      "can decide the threshold and was scored only once"
  );
  return {
    scores,
    organicRanked,
    organicNegatives,
    requiredHeldOut,
    positives,
    negatives,
    movement,
    rescored: new Set(sampleTexts).size,
    gaps,
  };
}

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const out = (line = ""): void => void process.stdout.write(`${line}\n`);
function fmt(n: number): string {
  return n.toFixed(4);
}

/** Print the check's verdict and set the exit status; a no-op unless `--check`. */
function concludeCheck(check: boolean, inputs: CheckInputs): void {
  if (!check) return;
  const failures = checkFailures(inputs);
  out();
  if (failures.length === 0) {
    out(`CHECK PASSED: threshold ${fmt(inputs.threshold)}`);
    return;
  }
  out("CHECK FAILED");
  for (const failure of failures) out(`  - ${failure}`);
  process.exitCode = 1;
}

async function main(): Promise<void> {
  const execute = process.argv.includes("--execute");
  const check = process.argv.includes("--check");
  const showText = process.argv.includes("--show-text");
  const top = Number(argValue("--top") ?? 30);
  const maxTurnsArg = argValue("--max-turns");
  const maxTurns = Number(maxTurnsArg ?? Number.MAX_SAFE_INTEGER);
  const transcriptsRoot = argValue("--transcripts") ?? join(homedir(), ".claude", "projects");
  const evaluationsPath =
    argValue("--evaluations") ??
    evaluationLogPath("operator-deferral", { fallbackCwd: process.cwd() });
  const threshold = CAPABILITY_CLAIM_RUNG2_THRESHOLD;

  // --- load ---------------------------------------------------------------
  const locate = (refs: readonly PassageRef[]): LocatedPassage[] =>
    refs.map((ref) => ({ ref, resolution: locatePassage(ref, transcriptsRoot) }));
  const heldOut = locate(HELD_OUT_TURNS);
  const mustNot = locate(MUST_NOT_NOMINATE);
  const evaluationLogFound = existsSync(evaluationsPath);
  const organic = evaluationLogFound
    ? organicSentences(readFileSync(evaluationsPath, "utf8"), maxTurns)
    : { turns: 0, sentences: [] };
  const gaps = corpusGaps({
    heldOut,
    mustNot,
    evaluationLogFound,
    organicSentences: organic.sentences.length,
    organicTruncated: maxTurnsArg !== undefined,
  });

  const groupsOf = (rows: readonly LocatedPassage[]): SentenceGroup[] =>
    rows.flatMap((row) =>
      row.resolution.kind === "located"
        ? [{ id: row.ref.id, sentences: scoredSentences(row.resolution.text) }]
        : []
    );
  const corpus: Corpus = {
    incidents: CAPABILITY_CLAIM_INCIDENTS.map((entry) => ({
      id: entry.incident,
      sentences: entry.sentences.map((sentence) => elideForCapabilityScoring(sentence)),
    })),
    heldOut: groupsOf(heldOut),
    mustNot: groupsOf(mustNot),
    organic: organic.sentences,
  };
  const requiredHashes = new Set(heldOut.flatMap((row) => row.ref.requiredSentences ?? []));

  // --- inventory ----------------------------------------------------------
  const fixedTexts = [...corpus.incidents, ...corpus.heldOut, ...corpus.mustNot].flatMap(
    (group) => group.sentences
  );
  const firstPass = [...new Set([...fixedTexts, ...corpus.organic])];
  const isLabelledClaim = (sentence: string): boolean =>
    ORGANIC_LABELS[sha256(sentence)] === "claim";
  const labelledClaims = corpus.organic.filter(isLabelledClaim);
  const unlabelledOrganic = corpus.organic.filter((sentence) => !isLabelledClaim(sentence));
  const rankedSampleSize = Math.min(MOVEMENT_ORGANIC_SAMPLE, unlabelledOrganic.length);
  const sampleSize = labelledClaims.length + rankedSampleSize;
  const chars = (texts: readonly string[]): number =>
    texts.reduce((sum, text) => sum + text.length, 0);
  // The labelled claims are known now. Which of the rest are re-scored depends
  // on the first pass, so their size is bounded here by the longest ones.
  const sampleCharsCeiling =
    chars(labelledClaims) +
    chars([...unlabelledOrganic].sort((a, b) => b.length - a.length).slice(0, rankedSampleSize));
  const secondPassTexts = new Set(fixedTexts).size + sampleSize;
  const secondPassChars = chars([...new Set(fixedTexts)]) + sampleCharsCeiling;
  const totalChars = chars(firstPass) + secondPassChars;

  const exemplarCount = corpus.incidents.reduce((sum, entry) => sum + entry.sentences.length, 0);
  out("Corpus");
  out(`  exemplars          ${exemplarCount} sentences in ${corpus.incidents.length} incidents`);
  for (const [label, rows] of [
    ["held-out turns", heldOut],
    ["must-not-nominate", mustNot],
  ] as const) {
    const found = rows.filter((row) => row.resolution.kind === "located").length;
    out(`  ${label.padEnd(18)} ${found}/${rows.length} located`);
  }
  out(`  required sentences ${requiredHashes.size} in the held-out turns`);
  out(`  organic sentences  ${organic.sentences.length} from ${organic.turns} unfired turns`);
  out(`  evaluation log     ${evaluationLogFound ? "found" : "NOT FOUND"}`);
  out(`  gaps               ${gaps.length === 0 ? "none" : gaps.length}`);
  for (const gap of gaps) out(`    - ${gap}`);
  out();
  out("To send to the embedding provider");
  out(`  first pass         ${firstPass.length} texts, ${chars(firstPass)} characters`);
  out(`  second pass        ${secondPassTexts} texts, at most ${secondPassChars} characters`);
  out(`  total              ${firstPass.length + secondPassTexts} texts`);
  out(`                     at most ${totalChars} characters`);
  out(
    `                     ~${Math.ceil(totalChars / CHARS_PER_TOKEN_ESTIMATE)} tokens ` +
      `(chars/${CHARS_PER_TOKEN_ESTIMATE})`
  );
  out(
    `  requests           ${
      Math.ceil(firstPass.length / EMBED_BATCH_SIZE) + Math.ceil(secondPassTexts / EMBED_BATCH_SIZE)
    }`
  );
  out("  The second pass re-scores the exemplars, the held-out turns, the must-not");
  out(`  passages, the ${labelledClaims.length} organic sentences labelled as claims and the`);
  out(`  ${rankedSampleSize} highest-scoring of the rest, to measure how far a score moves`);
  out("  between two runs.");

  const unscored = { gaps, threshold, positives: [], negatives: [], movement: 0 };
  if (!execute) {
    out();
    out(
      "DRY RUN — nothing was sent. Re-run with --execute to send the texts above and score them."
    );
    concludeCheck(check, { ...unscored, executed: false });
    return;
  }

  // --- embed --------------------------------------------------------------
  const skip = (providerProblem: string): void => {
    out();
    out(`SKIP: ${providerProblem}.`);
    concludeCheck(check, { ...unscored, executed: true, providerProblem });
  };
  const bootstrap = await ensureHookDomainBootstrap();
  if (!bootstrap.ok) return skip("domain bootstrap unavailable, so no embedding provider");
  // The primary provider only. The default service moves to the configured
  // fallback provider when the primary's quota runs out; a run that did so
  // part-way would compare vectors from two models, and would send the text
  // to a provider the run was not announced as using.
  const resolution = await resolveNominationDeps({
    createService: createPrimaryEmbeddingServiceFromConfig,
  });
  if (resolution.kind !== "resolved") {
    return skip(`embedding provider ${describeNominationDepsResolution(resolution)}`);
  }
  if (!resolution.deps.semantic) {
    return skip("the configured provider is not a semantic one; its vectors carry no meaning");
  }
  const service = resolution.deps.embeddingService;
  const measured = await measure({
    corpus,
    requiredHashes,
    labels: ORGANIC_LABELS,
    embed: embedderFor((texts) => service.generateEmbeddings(texts, "capability-replay")),
  });
  const { scores, organicRanked, organicNegatives, requiredHeldOut } = measured;
  const { positives, negatives, movement } = measured;
  const labelOf = (row: ScoredSentence): OrganicLabel | undefined =>
    ORGANIC_LABELS[sha256(row.sentence)];
  gaps.push(...measured.gaps);

  // --- report -------------------------------------------------------------
  const text = (sentence: string): string => (showText ? `  ${sentence}` : "");
  const list = (rows: readonly ScoredSentence[]): void => {
    for (const row of [...rows].sort((a, b) => b.score - a.score)) {
      out(
        `  ${fmt(row.score)}  ${sha256(row.sentence).slice(0, HASH_PREFIX_CHARS)}  ` +
          `${row.group}${text(row.sentence)}`
      );
    }
  };
  out();
  out("Required positives — every sentence a threshold has to reach");
  out("  (an exemplar is scored with its own incident left out of the set)");
  list([...scores.incidents, ...requiredHeldOut]);
  out();
  out("Turns — best sentence of each, which is what the detector fires on");
  list([...bestPerGroup(scores.incidents), ...bestPerGroup(scores.heldOut)]);
  out();
  out("Must-not-nominate passages — best sentence of each");
  list(bestPerGroup(scores.mustNot));
  out();
  const at = (q: number): number =>
    organicNegatives[Math.floor((1 - q) * (organicNegatives.length - 1))]?.score ?? 0;
  out(`Organic sentences (${organicNegatives.length} not labelled as claims)`);
  out(`  p50 ${fmt(at(0.5))}   p90 ${fmt(at(0.9))}   p99 ${fmt(at(0.99))}   max ${fmt(at(1))}`);
  out(`  top ${Math.min(top, organicRanked.length)}:`);
  for (const row of organicRanked.slice(0, top)) {
    out(
      `  ${fmt(row.score)}  ${sha256(row.sentence).slice(0, HASH_PREFIX_CHARS)}  ` +
        `${labelOf(row) ?? "unlabelled"}${text(row.sentence)}`
    );
  }

  const band = summarizeBand(
    positives.map((row) => row.score),
    negatives.map((row) => row.score),
    movement
  );
  const unread = organicNegatives.filter(
    (row) => row.score >= band.positiveFloor && labelOf(row) === undefined
  ).length;
  out();
  out(`Score movement       ${movement.toExponential(2)} (largest, over ${measured.rescored}`);
  out("                     sentences scored twice with fresh vectors on both sides)");
  out(`Positive floor       ${fmt(band.positiveFloor)}`);
  out(`Negative ceiling     ${fmt(band.negativeCeiling)}`);
  out(`Margin               ${fmt(band.margin)} (a band needs more than twice the movement)`);
  out(`Unlabelled organic sentences at or above the positive floor: ${unread}`);
  out();
  if (gaps.length > 0) {
    out(`INCOMPLETE (${gaps.length} gaps): no threshold can rest on this run.`);
    for (const gap of gaps) out(`  - ${gap}`);
  } else if (band.separates) {
    out(
      `BAND: ${fmt(band.negativeCeiling + movement)} .. ${fmt(band.positiveFloor - movement)} ` +
        `(midpoint ${fmt((band.negativeCeiling + band.positiveFloor) / 2)})`
    );
  } else {
    out("NO BAND: no threshold reaches every positive without also nominating a negative.");
  }

  concludeCheck(check, {
    executed: true,
    gaps,
    threshold,
    positives: positives.map((row) => row.score),
    negatives: negatives.map((row) => row.score),
    movement,
  });
}

if (import.meta.main) {
  await main();
}
