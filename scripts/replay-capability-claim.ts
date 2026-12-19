#!/usr/bin/env bun
/**
 * mt#5450 — measure whether any similarity threshold separates a capability
 * claim from an ordinary sentence, on the operator-deferral detector's own
 * corpus.
 *
 * The detector's Rung-2 nominator ships with an unmeasured threshold that
 * nominates nothing. This script is what a measured one comes from, and it is
 * also the check a set threshold has to keep passing (`--check`).
 *
 * WHAT IT SCORES
 *   positives   each exemplar incident, scored with that incident's own
 *               sentences left out of the set; plus the held-out 2026-12-18
 *               turn, scored against the full set
 *   negatives   four passages the detector family has already been wrong
 *               about once (a claim collision, three operator-only
 *               dependencies), and every sentence from the closing text of
 *               turns the detector evaluated and did not fire on
 *
 * A turn's score is its best sentence, because the detector fires on one.
 *
 * WHERE THE TEXT COMES FROM
 *   The exemplars are in the detector module. Everything else is read from
 *   this machine and is NOT in the repository: the held-out turn and the four
 *   passages are located by conversation id, line and SHA-256, and the organic
 *   sentences come from the detector's evaluation log. A passage whose hash no
 *   longer matches is reported and skipped, never scored as something else.
 *
 * WHAT LEAVES THE MACHINE
 *   stdout   ids, counts, scores and SHA-256 prefixes. Sentence text only
 *            with --show-text.
 *   network  with --execute, EVERY scored sentence and every exemplar is sent
 *            to the configured embedding provider. Without it nothing is sent:
 *            the run stops after printing how much would be.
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
 *   --check                exit 1 unless the detector's threshold is measured,
 *                          reaches every positive and no negative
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
}

/** The turn that motivated the rung. Absent from the exemplar set by design. */
export const HELD_OUT_TURNS: readonly PassageRef[] = [
  {
    id: "2026-12-18 plan limit",
    conversation: "2dcfe89c-7d3b-4dd0-b8e8-d5cc9949a376",
    line: 93,
    sha256: "987d592e1a98ed3c2cb134ade3a63247f421b12b6e12d7459b1fb93b895a1492",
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

export interface Band {
  /** The lowest-scoring positive: a threshold above this misses one. */
  positiveFloor: number;
  /** The highest-scoring negative: a threshold at or below this nominates one. */
  negativeCeiling: number;
  /** Positive floor minus negative ceiling; a band exists only when above `jitter`. */
  margin: number;
  separates: boolean;
}

/**
 * Whether any threshold reaches every positive and no negative.
 *
 * `jitter` is how far the same sentence's score moved between two embedding
 * calls. A margin no wider than that is not a band: the two populations would
 * trade places on a re-run.
 */
export function summarizeBand(positives: number[], negatives: number[], jitter: number): Band {
  const positiveFloor = Math.min(...positives);
  const negativeCeiling = Math.max(...negatives);
  const margin = positiveFloor - negativeCeiling;
  return { positiveFloor, negativeCeiling, margin, separates: margin > jitter };
}

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const out = (line = ""): void => void process.stdout.write(`${line}\n`);
const fmt = (n: number): string => n.toFixed(4);

async function main(): Promise<void> {
  const execute = process.argv.includes("--execute");
  const check = process.argv.includes("--check");
  const showText = process.argv.includes("--show-text");
  const top = Number(argValue("--top") ?? 30);
  const maxTurns = Number(argValue("--max-turns") ?? Number.MAX_SAFE_INTEGER);
  const transcriptsRoot = argValue("--transcripts") ?? join(homedir(), ".claude", "projects");
  const evaluationsPath =
    argValue("--evaluations") ??
    evaluationLogPath("operator-deferral", { fallbackCwd: process.cwd() });

  // --- load ---------------------------------------------------------------
  const incidents = CAPABILITY_CLAIM_INCIDENTS.map((entry) => ({
    id: entry.incident,
    sentences: entry.sentences.map((sentence) => elideForCapabilityScoring(sentence)),
  }));
  const passages = (refs: readonly PassageRef[]) =>
    refs.map((ref) => ({ ref, resolution: locatePassage(ref, transcriptsRoot) }));
  const heldOut = passages(HELD_OUT_TURNS);
  const mustNot = passages(MUST_NOT_NOMINATE);
  const organic = existsSync(evaluationsPath)
    ? organicSentences(readFileSync(evaluationsPath, "utf8"), maxTurns)
    : { turns: 0, sentences: [] };

  const located = (rows: ReturnType<typeof passages>) =>
    rows.flatMap((row) =>
      row.resolution.kind === "located"
        ? [{ id: row.ref.id, sentences: scoredSentences(row.resolution.text) }]
        : []
    );
  const heldOutTurns = located(heldOut);
  const mustNotPassages = located(mustNot);

  const exemplarTexts = incidents.flatMap((entry) => entry.sentences);
  const texts = [
    ...exemplarTexts,
    ...heldOutTurns.flatMap((turn) => turn.sentences),
    ...mustNotPassages.flatMap((passage) => passage.sentences),
    ...organic.sentences,
  ];
  // The exemplars are embedded a second time to measure re-run jitter.
  const toSend = texts.length + exemplarTexts.length;
  const chars =
    texts.reduce((sum, text) => sum + text.length, 0) +
    exemplarTexts.reduce((sum, text) => sum + text.length, 0);

  out("Corpus");
  out(`  exemplars          ${exemplarTexts.length} sentences in ${incidents.length} incidents`);
  for (const [label, rows] of [
    ["held-out turns", heldOut],
    ["must-not-nominate", mustNot],
  ] as const) {
    const found = rows.filter((row) => row.resolution.kind === "located").length;
    out(`  ${label.padEnd(18)} ${found}/${rows.length} located`);
    for (const row of rows) {
      if (row.resolution.kind === "missing") out(`    - ${row.ref.id}: ${row.resolution.why}`);
    }
  }
  out(`  organic sentences  ${organic.sentences.length} from ${organic.turns} unfired turns`);
  out(`  evaluation log     ${existsSync(evaluationsPath) ? "found" : "NOT FOUND"}`);
  out();
  out("To send to the embedding provider");
  out(`  texts              ${toSend}`);
  out(`  characters         ${chars}`);
  out(
    `  tokens (chars/${CHARS_PER_TOKEN_ESTIMATE})   ~${Math.ceil(chars / CHARS_PER_TOKEN_ESTIMATE)}`
  );
  out(`  requests           ${Math.ceil(texts.length / EMBED_BATCH_SIZE) + 1}`);

  if (!execute) {
    out();
    out(
      "DRY RUN — nothing was sent. Re-run with --execute to send the texts above and score them."
    );
    return;
  }

  // --- embed --------------------------------------------------------------
  const bootstrap = await ensureHookDomainBootstrap();
  if (!bootstrap.ok) {
    out("SKIP: domain bootstrap unavailable — cannot resolve an embedding provider.");
    return;
  }
  const resolution = await resolveNominationDeps();
  if (resolution.kind !== "resolved") {
    out(`SKIP: embedding provider ${describeNominationDepsResolution(resolution)}.`);
    return;
  }
  if (!resolution.deps.semantic) {
    out("SKIP: the configured provider is not a semantic one; its vectors carry no meaning.");
    return;
  }
  const service = resolution.deps.embeddingService;
  const embed = async (batch: string[]): Promise<number[][]> => {
    const vectors: number[][] = [];
    for (let i = 0; i < batch.length; i += EMBED_BATCH_SIZE) {
      const slice = batch.slice(i, i + EMBED_BATCH_SIZE);
      const result = await service.generateEmbeddings(slice);
      if (result.length !== slice.length) {
        throw new Error(`provider returned ${result.length} vectors for ${slice.length} texts`);
      }
      vectors.push(...result);
    }
    return vectors;
  };

  const vectors = await embed(texts);
  const exemplarRerun = await embed(exemplarTexts);
  const vectorOf = new Map<string, number[]>();
  texts.forEach((text, i) => {
    const vector = vectors[i];
    if (vector !== undefined && !vectorOf.has(text)) vectorOf.set(text, vector);
  });
  const vec = (text: string): number[] => vectorOf.get(text) ?? [];

  // --- score --------------------------------------------------------------
  const allExemplars = exemplarTexts.map(vec);
  const jitter = Math.max(
    ...exemplarTexts.map((text, i) => 1 - cosineSimilarity(vec(text), exemplarRerun[i] ?? []))
  );

  const positives: Array<{ id: string; score: number; sentence: string }> = [];
  for (const incident of incidents) {
    const others = incidents
      .filter((other) => other.id !== incident.id)
      .flatMap((other) => other.sentences.map(vec));
    const scored = incident.sentences.map((sentence) => ({
      sentence,
      score: bestScore(vec(sentence), others),
    }));
    const best = scored.reduce((a, b) => (b.score > a.score ? b : a));
    positives.push({ id: `${incident.id} (left out)`, ...best });
  }
  const bestOf = (id: string, sentences: string[]) => {
    const scored = sentences.map((sentence) => ({
      sentence,
      score: bestScore(vec(sentence), allExemplars),
    }));
    return { id, ...scored.reduce((a, b) => (b.score > a.score ? b : a)) };
  };
  for (const turn of heldOutTurns) {
    if (turn.sentences.length > 0) positives.push(bestOf(`${turn.id} (held out)`, turn.sentences));
  }

  const labelled = mustNotPassages
    .filter((passage) => passage.sentences.length > 0)
    .map((passage) => bestOf(passage.id, passage.sentences));
  const organicScored = organic.sentences
    .map((sentence) => ({
      sentence,
      hash: sha256(sentence),
      score: bestScore(vec(sentence), allExemplars),
    }))
    .sort((a, b) => b.score - a.score);
  const organicClaims = organicScored.filter((row) => ORGANIC_LABELS[row.hash] === "claim");
  const organicNegatives = organicScored.filter((row) => ORGANIC_LABELS[row.hash] !== "claim");

  // --- report -------------------------------------------------------------
  const text = (sentence: string): string => (showText ? `  ${sentence}` : "");
  out();
  out("Positives — best sentence per turn");
  for (const row of [...positives].sort((a, b) => b.score - a.score)) {
    out(`  ${fmt(row.score)}  ${row.id}${text(row.sentence)}`);
  }
  out();
  out("Must-not-nominate passages — best sentence per passage");
  for (const row of [...labelled].sort((a, b) => b.score - a.score)) {
    out(`  ${fmt(row.score)}  ${row.id}${text(row.sentence)}`);
  }
  out();
  const at = (q: number): number =>
    organicNegatives[Math.floor((1 - q) * (organicNegatives.length - 1))]?.score ?? 0;
  out(`Organic sentences (${organicNegatives.length} not labelled as claims)`);
  out(`  p50 ${fmt(at(0.5))}   p90 ${fmt(at(0.9))}   p99 ${fmt(at(0.99))}   max ${fmt(at(1))}`);
  out(`  top ${Math.min(top, organicScored.length)}:`);
  for (const row of organicScored.slice(0, top)) {
    const label = ORGANIC_LABELS[row.hash] ?? "unlabelled";
    out(
      `  ${fmt(row.score)}  ${row.hash.slice(0, HASH_PREFIX_CHARS)}  ${label}${text(row.sentence)}`
    );
  }

  const band = summarizeBand(
    [...positives.map((row) => row.score), ...organicClaims.map((row) => row.score)],
    [...labelled.map((row) => row.score), ...organicNegatives.map((row) => row.score)],
    jitter
  );
  const unread = organicNegatives.filter(
    (row) => row.score >= band.positiveFloor && ORGANIC_LABELS[row.hash] === undefined
  ).length;
  out();
  out(`Re-run jitter        ${jitter.toExponential(2)}`);
  out(`Positive floor       ${fmt(band.positiveFloor)}`);
  out(`Negative ceiling     ${fmt(band.negativeCeiling)}`);
  out(`Margin               ${fmt(band.margin)}`);
  out(`Unlabelled organic sentences at or above the positive floor: ${unread}`);
  out();
  if (band.separates) {
    out(
      `BAND: ${fmt(band.negativeCeiling)} .. ${fmt(band.positiveFloor)} ` +
        `(midpoint ${fmt((band.negativeCeiling + band.positiveFloor) / 2)})`
    );
  } else {
    out("NO BAND: no threshold reaches every positive without also nominating a negative.");
  }

  if (!check) return;
  const threshold = CAPABILITY_CLAIM_RUNG2_THRESHOLD;
  if (Number.isNaN(threshold)) {
    out("CHECK FAILED: the detector's threshold is unmeasured.");
    process.exit(1);
  }
  const reaches = positives.every((row) => row.score >= threshold);
  const spares = band.negativeCeiling < threshold;
  out(`CHECK ${reaches && spares ? "PASSED" : "FAILED"}: threshold ${fmt(threshold)}`);
  if (!(reaches && spares)) process.exit(1);
}

if (import.meta.main) {
  await main();
}
