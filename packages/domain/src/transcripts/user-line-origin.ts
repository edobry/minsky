/**
 * user-line-origin — who authored the text on a `user`-role transcript line.
 *
 * Claude Code records several kinds of HARNESS-generated content as `type:
 * "user"` lines carrying ordinary text: the summary written at an
 * auto-compaction boundary, an injected skill body, a slash-command expansion,
 * a background-task notification, hook feedback. Every one of them is
 * indistinguishable from operator speech to a consumer that branches on
 * `line.type === "user"` — which, before mt#4289, was every consumer outside
 * the context-inspector lineage.
 *
 * Measured against production 2026-08-19: of the 18,948 `agent_transcript_turns`
 * rows carrying `user_text`, **8,245 (43.5%) are harness-generated**. The
 * compact summary that motivated mt#4289 is 115 of them.
 *
 * ## The predicate reads FIELDS, never text
 *
 * The 43.5% figure was measured with `user_text LIKE` prefixes, because the
 * turns table carried no provenance — that absence is the defect, and the
 * prefixes are not the fix. A prefix match cannot distinguish an operator who
 * pastes `<task-notification>` from the harness emitting one, and it silently
 * stops working when the harness rewords a preamble. Everything below reads the
 * line's own fields, verified by direct observation of the JSONL (mt#4289
 * `## Planning finding`):
 *
 * | kind                       | how the harness marks it                          |
 * | -------------------------- | ------------------------------------------------- |
 * | operator prompt            | `origin: {kind: "human"}`, `promptSource: "typed"` |
 * | compact summary            | `isCompactSummary: true` (and NO `isMeta`)        |
 * | skill body / re-invocation | `isMeta: true`                                    |
 * | task notification          | `origin: {kind: "task-notification"}`             |
 * | peer message               | `origin: {kind: "peer"}`                          |
 * | coordinator message        | `origin: {kind: "coordinator"}`                   |
 * | usage-limit auto-continue  | `origin: {kind: "auto-continuation"}`             |
 * | local-command caveat       | `origin: {kind: "human"}` AND `isMeta: true`      |
 * | SDK-driven prompt          | `promptSource: "sdk"`                             |
 * | sent by another chat       | `fromConnector: true` AND `textNotTyped: true`    |
 *
 * Several rows are OVERLAPPING, not alternative: the harness stamps
 * `isMeta: true` on peer, coordinator, task-notification and auto-continuation
 * lines as well as naming their kind. Which marker wins is the whole subject of
 * {@link classifyUserLineOrigin}'s precedence list — and the `local-command
 * caveat` row is the one place the answer is `isMeta` (mt#4875).
 *
 * ## Fail-open to operator
 *
 * `origin` and `promptSource` are recent additions; lines predating them carry
 * neither, and the DB corpus reaches further back than the local JSONL window.
 * An unrecognized line is therefore classified {@link OPERATOR_ORIGIN}, not
 * "unknown". The two errors are not symmetric: mis-marking real operator speech
 * as synthetic REMOVES signal from every operator-facing view, while leaving a
 * synthetic line marked operator reproduces exactly today's behavior. Fail
 * toward the status quo.
 *
 * @see mt#4289 — this file
 * @see .minsky/hooks/transcript.ts `isRealUserPrompt` — the hook-layer sibling,
 *   deliberately duplicated rather than imported (separate bundling context,
 *   the same precedent `RETAINED_TYPES` and `SYNTHETIC_INTERRUPT_MARKERS` set)
 */

import { hasSessionPromptMarker } from "@minsky/shared/dispatch-stamp";
import { readField } from "./transcript-line-fields";

/**
 * Who authored a turn's `user_text`, as stored in
 * `agent_transcript_turns.user_origin`.
 *
 * Deliberately a `string` rather than a closed union at the storage boundary:
 * `origin.kind` is the HARNESS's vocabulary, not ours, and a kind we have never
 * seen must land as itself rather than be coerced into one of ours. The
 * constants below name the values we produce or depend on; a reader must treat
 * "not one of these" as possible, which is why {@link isOperatorAuthored}
 * compares against the operator value rather than enumerating the rest.
 */
export type UserTextOrigin = string;

/** Genuine operator speech — the only value any consumer should treat as "the human said this". */
export const OPERATOR_ORIGIN: UserTextOrigin = "human";

/** The summary Claude Code writes at an auto-compaction boundary (~15KB of model prose). */
export const COMPACT_SUMMARY_ORIGIN: UserTextOrigin = "compact_summary";

/**
 * A harness-injected user-role line the harness itself marks `isMeta` — skill
 * bodies and slash-command re-invocation notices are the observed members.
 */
export const HARNESS_META_ORIGIN: UserTextOrigin = "harness_meta";

/**
 * A dispatch brief: the prompt a PARENT AGENT composed to instruct a subagent,
 * landing as the first `user`-role line of the subagent's transcript (mt#4401).
 *
 * Not a harness product — Minsky writes it. Which is exactly why the four
 * harness fields above are all absent from the record, so before this kind
 * existed it fell through to {@link OPERATOR_ORIGIN} and an agent-composed
 * prompt was filed as the operator's own words. Verified against
 * `<project>/subagents/agent-a335fb8b0e7586511.jsonl` line 1, whose key set is
 * `agentId, cwd, entrypoint, gitBranch, isSidechain, message, parentUuid,
 * promptId, sessionId, timestamp, type, userType, uuid, version` — no
 * `isCompactSummary`, no `isMeta`, no `origin`, no `promptSource`.
 *
 * Measured 2026-08-21: 400 of 763 local subagent transcripts carry a marker on
 * that first line, and the corpus grows with every dispatch.
 */
export const DISPATCH_BRIEF_ORIGIN: UserTextOrigin = "dispatch_brief";

/**
 * A message another chat sent into this one through the desktop app's own
 * connector. The app files it as `origin.kind: "human"`, so the kind alone
 * reads as the operator.
 */
export const OTHER_CHAT_ORIGIN: UserTextOrigin = "other_chat";

/**
 * The mt#2292 dispatch stamp's version token — THE definition (PR #3242 R2).
 *
 * Lives here rather than in `.minsky/hooks/agent-dispatch-stamp.ts`, which
 * imports it, because a dispatch stamp is transcript vocabulary that two sides
 * share: the hook WRITES it into a prompt, this module READS it back out.
 *
 * The first attempt duplicated it here with a sync test, on the assumption that
 * `packages/domain` cannot import from the hook tree. The premise was right and
 * the conclusion was backwards — hooks import from `@minsky/domain` routinely
 * (`block-nested-fork-dispatch.ts`, `dispatch-intent-store.ts`), so the
 * dependency inverts cleanly and one definition serves both. A sync test is a
 * detector for drift; a single definition makes drift unrepresentable.
 *
 * **Amended by mt#4354: the definition moved once more, to `@minsky/shared`.**
 * The reasoning above is correct and its conclusion held for two consumers; a
 * THIRD arrived. The cockpit's browser bundle parses a stamp to build the ascent
 * link out of a subagent conversation, and `custom/no-node-import-in-cockpit-web`
 * (mt#3239) bars the bundle from importing `@minsky/domain` at all — so keeping
 * the definition here would have forced the browser to re-declare it, restoring
 * exactly the drift this note argues against, one consumer over. `@minsky/shared`
 * is the only home reachable by all three. Re-exported below so every existing
 * importer of THIS module is unaffected.
 */
export { DISPATCH_STAMP_VERSION } from "@minsky/shared/dispatch-stamp";
import { DISPATCH_STAMP_VERSION, type DispatchStamp } from "@minsky/shared/dispatch-stamp";

/**
 * Minsky-added key carrying the stored launch on a worker's opening line (mt#5792).
 *
 * Set in memory by the readers that have the launch, never stored: a hand-written prompt has
 * no marker in its text, and the harness marks the line in no way either.
 */
const WORKER_LAUNCH_KEY = "minskyWorkerLaunch";

/**
 * Mark the line that opened a worker's conversation with the launch that wrote it.
 *
 * `lines` must start at the beginning of the conversation: the opening line is the first
 * `user` line, which was the launch prompt in all 448 workers whose launch result could be
 * compared (2026-12-22). Later `user` lines stay unmarked, because the operator can speak to
 * a worker directly. The given lines are left as they are.
 */
export function withWorkerLaunch<T>(lines: readonly T[], launch: DispatchStamp | null): T[] {
  const opening = launch ? lines.findIndex((line) => readField(line, "type") === "user") : -1;
  return lines.map((line, index) =>
    index === opening ? (Object.assign({}, line, { [WORKER_LAUNCH_KEY]: launch }) as T) : line
  );
}

/** The launch {@link withWorkerLaunch} put on this line, if any. */
export function readWorkerLaunch(line: unknown): DispatchStamp | undefined {
  return readField(line, WORKER_LAUNCH_KEY) as DispatchStamp | undefined;
}

/**
 * Does this text carry a marker Minsky itself wrote to mark an agent-composed
 * dispatch prompt?
 *
 * **Why a text check does not violate mt#4289's "structural, never
 * text-prefix" rule.** That rule has two stated reasons and neither reaches a
 * marker we emit. AMBIGUITY: a prefix cannot separate an operator pasting
 * `Base directory for this skill:` from the harness emitting it — a versioned
 * HTML comment our own `prompt-generation.ts` writes is not text an operator
 * produces incidentally. INSTABILITY: the harness is a vendor whose prose we do
 * not control, whereas the prompt marker is ours, versioned, and any change to
 * it is a greppable change in this repo. The rule is really *read the
 * provenance the writer recorded, not the shape of the prose*.
 *
 * Since mt#5792 this is the fallback, for a worker whose launch is not stored: launches no
 * longer carry a stamp, only generated prompts carry the watermark.
 *
 * **`TASK_PROMPT_WATERMARK` is deliberately NOT in this set (mt#4401).**
 * `<!-- minsky:task-prompt:v1 -->` marks the prompts `tasks decompose|estimate|
 * analyze` generate FOR A HUMAN TO PASTE. A turn carrying it is therefore
 * genuinely the operator speaking, and keying on it would misattribute in the
 * opposite direction — a live instance of mt#3405's hazard rather than a
 * hypothetical one. Adding a Minsky watermark here is not automatic: ask who
 * the marked text is written BY, not merely who wrote the marker.
 */
function carriesDispatchMarker(text: string): boolean {
  return hasSessionPromptMarker(text) || text.includes(DISPATCH_STAMP_VERSION);
}

/**
 * Structural corroboration that this record IS a dispatch, not prose ABOUT one.
 *
 * `isSidechain` / `agentId` are both present on a real subagent transcript's
 * opening line and absent from an ordinary conversation turn. Used ONLY as a
 * conjunct with {@link carriesDispatchMarker} — never alone, which is the
 * distinction that matters and the reason the sibling test asserting
 * "isSidechain is NOT the discriminator" still holds. Alone it labels by
 * LOCATION rather than authorship, so an operator message inside a sidechain
 * would be mislabeled; paired with a marker it answers a different and
 * answerable question — is this the record a dispatch produced?
 *
 * The cost, stated: a watermark-bearing turn in a ROOT conversation is no
 * longer classified `dispatch_brief`. Measured at 1 such turn against the
 * misclassification risk this removes, and the fail-open-to-operator policy
 * says to err this way.
 *
 * mt#4401's SC2 originally read "NOT on `isSidechain`" and was AMENDED to
 * require marker-plus-corroboration once shipping it literally produced a false
 * positive (PR #3242 R1/R3). The amendment lives in the criterion's own text,
 * not only here — a rationale recorded beside the code while the criterion
 * still says the opposite is the deviation, not the reconciliation.
 */
function isSubagentRecord(line: unknown): boolean {
  if (readField(line, "isSidechain") === true) return true;
  const agentId = readField(line, "agentId");
  return typeof agentId === "string" && agentId.trim().length > 0;
}

/** The text a user-role line carries, whether `content` is a string or blocks. */
function userLineText(line: unknown): string | null {
  const message = readField(line, "message");
  const content = readField(message, "content");
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts = content
    .filter(
      (b): b is { type: string; text: string } =>
        typeof b === "object" &&
        b !== null &&
        (b as { type?: unknown }).type === "text" &&
        typeof (b as { text?: unknown }).text === "string"
    )
    .map((b) => b.text);
  return parts.length > 0 ? parts.join("\n") : null;
}

/**
 * Normalize a harness-supplied kind into the column's vocabulary.
 *
 * Only hyphens become underscores (`task-notification` → `task_notification`),
 * so a single convention holds across the harness's values and ours. Nothing
 * else is rewritten: an unrecognized kind survives verbatim, which is what makes
 * a new harness kind visible in a `GROUP BY user_origin` rather than silently
 * folded into an existing bucket.
 */
function normalizeKind(kind: string): UserTextOrigin {
  return kind.trim().replace(/-/g, "_");
}

/**
 * Is this harness kind the `human` one, whatever its casing?
 *
 * Case-insensitive on purpose, and deliberately NOT solved by lowercasing
 * inside {@link normalizeKind} — PR #3549 R1 offered both, and the difference
 * matters. Lowercasing in the normalizer would fold EVERY kind, and the reason
 * {@link UserTextOrigin} is an open string is that an unrecognized kind
 * "survives verbatim, which is what makes a new harness kind visible in a
 * `GROUP BY user_origin` rather than silently folded into an existing bucket."
 * A case-folding normalizer would quietly merge a hypothetical `Peer` into
 * `peer` and destroy exactly the signal this module keeps that vocabulary open
 * to preserve.
 *
 * So the tolerance is scoped to the ONE comparison that needs it: the mt#4875
 * carve-out, where a `human` kind on an `isMeta` line must LOSE. Getting that
 * comparison wrong is silent — a `Human` line would return the mixed-case kind
 * instead of `harness_meta`, which is neither the pre-mt#4875 behaviour nor the
 * intended one.
 */
function isHumanKind(kind: UserTextOrigin): boolean {
  return kind.toLowerCase() === OPERATOR_ORIGIN;
}

/** Read a nested `origin.kind` string, if the line carries one. */
function readOriginKind(line: unknown): string | undefined {
  const origin = readField(line, "origin");
  if (!origin || typeof origin !== "object") return undefined;
  const kind = (origin as { kind?: unknown }).kind;
  return typeof kind === "string" && kind.trim().length > 0 ? kind : undefined;
}

/** Read the top-level `promptSource` string, if the line carries one. */
function readPromptSource(line: unknown): string | undefined {
  const source = readField(line, "promptSource");
  return typeof source === "string" && source.trim().length > 0 ? source : undefined;
}

/**
 * Did another chat send this text through the desktop app's connector?
 *
 * Both fields are needed. Over every local transcript on 2026-12-22, all 16
 * lines carrying both were written by another chat. Either one alone was the
 * operator: `textNotTyped` also marks text he dictated, pasted or sent with a
 * button, and `fromConnector` also marks what he typed on his phone.
 */
function cameFromAnotherChat(line: unknown): boolean {
  return readField(line, "fromConnector") === true && readField(line, "textNotTyped") === true;
}

/** For reference extraction, a peer marker counts even on a compact summary.
 * Turn classification still assigns one origin according to its own precedence. */
export function hasPeerOrigin(line: unknown): boolean {
  if (cameFromAnotherChat(line)) return true;
  return [readOriginKind(line), readPromptSource(line)].some((value) => {
    if (!value) return false;
    const kind = normalizeKind(value).toLowerCase();
    return kind === "peer" || kind === OTHER_CHAT_ORIGIN;
  });
}

/**
 * `promptSource` values that describe HOW an operator's own prompt reached the
 * harness rather than who wrote it. `typed` is the interactive case; `queued` is
 * the operator's message held while a turn was in flight — both are the human.
 * Any other value (currently `system`, `sdk`) describes a non-operator writer.
 */
const OPERATOR_PROMPT_SOURCES: ReadonlySet<string> = new Set(["typed", "queued"]);

/**
 * Classify a `user`-role transcript line by who authored its text.
 *
 * Precedence matters and is not arbitrary — the checks are ordered most-specific
 * first, because the markers overlap:
 *
 * 1. `isCompactSummary` FIRST. The compact-summary record carries no `isMeta`
 *    (verified: its key set is `cwd, entrypoint, gitBranch, isCompactSummary,
 *    isSidechain, isVisibleInTranscriptOnly, message, parentUuid, promptId,
 *    sessionId, session_id, slug, timestamp, type, userType, uuid, version`),
 *    so no later check would catch it — this is the one kind with a dedicated
 *    flag and it is checked where it cannot be shadowed. A message another chat
 *    sent is checked here too: the app gives it `origin.kind: "human"`, so step
 *    2 would take it for the operator.
 * 2. `origin.kind`, which names the writer directly — with ONE carve-out, for
 *    `human`. A kind of `human` is conclusive and returns operator EVEN IF
 *    `promptSource` says otherwise: the writer is a stronger statement than the
 *    delivery channel.
 *
 *    **Why the carve-out, and why it is exactly one kind (mt#4875).** This
 *    function asks who WROTE a line's text; `origin.kind` answers a subtly
 *    different question — who CAUSED the line to exist. For `peer`,
 *    `coordinator`, `task-notification` and `auto-continuation` those are the
 *    same party, so the kind is strictly more specific than `isMeta` and wins.
 *    For `human` they diverge: the operator runs a `!` command (so the harness
 *    records `origin.kind: "human"`) and the harness then writes the
 *    `<local-command-caveat>` wrapper itself, stamping `isMeta: true` on its own
 *    prose. Measured over the full stored corpus, that is the ONLY shape where
 *    both markers co-occur with disagreeing answers — 2 lines out of 372, and
 *    calling them operator would file harness boilerplate as the human's words.
 *    So `isMeta` wins over `origin.kind` when, and only when, the kind is
 *    `human`.
 *
 *    Until mt#4875 `isMeta` was checked FIRST and unconditionally, which made
 *    this step unreachable for every line carrying both — 370 lines across four
 *    kinds stored as `harness_meta`, and the `peer` row in the header table
 *    above reachable by nothing.
 * 3. `isMeta` next: the harness's own "this is not the human" bit, for a line
 *    that named no kind of its own.
 * 4. `promptSource` last, as a fallback for lines carrying no `origin`.
 * 5. The stored launch, when the reader put one on the line (mt#5792). Else a
 *    Minsky dispatch marker in the TEXT **and** structural corroboration that
 *    the record is a subagent transcript's; the corroborator is what stops an
 *    operator QUOTING a marker from matching. Last, so any explicit harness
 *    verdict above outranks both.
 * 6. Otherwise operator, per the fail-open rationale in this module's header.
 *
 * Takes `unknown` rather than `RawTurnLine` deliberately. Three different types
 * describe the same stored line in this codebase — `RawTurnLine` on the ingest
 * path, `TranscriptMessage` on the provenance path, `TranscriptLine` in the
 * hooks — and each one DROPS a different subset of the markers read here, which
 * is a large part of why this defect stayed invisible. A parameter typed to any
 * one of them would force the other call sites through casts that assert
 * exactly what this function is built to verify. Every read below is guarded,
 * so an object of the wrong shape yields {@link OPERATOR_ORIGIN} rather than
 * throwing — the same fail-open direction as an unmarked line.
 */
export function classifyUserLineOrigin(line: unknown): UserTextOrigin {
  if (readField(line, "isCompactSummary") === true) return COMPACT_SUMMARY_ORIGIN;
  if (cameFromAnotherChat(line)) return OTHER_CHAT_ORIGIN;

  const isMeta = readField(line, "isMeta") === true;
  const originKind = readOriginKind(line);

  // `origin.kind` outranks `isMeta` for every kind BUT `human` — see the
  // precedence list above for why the two questions come apart only there.
  if (originKind !== undefined) {
    const kind = normalizeKind(originKind);
    if (!(isMeta && isHumanKind(kind))) return kind;
  }

  if (isMeta) return HARNESS_META_ORIGIN;

  const promptSource = readPromptSource(line);
  if (promptSource !== undefined && !OPERATOR_PROMPT_SOURCES.has(promptSource)) {
    return normalizeKind(promptSource);
  }

  if (readWorkerLaunch(line) !== undefined) return DISPATCH_BRIEF_ORIGIN;

  // mt#4401 — LAST before the fail-open, and deliberately so. A Minsky dispatch
  // prompt carries none of the four harness fields above, so this is the only
  // check that can catch it; putting it last means an explicit harness verdict
  // always wins.
  //
  // BOTH conjuncts are required (PR #3242 R1, BLOCKING). The marker alone
  // misclassifies an operator who QUOTES a watermark in a message the harness
  // never stamped — pre-`origin` history, or any unstamped line. That is not
  // hypothetical: mt#3405 records `check-prompt-watermark` false-positiving on
  // exactly this prose. The corroborator is what separates "this text mentions
  // a watermark" from "this record IS a dispatch".
  const text = userLineText(line);
  if (text !== null && carriesDispatchMarker(text) && isSubagentRecord(line)) {
    return DISPATCH_BRIEF_ORIGIN;
  }

  return OPERATOR_ORIGIN;
}

/**
 * True iff this line's text is genuine operator speech.
 *
 * Compares against {@link OPERATOR_ORIGIN} rather than enumerating the synthetic
 * kinds, so a harness kind nobody has seen yet is treated as NOT-operator by a
 * caller that asks this question — while {@link classifyUserLineOrigin}'s own
 * fail-open still means an UNMARKED line reads as operator. The two defaults
 * point in the same direction: only an explicit non-human marker demotes a line.
 */
export function isOperatorAuthored(line: unknown): boolean {
  return classifyUserLineOrigin(line) === OPERATOR_ORIGIN;
}

/**
 * True only when the harness itself says a person sent this line.
 *
 * The strict form of {@link isOperatorAuthored}, for a reader that turns the
 * text into a permission. A line with no `origin` at all reads as the operator
 * above, which is right for showing what he said and wrong for approving in his
 * name: a line nobody marked must not count as his. Every demotion
 * {@link classifyUserLineOrigin} knows still applies, so a message another chat
 * sent through the app (`origin.kind: "human"` with `fromConnector` and
 * `textNotTyped`) is refused here too.
 */
export function isMarkedAsSentByAPerson(line: unknown): boolean {
  const kind = readOriginKind(line);
  return kind !== undefined && isHumanKind(normalizeKind(kind)) && isOperatorAuthored(line);
}
