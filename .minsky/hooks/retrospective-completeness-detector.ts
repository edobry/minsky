#!/usr/bin/env bun
// UserPromptSubmit hook: when the just-completed turn produced retrospective-shaped
// work, check that the sections `/retrospective`'s output format REQUIRES at the
// declared triage level are actually present — and that every cited structural-fix
// task had its status read in-turn (the skill's Step 5 liveness check).
//
// It SPEAKS since mt#6093: when required parts are missing, the agent gets one
// note naming them with its next prompt, at most once per retrospective. It
// never blocks. Until then (mt#3601) it only wrote a calibration record, and a
// third recurrence was again noticed by the principal while the record sat in a
// log. The unread-task-id finding stays log-only: it was never measured.
//
// A retrospective may stand in a file, a task or a memory written in the same
// turn; it counts when the turn's CLOSING message — the text after its last
// tool call — links it (`retrospective-artifacts.ts`). An unlinked one is found
// too, and the note then asks for the link. Each retrospective of a turn (one
// per `Skill` call) is judged by itself.
//
// Why this exists: the skill's output format is prose the agent is trusted to
// produce, and nothing verifies it. A retrospective missing `### Verification`,
// the family `### Escalation`, and every liveness check is indistinguishable —
// to every mechanism in this repo — from a complete one. Both known recurrences
// were caught by the principal rather than by the system:
//   R1 2026-06-28 (mem#598) — 7 Supabase-incident retros compressed to the Minor
//      format, including a Repeated failure and a large-family member.
//   R2 2026-08-03 (mem#826) — four retros off the mt#3092 outage written as
//      narrative memos (mem#822, mem#823); one ASSERTED family membership without
//      running the count or the liveness check.
// R1's fix shipped at memory tier and did not contain R2, which is why this is a
// detector rather than another prose reminder.
//
// Event placement per ADR-031 (`adr-031-guidance-detector-lifecycle-event.md`):
// this detector is TOOL-INSPECTING — it reads the turn's `tool_use` blocks to
// know whether `/retrospective` was invoked and whether `tasks_status_get` /
// `tasks_get` was called for each cited task — so it runs at `UserPromptSubmit`,
// where the transcript has had the most flush time, NOT at `Stop`, where it has
// had the least. It slices against the Stop-recorded anchor when one exists and
// degrades to the shared resolver when it does not.
//
// Mechanism per ADR-024: this is a Rung-1 LEXICAL check, and it has a recall
// axis. A part counts under a label from a closed set — a `##`–`####` heading
// or a bold lead-in whose text starts with the part's name or with one of a few
// wordings the skill itself uses for it (`PART_LABELS`) — and the triage level
// is read from the first level named after a triage label. A retrospective that
// words a part differently is told the part is missing: on the recorded cases
// that was the largest single cause of wrong findings (11 bold lead-ins, 7
// combined or equivalent headings, before those were accepted). It stays at
// Rung 1 on two grounds, both measured rather than assumed: the replay of the
// recorded cases is within the bar for speaking (the hook's page has the
// counts and their limits), and `NOTE_LIVE` turns the note off without a code
// change elsewhere. The remedy for a worse later reading is that switch, not a
// longer label list; an embedding rung (Rung 2) is the next step if labels keep
// drifting. Two of the ADR's cross-cutting invariants are honored: a scan that
// cannot complete records a `degraded` marker rather than silently passing, and
// the calibration record carries `source: "live"` for the coverage-receipt
// done-gate.
//
// @see .claude/skills/retrospective/SKILL.md — the required-section contract
// @see .minsky/hooks/retrospective-trigger-scanner.ts — sibling: whether a retro FIRES
// @see mem#598 — family root `retrospective-under-run`
// @see mt#3602 — the sibling tooling gap (memory_patch) from the same incident

import { isTruthyEnvValue } from "@minsky/shared/env-flag";
import { escapeRegExp } from "@minsky/shared/escape-regexp";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import type { ClaudeHookInput } from "./types";
import {
  extractAssistantText,
  findRealPromptIndices,
  resolveCompletedTurnWithAnchor,
} from "./transcript";
import type { TranscriptLine } from "./transcript";
import type { DispatchContext, GuardOutcome } from "./registry";
import {
  hasRetrospectiveSkillInvocation,
  RETRO_INVOCATION_LOOKBACK_TURNS,
} from "./retrospective-trigger-scanner";
import { analyzeDischarge, type DischargeFinding } from "./retrospective-discharge";
import { clearFlagged, readFlagged, turnKeyFor, writeFlagged } from "./turn-end-scan-store";
import { collectWrittenArtifacts, isLinked, type WrittenArtifact } from "./retrospective-artifacts";

export const OVERRIDE_ENV_VAR = "MINSKY_SKIP_RETRO_COMPLETENESS";

/**
 * Whether a finding about missing parts is SENT to the agent or only recorded.
 *
 * Set by measurement, not by preference (mt#6093): the recorded cases were
 * sorted by hand and replayed, and the note may be live only while at most one
 * in five of the notes it would have sent is wrong. The counts, and what they
 * cannot show, are in the hook's page. Turn this off, rather than loosening a matcher, if a later
 * review finds it worse.
 */
export const NOTE_LIVE = true;

// ---------------------------------------------------------------------------
// Triage levels + their required section sets
// ---------------------------------------------------------------------------

export type TriageLevel = "minor" | "process" | "repeated" | "unknown";

/**
 * Sections the skill requires at EVERY triage level.
 *
 * `### Triage` alone: the compressed (Minor) format is a legitimate output
 * shape, and demanding the full set of it is exactly the over-fire that would
 * make this detector noise. What is NOT legitimate at any level is failing to
 * declare which level was chosen — that is the decision the rest keys off.
 */
export const ALWAYS_REQUIRED = ["Triage"] as const;

/** Additional sections required at `Process failure` / `Repeated failure`. */
export const FULL_REQUIRED = [
  "Incident",
  "Agent error",
  "Failure mode",
  "Root cause",
  "Recurrence check",
  "Fixes",
  "Verification",
] as const;

/** Required additionally at `Repeated failure`, or when a family count >= 3 is stated. */
export const ESCALATION_REQUIRED = ["Escalation"] as const;

/**
 * Markers that the turn produced retrospective-shaped output even though the
 * Skill tool was not the trigger (e.g. the agent wrote the report directly).
 * Deliberately narrow: a `##`/`###` heading, not a bare mention of the word.
 */
// Heading depth is `#{2,3}`, not `#{3}`, deliberately: mem#823 — the very
// artifact this detector exists to catch — writes `## Root cause` at depth 2.
// A depth-3-only pattern missed the motivating case, which the AT5 test caught.
export const RETRO_SHAPE_PATTERNS: RegExp[] = [
  /^#{2,3}\s+Retrospective\b/im,
  /^#{2,3}\s+Root cause\b/im,
  /^#{2,3}\s+Failure mode\b/im,
];

/** Heading depth accepted for a part: `##` to `####`. */
const HEADING_LINE = /^#{2,4}[ \t]+(.+)$/gm;

/**
 * A bold span that opens a line (after an optional list marker) or follows the
 * end of a sentence: `**Incident.** ...`, `- **Fix** — ...`, and the second
 * label in `**Agent error —** X. **Structural gap —** Y`.
 *
 * Accepted because that is how most retrospectives are actually written: of the
 * 46 recorded findings that named a part, 11 named parts that stood right there
 * as bold lead-ins. A bold span in the MIDDLE of a sentence is emphasis, not a
 * label, and is not matched.
 */
const BOLD_LABEL =
  /(?:^[ \t]*(?:[-*+][ \t]+|\d+[.)][ \t]+)?|[.;:!?)][ \t]+)\*\*([^*\n]{2,80})\*\*/gm;

/**
 * What a label has to START with to count as each part.
 *
 * The alternatives are the skill's own wording for the same part, not a
 * synonym list to grow: "structural gap" is what `### Failure mode:` names and
 * "why nothing caught it" is the question it answers (the skill: "WHY the
 * system permitted it"; 5 of the 25 noted retrospectives used that label), the
 * Verification part answers "would this fix have prevented it", and an
 * Escalation part is the written result of the recurrence check. "Verification
 * Error" and "verification gap" are an error TYPE and a gap CATEGORY, so they
 * are excluded from the Verification part by name.
 */
const PART_LABELS: Record<string, RegExp> = {
  Triage: /^triage\b/i,
  Incident: /^(?:incident\b|what (?:went wrong|happened|broke|failed)\b)/i,
  "Agent error": /^(?:agent error|cognitive error)\b/i,
  "Failure mode":
    /^(?:failure mode\b|structural gap\b|why\b[^.\n]{0,60}?\b(?:caught|missed|permitted)\b)/i,
  "Root cause": /^root cause\b/i,
  "Recurrence check": /^(?:recurrence|escalation)\b/i,
  Fixes: /^fix(?:es)?\b/i,
  Verification:
    /^(?:verification\b(?!\s+(?:error|gap))|would (?:this|it|that|each fix|the fix(?:es)?) have (?:prevented|caught)\b)/i,
  Escalation: /^escalation\b/i,
};

/** Every label in `text`: heading texts (split on " / ") and bold lead-ins. */
function labelsOf(text: string): string[] {
  const labels: string[] = [];
  for (const m of text.matchAll(HEADING_LINE)) {
    for (const part of (m[1] ?? "").split(/\s+\/\s+/)) labels.push(part);
  }
  for (const m of text.matchAll(BOLD_LABEL)) labels.push(m[1] ?? "");
  return labels.map((label) => label.trim().replace(/^the\s+/i, ""));
}

/** How far past the word "triage" its level is looked for. */
const TRIAGE_REACH_CHARS = 300;
// The reach sits in a LOOKAHEAD so a match consumes only the word: every
// occurrence is tried, also one that stands inside an earlier one's reach.
const REACH = `(?=([\\s\\S]{0,${TRIAGE_REACH_CHARS}}))`;
/** The word anywhere, also in a sentence. */
const TRIAGE_WORD = new RegExp(`\\btriage\\b${REACH}`, "gi");
/**
 * The word as a LABEL: it opens a line (as a heading, a list item, a bold
 * lead-in), or a colon or dash follows it ("triage: …", "Step 0.5 — Triage: …").
 */
const TRIAGE_LABEL = new RegExp(
  "(?:^[ \\t]*(?:#{1,6}[ \\t]+|[-*+][ \\t]+|\\d+[.)][ \\t]+)?(?:\\*\\*)?triage\\b" +
    `|\\btriage\\b(?=(?:[ \\t]+(?:level|verdict))?[ \\t]*(?:\\*\\*)?[ \\t]*[:—–-]))${REACH}`,
  "gim"
);

const LEVEL_NAMES: Array<[RegExp, TriageLevel]> = [
  [/^repeated/i, "repeated"],
  [/^process/i, "process"],
  [/^minor/i, "minor"],
];
const LEVEL_PHRASE = /\b(?:repeated failure|process failure|minor correction)\b/gi;
/** Words before a level that say it is NOT the level: "not a process failure". */
const RULED_OUT =
  /(?:\bnot|n't|\bno|\bnor|\bthan|\bwithout)\s+(?:(?:just|merely|only|quite|yet|really)\s+)?(?:an?\s+|the\s+)?$/i;
const RULED_OUT_LOOKBEHIND_CHARS = 40;

/**
 * The level DECLARED in the text after a triage label: the first one named
 * that is not ruled out. Not the most severe one named — the skill's form is
 * `<level> — <rationale>`, and a rationale often names the level it rejects
 * ("Minor correction — a one-off, not a process failure").
 */
function declaredLevel(reach: string): TriageLevel | undefined {
  for (const m of reach.matchAll(LEVEL_PHRASE)) {
    const before = reach.slice(Math.max(0, m.index - RULED_OUT_LOOKBEHIND_CHARS), m.index);
    if (RULED_OUT.test(before)) continue;
    const found = LEVEL_NAMES.find(([re]) => re.test(m[0]));
    if (found) return found[1];
  }
  return undefined;
}

/** The skill's compressed form opens with this label; it IS the minor level. */
const COMPRESSED_FORM = /(?:^|\n)[ \t]*(?:\*\*)?Correction noted\b/i;

/**
 * A family recurrence count stated in prose, e.g. "Recurrence count: 5" or
 * "this is R5 of". Used to fire the Escalation requirement even when the
 * declared triage is not literally "Repeated failure" — the skill mandates
 * Escalation at >= 3 recurrences independent of the triage word.
 */
const FAMILY_COUNT_PATTERNS: RegExp[] = [
  /recurrence count\*{0,2}:?\s*\*{0,2}\s*(\d+)/i,
  /\bthis (?:incident )?is\s+\*{0,2}R(\d+)\b/i,
  /\bfamily .{0,60}?\bis\s+R(\d+)\b/i,
];

const ESCALATION_COUNT_THRESHOLD = 3;

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

export function hasRetrospectiveShape(text: string): boolean {
  return RETRO_SHAPE_PATTERNS.some((re) => re.test(text));
}

export function parseTriageLevel(text: string): TriageLevel {
  // The level is read wherever it is STATED — under a heading, on a bold line,
  // or inline ("triage: process failure") — not only under `### Triage`. Three
  // recorded findings named Triage as missing while the level stood in the
  // retrospective's first line.
  // A label is asked before a bare mention: "Step 0.5 triage decides whether a
  // repeated failure…" in the lead-in must not outvote `### Triage` below it.
  for (const pattern of [TRIAGE_LABEL, TRIAGE_WORD]) {
    for (const m of text.matchAll(pattern)) {
      const level = declaredLevel(m[1] ?? "");
      if (level) return level;
    }
  }
  // No level stated: the compressed form is itself the statement. A level
  // stated above wins, so "Repeated failure" written in the compressed form is
  // still held to the full set.
  return COMPRESSED_FORM.test(text) ? "minor" : "unknown";
}

/** Highest family-recurrence count stated anywhere in the output, or 0. */
export function statedFamilyCount(text: string): number {
  let max = 0;
  for (const re of FAMILY_COUNT_PATTERNS) {
    const m = re.exec(text);
    if (m?.[1]) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
  }
  return max;
}

/**
 * The part is present under a label — a heading or a bold lead-in — never by a
 * mention of the word in a sentence. Triage also counts when its level is
 * stated, since the statement is what the part consists of.
 */
export function hasSection(text: string, name: string): boolean {
  const pattern = PART_LABELS[name] ?? new RegExp(`^${escapeRegExp(name)}\\b`, "i");
  if (labelsOf(text).some((label) => pattern.test(label))) return true;
  return name === "Triage" && parseTriageLevel(text) !== "unknown";
}

export function requiredSectionsFor(level: TriageLevel, familyCount: number): string[] {
  const required: string[] = [...ALWAYS_REQUIRED];
  // `unknown` is treated as the FULL set deliberately. An output that produced
  // retrospective-shaped headings but never declared a triage level has skipped
  // Step 0.5, and the compressed format is only defensible as an explicit call.
  if (level === "process" || level === "repeated" || level === "unknown") {
    required.push(...FULL_REQUIRED);
  }
  if (level === "repeated" || familyCount >= ESCALATION_COUNT_THRESHOLD) {
    required.push(...ESCALATION_REQUIRED);
  }
  return required;
}

/** Task ids the output cites as structural-fix targets. */
export function citedTaskIds(text: string): string[] {
  const ids = new Set<string>();
  for (const m of text.matchAll(/\bmt#(\d+)\b/g)) {
    ids.add(`mt#${m[1]}`);
  }
  return [...ids];
}

/**
 * Task ids whose status was actually READ in this turn — a `tasks_status_get`
 * or `tasks_get` tool call naming the id. This is the Step 5 liveness check,
 * checked against tool-call STATE rather than against prose claiming it ran.
 */
export function taskIdsWithStatusRead(turnLines: TranscriptLine[]): Set<string> {
  const read = new Set<string>();
  const LIVENESS_TOOLS = /(?:tasks_status_get|tasks_get)$/;

  // `taskId` is the declared param on both tools today. `task` is accepted as
  // well (PR #2564 R1): several sibling session_* tools spell the same argument
  // that way, and the failure mode of guessing wrong is asymmetric — a missed
  // field reports "you never checked this task's status" at an agent that did,
  // which is the false positive most likely to get the whole detector ignored.
  const ID_FIELDS = ["taskId", "task"] as const;

  const consider = (name: unknown, input: unknown): void => {
    if (typeof name !== "string" || !LIVENESS_TOOLS.test(name)) return;
    const record = input as Record<string, unknown> | undefined;
    if (!record) return;
    for (const field of ID_FIELDS) {
      const value = record[field];
      if (typeof value === "string" && value.length > 0) read.add(value);
    }
  };

  for (const line of turnLines) {
    if (line.type === "tool_use") {
      consider(line.name ?? line.tool_name, line.input);
    }
    const content = line.message?.content;
    if (Array.isArray(content)) {
      for (const block of content as Array<Record<string, unknown>>) {
        if (block["type"] === "tool_use") {
          consider(block["name"], block["input"]);
        }
      }
    }
  }
  return read;
}

// ---------------------------------------------------------------------------
// The whole retrospective: chat plus what the turn wrote (mt#6093)
// ---------------------------------------------------------------------------

const ALL_PARTS = [...ALWAYS_REQUIRED, ...FULL_REQUIRED, ...ESCALATION_REQUIRED];

/**
 * Parts a written text must hold before it is taken for THE retrospective
 * rather than for something the retrospective produced. A new fix-task's spec
 * or a recurrence entry on a memory often carries one such heading
 * ("## Root cause"); three is what none of the 31 recorded turns that wrote to
 * a task or memory reached, and what the one real retrospective file did.
 */
const RETROSPECTIVE_BEARING_MIN_PARTS = 3;

function holdsRetrospective(text: string): boolean {
  return (
    ALL_PARTS.filter((name) => hasSection(text, name)).length >= RETROSPECTIVE_BEARING_MIN_PARTS
  );
}

export interface Assessment {
  triage: TriageLevel;
  familyCount: number;
  /** Required parts absent from the chat and from everything the closing message links. */
  missingSections: string[];
  /** Written texts that hold the retrospective and that the closing message does not link. */
  unlinkedRefs: string[];
  /** What would still be absent if those were linked. Meaningful only with `unlinkedRefs`. */
  missingIfLinked: string[];
  /** Linked texts that hold the retrospective and were read, for the record. */
  linkedRefs: string[];
}

/**
 * Labels under which a written text SAYS WHAT IS CHANGED: the Fixes part's own
 * label, or a task spec's "Success Criteria" — the form in which a filed task
 * states the change it asks for.
 */
const SPEC_CHANGE_LABEL = /^success criteria\b/i;

function saysWhatIsChanged(text: string): boolean {
  return hasSection(text, "Fixes") || labelsOf(text).some((l) => SPEC_CHANGE_LABEL.test(l));
}

function missingIn(
  text: string,
  fixRecorded: boolean
): Omit<Assessment, "unlinkedRefs" | "missingIfLinked" | "linkedRefs"> {
  const triage = parseTriageLevel(text);
  const familyCount = statedFamilyCount(text);
  const missingSections = requiredSectionsFor(triage, familyCount).filter(
    (name) => !hasSection(text, name) && !(name === "Fixes" && fixRecorded)
  );
  return { triage, familyCount, missingSections };
}

/**
 * Judge a retrospective over the chat AND what the turn wrote.
 *
 * @param chatText    the retrospective's assistant text
 * @param closingText the turn's closing message ({@link closingTextOf}) — where
 *                    the link to a file, task or memory holding the parts must stand
 * @param artifacts   files, task specs and memories the turn wrote
 */
export function assess(
  chatText: string,
  closingText: string,
  artifacts: WrittenArtifact[]
): Assessment {
  // Only a text that HOLDS the retrospective is read for its parts, linked or
  // not. A fix-task's spec or a recurrence entry on a memory is something the
  // retrospective produced; in the first replay such texts lent a stray
  // "Recurrence" or "Incident" heading to 6 retrospectives that had none.
  const holding = artifacts.filter((a) => holdsRetrospective(a.text));
  const linked = holding.filter((a) => isLinked(a, closingText));
  const join = (extra: WrittenArtifact[]) => [chatText, ...extra.map((a) => a.text)].join("\n\n");

  // A task or memory the retrospective wrote stands for the Fixes part only
  // when BOTH hold: the retrospective or the closing message names it, and its
  // text says what is changed. A write by itself does not: the skill has every
  // retrospective save a memory, and this family's own record (mem#598, second
  // entry) names "only a memory and a criterion on one task" as a retrospective
  // WITHOUT Fixes. A recurrence entry or a single added criterion carries no
  // such label and is not a fix. (An earlier form took any such write for the
  // fix; it silenced exactly that failure.)
  const fixRecorded = artifacts.some(
    (a) =>
      a.kind !== "file" &&
      (isLinked(a, chatText) || isLinked(a, closingText)) &&
      saysWhatIsChanged(a.text)
  );

  const base = missingIn(join(linked), fixRecorded);
  const linkedRefs = linked.map((a) => a.ref);
  if (base.missingSections.length === 0) {
    return { ...base, unlinkedRefs: [], missingIfLinked: [], linkedRefs };
  }

  const unlinked = holding.filter((a) => !linked.includes(a));
  if (unlinked.length === 0) return { ...base, unlinkedRefs: [], missingIfLinked: [], linkedRefs };

  const full = missingIn(join(holding), fixRecorded);
  // An unlinked text that supplies nothing is not where "the full version" is.
  if (full.missingSections.length >= base.missingSections.length) {
    return { ...base, unlinkedRefs: [], missingIfLinked: [], linkedRefs };
  }
  return {
    ...base,
    unlinkedRefs: unlinked.map((a) => a.ref),
    missingIfLinked: full.missingSections,
    linkedRefs,
  };
}

const NOTE_TAG = "[retrospective-completeness]";

/** Bounds on the one variable-length piece of the note, so its size has a ceiling. */
const MAX_REFS_NAMED = 1;
const MAX_REF_CHARS = 160;

/** A path keeps its END: the file name is what the agent has to pass on. */
const shortRef = (ref: string): string =>
  ref.length <= MAX_REF_CHARS ? ref : `…${safeTruncate(ref, MAX_REF_CHARS - 1, "tail")}`;

/** The one note for an incomplete retrospective, or null when nothing is missing. */
export function buildNote(a: Assessment): string | null {
  if (a.missingSections.length === 0) return null;
  const once = "Sent once per retrospective.";

  if (a.unlinkedRefs.length > 0) {
    const where = a.unlinkedRefs.slice(0, MAX_REFS_NAMED).map(shortRef).join(", ");
    const still =
      a.missingIfLinked.length > 0
        ? ` Even there, these parts are absent: ${a.missingIfLinked.join(", ")}. Add them.`
        : "";
    return `${NOTE_TAG} Your retrospective's parts stand in ${where}, but your closing message does not link it. Tell the user where the full version is.${still} ${once}`;
  }

  const level = a.triage === "unknown" ? "no triage level stated" : `triage: ${a.triage}`;
  // Fixes is the one part an agent may believe it has when it only wrote a
  // memory or an entry on a task, so the note says what the part needs.
  const fixes = a.missingSections.includes("Fixes")
    ? " A memory or an entry on a task is not Fixes by itself: say under that label what is changed, or that nothing is."
    : "";
  return `${NOTE_TAG} The retrospective you just closed (${level}) is missing required parts: ${a.missingSections.join(", ")}.${fixes} Add them in the chat, or in a file, task or memory your closing message links. For a one-off, say "Minor correction" and use the compressed form. ${once}`;
}

/** In the note for several retrospectives: how many are spelled out, and how long a path may be. */
const MAX_SPELLED_OUT = 2;
const MAX_REF_CHARS_AMONG_SEVERAL = 60;

/**
 * One note for the incomplete retrospectives of one turn. `position` is the
 * retrospective's number within the turn, counted from 1.
 */
export function buildNotes(
  found: Array<{ position: number; assessment: Assessment }>
): string | null {
  const incomplete = found.filter((f) => f.assessment.missingSections.length > 0);
  const [only] = incomplete;
  if (!only) return null;
  if (incomplete.length === 1) return buildNote(only.assessment);

  const spelled = incomplete.slice(0, MAX_SPELLED_OUT).map(({ position, assessment: a }) => {
    const [ref] = a.unlinkedRefs;
    if (ref !== undefined) {
      const where =
        ref.length <= MAX_REF_CHARS_AMONG_SEVERAL
          ? ref
          : `…${safeTruncate(ref, MAX_REF_CHARS_AMONG_SEVERAL - 1, "tail")}`;
      return `Retrospective ${position}: its parts stand in ${where}, which your closing message does not link.`;
    }
    const level = a.triage === "unknown" ? "no triage level stated" : `triage: ${a.triage}`;
    return `Retrospective ${position} (${level}): ${a.missingSections.join(", ")}.`;
  });
  const rest = incomplete.length - spelled.length;
  const more = rest > 0 ? ` ${rest} more ${rest === 1 ? "is" : "are"} incomplete too.` : "";
  return `${NOTE_TAG} ${incomplete.length} retrospectives in your last turn are missing required parts. ${spelled.join(" ")}${more} Add them in the chat, or in a file, task or memory your closing message links. Sent once per retrospective.`;
}

// ---------------------------------------------------------------------------
// One note per retrospective
// ---------------------------------------------------------------------------

/**
 * The note store is a file of its OWN beside the trigger-scan store, not keys
 * inside it: `retrospective-discharge.ts` reads every key in that store as a
 * flagged turn, so a note marker there would be taken for an undischarged
 * trigger.
 */
const noteStoreId = (sessionId: string): string => `${sessionId}.completeness-note`;

/** Forget which retrospectives of a session were noted (canary and test hygiene). */
export function clearNoteStore(sessionId: string, storeDir?: string): void {
  clearFlagged(noteStoreId(sessionId), storeDir);
}

type Block = Record<string, unknown>;

function blocksOf(line: TranscriptLine): Block[] {
  const content = line.message?.content;
  return Array.isArray(content)
    ? (content as Array<Block | null>).filter((b): b is Block => !!b)
    : [];
}

const isRetrospectiveSkillCall = (block: Block): boolean =>
  block["type"] === "tool_use" &&
  block["name"] === "Skill" &&
  (block["input"] as Block | undefined)?.["skill"] === "retrospective";

/** Ids of the retrospective Skill calls in `lines`, in order. */
function skillCallIds(lines: TranscriptLine[]): string[] {
  const ids: string[] = [];
  for (const line of lines) {
    for (const block of blocksOf(line)) {
      if (isRetrospectiveSkillCall(block) && typeof block["id"] === "string") ids.push(block["id"]);
    }
  }
  return ids;
}

/** One retrospective of a turn: the lines from its Skill call up to the next one. */
interface Segment {
  /** Store keys naming it; empty when it has no Skill call id to go by. */
  keys: string[];
  /** Its number within the turn, from 1. */
  position: number;
  lines: TranscriptLine[];
}

/**
 * The turn cut at each retrospective Skill call, so that each retrospective is
 * judged by itself: an incomplete first one is not hidden by a complete last
 * one. Lines before the first call are other work and belong to none.
 *
 * A call followed by no text and no write before the next call is not a
 * retrospective of its own (a repeated call); it is counted with the next.
 */
function retrospectiveSegments(turnLines: TranscriptLine[]): Segment[] {
  const starts: Array<{ at: number; keys: string[] }> = [];
  turnLines.forEach((line, at) => {
    const calls = blocksOf(line).filter(isRetrospectiveSkillCall);
    if (calls.length === 0) return;
    const keys = calls
      .map((call) => call["id"])
      .filter((id): id is string => typeof id === "string")
      .map((id) => `skill:${id}`);
    starts.push({ at, keys });
  });

  const segments: Segment[] = [];
  let carried: string[] = [];
  starts.forEach((start, n) => {
    const next = starts[n + 1];
    const lines = turnLines.slice(start.at, next?.at ?? turnLines.length);
    const empty =
      extractAssistantText(lines).trim().length === 0 &&
      collectWrittenArtifacts(lines).length === 0;
    if (empty && next) {
      carried = [...carried, ...start.keys];
      return;
    }
    segments.push({ keys: [...carried, ...start.keys], position: segments.length + 1, lines });
    carried = [];
  });
  return segments;
}

/**
 * The turn's CLOSING message: the assistant text after its last tool call.
 * This is what the user is left with, so a link to where the retrospective
 * stands has to be here — a path mentioned while writing the file, before the
 * write call, does not tell the reader of the closing message anything.
 */
export function closingTextOf(turnLines: TranscriptLine[]): string {
  const parts: string[] = [];
  for (let i = turnLines.length - 1; i >= 0; i--) {
    const line = turnLines[i];
    if (!line) continue;
    if (line.type === "tool_use") break;
    if (line.type !== "assistant") continue;
    const content = line.message?.content;
    if (typeof content === "string") {
      parts.push(content);
      continue;
    }
    const blocks = blocksOf(line);
    let sawToolCall = false;
    for (let j = blocks.length - 1; j >= 0; j--) {
      const block = blocks[j];
      if (block?.["type"] === "tool_use") {
        sawToolCall = true;
        break;
      }
      if (block?.["type"] === "text" && typeof block["text"] === "string")
        parts.push(block["text"]);
    }
    if (sawToolCall) break;
  }
  return parts.reverse().join("\n");
}

/**
 * The turn is still being worked on: its last assistant block is a tool call,
 * not text. A prompt can arrive between two steps of one long turn (a message
 * from another agent, a queued prompt), and a retrospective whose report is not
 * written yet must not be told its report is incomplete.
 */
function stillInProgress(turnLines: TranscriptLine[]): boolean {
  for (let i = turnLines.length - 1; i >= 0; i--) {
    const line = turnLines[i];
    if (line?.type !== "assistant") continue;
    const blocks = blocksOf(line).filter((b) => b["type"] === "text" || b["type"] === "tool_use");
    const last = blocks[blocks.length - 1];
    if (last) return last["type"] === "tool_use";
  }
  return false;
}

/** Keys of recent turns: a retrospective-shaped turn with no Skill call continues one of them. */
function recentKeys(lines: TranscriptLine[], openingPromptIndex: number | undefined): string[] {
  if (openingPromptIndex === undefined) return [];
  const prompts = findRealPromptIndices(lines).filter((i) => i < openingPromptIndex);
  const lookback = prompts.slice(-RETRO_INVOCATION_LOOKBACK_TURNS);
  const from = lookback[0] ?? openingPromptIndex;
  return [
    ...lookback.map((i) => `turn:${turnKeyFor(lines[i])}`),
    ...skillCallIds(lines.slice(from, openingPromptIndex)).map((id) => `skill:${id}`),
  ];
}

export type NoteStatus = "sent" | "already-sent" | "withheld-in-progress" | "no-session" | "off";

interface Judged {
  segment: Segment;
  assessment: Assessment;
}

/**
 * Decide which incomplete retrospectives of the turn get named now, and mark
 * them. A Skill call names a retrospective exactly, and survives the same turn
 * being judged again at a later prompt (12 of the recorded findings were such
 * repeats); each is marked by its own call, so a later one in the same turn is
 * still new. Without a call, the turn itself is the identity.
 *
 * Never throws: the store fails open on read and logs on a failed write, and a
 * note that could not be marked is still sent — the cost is a possible repeat,
 * never a lost note.
 */
function decideNotes(
  sessionId: string | undefined,
  incomplete: Judged[],
  turn: { key: string; recent: () => string[]; inProgress: boolean },
  storeDir?: string
): { status: NoteStatus; fresh: Judged[] } {
  if (!NOTE_LIVE) return { status: "off", fresh: [] };
  // Without a session id there is nowhere to remember that the note was sent,
  // and an unremembered note repeats at every prompt.
  if (!sessionId) return { status: "no-session", fresh: [] };
  if (turn.inProgress) return { status: "withheld-in-progress", fresh: [] };

  const sent = readFlagged(noteStoreId(sessionId), storeDir);
  const fresh = incomplete.filter(({ segment }) =>
    segment.keys.length > 0
      ? !segment.keys.some((k) => sent.has(k))
      : ![turn.key, ...turn.recent()].some((k) => sent.has(k))
  );
  if (fresh.length === 0) return { status: "already-sent", fresh };

  for (const { segment } of fresh) for (const key of segment.keys) sent.add(key);
  // The turn is marked as well: an amendment in a following turn, with no new
  // Skill call, finds it there and is taken for the same retrospective.
  sent.add(turn.key);
  writeFlagged(noteStoreId(sessionId), sent, storeDir);
  return { status: "sent", fresh };
}

// ---------------------------------------------------------------------------
// Hook entry point
// ---------------------------------------------------------------------------

/**
 * Resolve, record and return the discharge findings for this session's prior
 * flagged turns (mt#4566).
 *
 * `storeDir` is a test seam, mirroring `turn-end-retro-scan.run`'s; the
 * dispatcher never passes it. Failing to persist the reported-marker is
 * non-fatal — the cost is a repeated finding, never a missed one.
 */
function collectDischargeFindings(
  sessionId: string | undefined,
  lines: TranscriptLine[],
  storeDir?: string
): { findings: DischargeFinding[]; unresolved: string[]; degraded?: string } {
  // No session id, no discharge check (PR #3382 R1, BLOCKING).
  //
  // An earlier revision passed `input.session_id ?? "unknown"`, which is fine
  // for a per-turn guard and wrong here. This store is keyed BY SESSION and
  // read ACROSS turns: every session lacking an id would share one `unknown`
  // file, pooling turn keys from unrelated conversations and — worse — sharing
  // the reported-marker namespace, so one session could silently suppress
  // another's finding. Turn keys are uuids, so a cross-session collision would
  // not even look wrong; it would look like an already-reported turn.
  //
  // The Stop guard's own `?? "unknown"` is not precedent for this: it dedups
  // within a turn, where a pooled key costs at most one suppressed advisory.
  if (!sessionId) return { findings: [], unresolved: [] };

  const flagged = readFlagged(sessionId, storeDir);
  if (flagged.size === 0) return { findings: [], unresolved: [] };

  const { findings, reportedKeys, unresolved, degraded } = analyzeDischarge(
    lines,
    flagged,
    RETRO_INVOCATION_LOOKBACK_TURNS
  );
  if (reportedKeys.length > 0) {
    for (const key of reportedKeys) flagged.add(key);
    writeFlagged(sessionId, flagged, storeDir);
  }
  return { findings, unresolved, ...(degraded !== undefined ? { degraded } : {}) };
}

export async function run(
  input: ClaudeHookInput,
  ctx: DispatchContext,
  storeDir?: string
): Promise<GuardOutcome | null> {
  const overrideVal = process.env[OVERRIDE_ENV_VAR];
  const isOverride = isTruthyEnvValue(overrideVal);

  if (isOverride) {
    return {
      auditLines: [
        `[retrospective-completeness-detector] OVERRIDE: ack=${overrideVal} session=${input.session_id ?? "unknown"} ts=${new Date().toISOString()}\n`,
      ],
    };
  }

  if (!input.transcript_path) return null;

  try {
    // Read INSIDE the try (PR #2564 R1). This access used to sit above the
    // try, so a throwing `transcriptLines` accessor escaped the degraded
    // branch and propagated out of the guard entirely — the one failure the
    // fail-to-degraded invariant most needs to cover, and the only one it did
    // not. Surfaced by the AT7 test, which could not reach the branch at all.
    const lines = ctx.transcriptLines;

    // mt#4566 — did a PRIOR turn's fired retrospective trigger get discharged?
    // Independent of the completeness check below: it asks about turns that
    // have already closed, so it must run ahead of every early return here,
    // including the ones taken when THIS turn is not retrospective-shaped —
    // which is precisely the case a prose-only response produces.
    const {
      findings: dischargeFindings,
      unresolved: dischargeUnresolved,
      degraded: dischargeDegraded,
    } = collectDischargeFindings(input.session_id, lines, storeDir);
    const dischargeFields = {
      ...(dischargeFindings.length > 0 ? { discharge: dischargeFindings } : {}),
      ...(dischargeUnresolved.length > 0
        ? { discharge_unresolved: dischargeUnresolved.length }
        : {}),
      ...(dischargeDegraded !== undefined ? { discharge_degraded: dischargeDegraded } : {}),
    };
    const hasDischargeSignal = Object.keys(dischargeFields).length > 0;
    const dischargeOnly = (): GuardOutcome | null =>
      hasDischargeSignal
        ? {
            calibration: {
              source: "live",
              timestamp: new Date().toISOString(),
              session_id: input.session_id,
              ...dischargeFields,
            },
          }
        : null;

    // An EMPTY transcript with flags present is the degraded case, not a
    // no-op (PR #3382 R2, non-blocking). The `lines.length === 0` guard used to
    // sit above the discharge block and returned null, so the marker added for
    // exactly this situation could not fire in its emptiest instance — a
    // degraded-reporting path with a hole in its own motivating case, which is
    // the shape this whole task is about.
    if (lines.length === 0) return dischargeOnly();

    const { turnLines, openingPromptIndex } = resolveCompletedTurnWithAnchor(
      lines,
      ctx.recordedAnchor
    );
    if (turnLines.length === 0) return dischargeOnly();

    // Trigger: the Skill was invoked, OR the output is retrospective-shaped.
    // The tool-call signal is primary — it keys on STATE, not on wording, so a
    // retrospective that produced almost no prose still counts.
    const skillInvoked = hasRetrospectiveSkillInvocation(turnLines);
    // What is judged is each retrospective, not the turn around it: a long turn
    // carries other work before the first Skill call, and may hold several.
    const called = skillInvoked ? retrospectiveSegments(turnLines) : [];
    const segments: Segment[] =
      called.length > 0 ? called : [{ keys: [], position: 1, lines: turnLines }];
    const texts = segments.map((segment) => extractAssistantText(segment.lines));
    const allText = texts.join("\n");
    if (!skillInvoked && !hasRetrospectiveShape(allText)) return dischargeOnly();

    const closingText = closingTextOf(turnLines);
    const judged: Judged[] = segments.map((segment, n) => ({
      segment,
      assessment: assess(texts[n] ?? "", closingText, collectWrittenArtifacts(segment.lines)),
    }));
    const incomplete = judged.filter((j) => j.assessment.missingSections.length > 0);

    const readIds = taskIdsWithStatusRead(turnLines);
    const unverifiedTaskIds = citedTaskIds(allText).filter((id) => !readIds.has(id));
    if (incomplete.length === 0 && unverifiedTaskIds.length === 0) return dischargeOnly();

    // The note is about missing PARTS only. Unread task ids are recorded and
    // never sent: that list names every `mt#` id in the text, fix target or
    // not, and was not measured.
    const decision =
      incomplete.length === 0
        ? { status: "none" as const, fresh: [] }
        : decideNotes(
            input.session_id,
            incomplete,
            {
              key: `turn:${turnKeyFor(openingPromptIndex === undefined ? undefined : lines[openingPromptIndex])}`,
              recent: () => recentKeys(lines, openingPromptIndex),
              inProgress: stillInProgress(turnLines),
            },
            storeDir
          );
    const note =
      decision.status === "sent"
        ? buildNotes(
            decision.fresh.map((j) => ({ position: j.segment.position, assessment: j.assessment }))
          )
        : null;

    // The record's own fields describe ONE retrospective: the first incomplete
    // one, else the last. The two counts say when there were more.
    const assessment = (incomplete[0] ?? judged[judged.length - 1])?.assessment;
    if (!assessment) return dischargeOnly();

    return {
      ...(note !== null ? { additionalContext: note } : {}),
      calibration: {
        source: "live",
        timestamp: new Date().toISOString(),
        session_id: input.session_id,
        triggered_by: skillInvoked ? "skill-invocation" : "output-shape",
        triage: assessment.triage,
        family_count: assessment.familyCount,
        missing_sections: assessment.missingSections,
        unverified_task_ids: unverifiedTaskIds,
        note: decision.status,
        ...(judged.length > 1
          ? { retrospectives: judged.length, incomplete: incomplete.length }
          : {}),
        ...(assessment.linkedRefs.length > 0
          ? { linked_artifacts: assessment.linkedRefs.length }
          : {}),
        ...(assessment.unlinkedRefs.length > 0
          ? {
              unlinked_artifacts: assessment.unlinkedRefs.length,
              missing_if_linked: assessment.missingIfLinked,
            }
          : {}),
        ...dischargeFields,
      },
    };
  } catch (err) {
    // ADR-024 cross-cutting invariant: fail to a recorded `degraded` result,
    // never a silent skip. A scan that cannot run must be distinguishable from
    // a turn that was genuinely complete.
    return {
      calibration: {
        source: "live",
        timestamp: new Date().toISOString(),
        session_id: input.session_id,
        degraded: err instanceof Error ? err.message : String(err),
      },
    };
  }
}
